import { applyStyleResolution, styleReferenceIssues } from '../../pipeline/style-reference.js';
import { effectiveStyle } from '../../../shared/style.js';
import { Resvg } from '@resvg/resvg-js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Bible, Script, ShotList } from '../../../shared/schema/index.js';
import { getMediaTools } from '../../media/tools.js';
import { requiredShotCount } from '../../pipeline/shot-list.js';
import { HOOK_SECONDS_MAX, SHOT_SECONDS_MIN } from '../../../shared/shot-limits.js';
import { GenerationOutputError } from '../types.js';
import type {
  GenerationProvider,
  GenerationRequest,
  GenerationResult,
  GenerationStatus,
  SubmittedGeneration,
} from '../types.js';

const WIDTH = 720;
const HEIGHT = 1280;
const MODEL = 'mock';

type Pending = { request: GenerationRequest; result?: GenerationResult };
type InvalidOutput = { invalidOutput: string; issues: string[]; repairAllowed: boolean };
type MockProviderOptions = { invalidOutputFor?: (request: GenerationRequest) => InvalidOutput | undefined };

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const number = (value: string, offset = 0) => Number.parseInt(value.slice(offset, offset + 8), 16);
const word = (value: string, offset: number, list: string[]) => list[number(value, offset) % list.length];
const safe = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char] ?? char);

// a mock first scene that does not fit the logline reads as a fixed template, so the mock borrows the logline's own nouns
const PLACES: [RegExp, string][] = [
  [/florist|bouquet|flower/i, 'the flower shop'], [/bak(?:er|ery)|pastry|cake/i, 'the bakery'], [/chef|kitchen|restaurant/i, 'the restaurant kitchen'],
  [/nurse|doctor|surgeon|hospital/i, 'the hospital ward'], [/courier|delivery|parcel/i, 'the dispatch depot'], [/campaign|election|mayor/i, 'the campaign office'],
  [/diver|ocean|sea\b|ship/i, 'the dive boat'], [/bride|groom|wedding|marriage/i, 'the wedding hall'], [/hotel|maid|concierge/i, 'the hotel corridor'],
  [/train|station|conductor/i, 'the night train'], [/school|teacher|student/i, 'the empty classroom'], [/bar\b|bartender/i, 'the bar after closing'],
  [/ceo|boss|office|intern/i, 'the glass office'], [/subway|metro|underground/i, 'the subway platform'], [/detective|police|cop/i, 'the precinct'], [/mansion|heir|heiress|billionaire/i, 'the mansion'],
];
const RELATION = /\b(?:her|his|their)\s+(?:[a-z]+\s+)?(sister|brother|mother|father|husband|wife|ex|boss|fianc[eé]e?|son|daughter|partner|best friend|twin|rival)\b/i;
// closed lists: a role holds neither ("bride and her sister", "girl who", "mother of", "her sister", "it"); a plain "-s" verb
// counts only when a determiner opens its object ("inherits a", "loves her"), so a plural noun ("twins swap") is no verb
const DETERMINER = /^(?:a|an|the|her|his|their|its|my|our|your|this|that|these|those|every|each|some|no|all|both|one|two|it|he|she|they|him|them|everyone|everybody|someone|somebody|nobody|everything|something|nothing)$/;
const LINK = /^(?:and|or|but|nor|who|whom|whose|which|when|while|where|if|as|of|at|in|on|for|with|to|from|by|into|over|after|before)$/;
const KNOWN_VERB = /^(?:is|has|works|takes|discovers|finds|learns|sees|witnesses|catches|steals|hides|predicts|returns|falls|breaks|loses|meets|gets|opens|reveals)$/;

/**
 * Reads "A <who> <verb>s <discovery>, and must <stake>" loglines: who the lead is, what they find, what is at stake,
 * the person the logline names beside them, and a proper name if it gives one. The lead is accepted only as an article and
 * 1-2 lowercase content words, at the start ("A night-shift florist") or after a scene-setting comma ("During her wedding
 * livestream, a bride"), followed by a full clause (verb + object); anything else leaves the generic template.
 * shortcut: english-only heuristics for the mock; the fal writer reads the logline itself.
 */
export function readLogline(logline: string) {
  const text = logline.trim().replace(/[.!?]+$/, '');
  const words = text.split(/\s+/);
  const verbAt = words.findIndex((w, index) => index > 0 && index <= 9 && /^[a-z]+s$/.test(w) && !/ss$/.test(w));
  const head = verbAt > 0 ? words.slice(0, verbAt).join(' ') : '';
  const role = head.match(/(?:^(?:[Aa]n?|[Tt]he)|,\s*(?:an?|the))\s+([a-z][a-z-]{0,30}(?: [a-z][a-z-]{0,30})?)$/)?.[1];
  const [verb, object] = words.slice(verbAt);
  const clause = Boolean(object) && (KNOWN_VERB.test(verb) || DETERMINER.test(object));
  const who = role && clause && !role.split(' ').some((w) => DETERMINER.test(w) || LINK.test(w)) ? role : null;
  const action = who ? words.slice(verbAt).join(' ') : null;
  const [discovery, stake] = action ? action.split(/,?\s+and\s+(?=must\b|has to\b|needs to\b|tries to\b)/i) : [];
  const first = words[0];
  return {
    who,
    discovery: discovery ?? null,
    stake: stake ?? null,
    relation: RELATION.exec(text)?.[1]?.toLowerCase() ?? null,
    name: text.match(/\b[A-Z][a-z]+\b/g)?.find((w) => w !== first && w !== 'I') ?? null,
    place: PLACES.find(([pattern]) => pattern.test(text))?.[1] ?? null,
  };
}

function makeBible(input: Extract<GenerationRequest, { kind: 'bible' }>['input']) {
  const seed = hash(`${input.logline}|${input.genre ?? ''}|${(input.tropes ?? []).join(',')}`);
  const story = readLogline(input.logline);
  const lead = story.name ?? word(seed, 0, ['Mara', 'Iris', 'Nico', 'Sora']);
  const rival = word(seed, 8, ['Vale', 'June', 'Theo', 'Ren']);
  // no known place: the lead's own corner keeps the logline's nouns on screen
  const place = story.place ?? (story.who ? `the ${story.who}'s corner` : word(seed, 16, ['the last train', 'a rooftop diner', 'the night market', 'an empty cinema']));
  return Bible.parse({
    premise: input.logline,
    genre: input.genre ?? 'romantic suspense',
    tropes: input.tropes ?? ['secret promise', 'one last chance'],
    visualRules: { aspect: '9:16', palette: ['midnight blue', 'warm amber', 'soft rose'], lensLighting: ['50mm close-ups', 'neon edge light'], style: input.style },
    characters: [
      { slug: 'lead', name: lead, role: story.who ? `the ${story.who}` : 'the person who cannot leave',
        description: story.who && story.discovery ? `${lead}, a ${story.who}, ${story.discovery}.` : `${lead} carries the unanswered part of the premise.`, wardrobe: 'deep blue jacket with a warm amber scarf', identityRules: ['short dark hair', 'steady gaze', 'amber scarf'] },
      { slug: 'rival', name: rival, role: story.relation ? `${lead}'s ${story.relation}` : 'the person holding the truth', description: story.relation ? `${rival} is ${lead}'s ${story.relation}, and knows what the lead has been avoiding.` : `${rival} knows what the lead has been avoiding.`, wardrobe: 'cream coat with a rose pin', identityRules: ['cream coat', 'rose pin', 'calm expression'] },
    ],
    props: [{ slug: 'amber-scarf', name: 'Amber scarf', description: 'Warm amber wool scarf with short fringe and a loose weave.' }],
    relationships: [story.relation ? `${rival} is ${lead}'s ${story.relation}, and both keep the secret in the premise.` : `${lead} and ${rival} share a promise neither will name.`],
    locations: [
      { slug: 'primary', name: place, description: `A compact, cinematic ${place.replace(/^the\s+/i, '')} after midnight.` },
      { slug: 'threshold', name: 'the blue-lit doorway', description: 'A narrow threshold where choices become public.' },
    ],
    promises: ['the secret will surface before sunrise', 'one choice will change their relationship'],
    continuityNotes: ['keep the amber scarf and rose pin visible when characters face one another'],
  });
}

/** "The Subway Violinist" from the lead's role, else the logline's first clause ("In a Small Town"): never one fixed title. */
function episodeTitle(logline: string, who: string | null) {
  const words = who ? ['the', ...who.split(/\s+/)] : logline.replace(/[,.!?;:].*$/, '').split(/\s+/);
  return words.map((w, index) => index > 0 && /^(?:a|an|the|of|in|on|at|to|for|and|or|but|as|by|from|with|into|over)$/i.test(w) ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ').slice(0, 120) || 'Episode 1';
}

function resolveMockBible(input: Extract<GenerationRequest, { kind: 'bible' }>['input'], requestId: string) {
  const bible = input.styleOnly ?? makeBible(input);
  const reference = input.style?.reference;
  if (!reference || !input.resolveStyle) return bible;
  const seed = hash(reference.toLowerCase());
  // Use "unknown anime" to exercise fallback without making a paid request.
  const resolution = /^unknown anime$/i.test(reference) ? { status: 'unrecognized' } : {
    status: 'resolved',
    avoidTerms: [`Mock franchise emblem ${seed.slice(48, 56)}`],
    brief: {
      linework: `${word(seed, 0, ['Tapered ink', 'Fine pen', 'Bold brush', 'Dry pencil', 'Variable-weight ink'])} contours with ${word(seed, 8, ['spare', 'crosshatched', 'delicate', 'broken'])} interior strokes.`,
      shading: `${word(seed, 16, ['Hard-edged two-tone', 'Directional cel', 'Soft feathered', 'Flat graphic', 'Broad brushed'])} shadows with ${word(seed, 24, ['narrow', 'broken', 'diffuse', 'sharp'])} highlights.`,
      characterDesign: `Original faces with ${word(seed, 32, ['angular', 'rounded', 'blocky', 'tall', 'compact'])} silhouettes and distinct proportions.`,
      framing: `${word(seed, 40, ['Tight reaction close-ups', 'Layered depth', 'Balanced mid-shots', 'Centered silhouettes', 'Off-center close-ups'])} with room for gestures.`,
    },
  };
  const { content, issues } = applyStyleResolution(bible, input.style!, resolution);
  if (!content || issues.length) throw new GenerationOutputError(0, requestId, 'mock', { invalidOutput: JSON.stringify(resolution), issues, repairAllowed: !input.repair });
  return content;
}

type MockBible = Extract<GenerationRequest, { kind: 'script' }>['input']['bible'];
type Beat = { visual: string; dialogue?: string; caption?: string };

/** one shot per beat, like the fal writer: the count fits the target with a hook of at most three seconds. */
const mockShotCount = (targetSeconds: number) => {
  const { min, max } = requiredShotCount(targetSeconds);
  return Math.min(max, Math.max(min, Math.round(targetSeconds / 4)));
};

/** spreads `count` picks across `list` in order, always keeping the first and the last. */
const spread = <T,>(list: T[], count: number) => count >= list.length ? list
  : Array.from({ length: count }, (_, index) => list[count === 1 ? list.length - 1 : Math.round((index * (list.length - 1)) / (count - 1))]);

/**
 * The episode arc built from the bible: the hook, then interior beats that escalate (aftershock, the rival, confrontation,
 * reversal, a choice, a betrayal) to a setup line, then the cliffhanger. Every interior beat is its own story beat.
 */
function arc(bible: MockBible) {
  const lead = bible.characters[0]?.name ?? 'The lead';
  const rival = bible.characters[1]?.name ?? 'The rival';
  const story = readLogline(bible.premise);
  const relation = story.relation ? `, ${lead}'s ${story.relation},` : '';
  const place = bible.locations[0]?.name ?? 'the empty street';
  const hook = `${lead} ${story.discovery ?? `finds ${rival}'s promise written on the wrong door`}.`;
  const cliffhanger = `The door opens on ${lead}'s own face.`;
  // story order; `rank` says which beats a short episode keeps first (1 = always), so every length keeps a full arc
  const ranked: [number, Beat][] = [
    [6, { visual: `${lead} hides the shock behind the amber scarf and scans ${place} for anyone watching.`, caption: 'Breathe. Act normal.' }],
    [3, story.stake ? { visual: `The clock jumps forward: ${lead} ${story.stake}.`, caption: 'Time is running out.' }
      : { visual: 'The lights flicker and the exits close one by one.', caption: 'There is no way out.' }],
    [2, { visual: `${rival}${relation} steps from the blue light and keeps one hand hidden.`, dialogue: `${rival}: You look like you have seen a ghost.` }],
    [4, { visual: `${lead} pulls ${rival} aside, out of earshot.`, dialogue: `${lead}: You knew. You knew all along.` }],
    [7, { visual: `${rival} shows a photo that puts ${lead} at the center of it all.`, dialogue: `${rival}: Look closer. You are in it too.` }],
    [5, { visual: `${lead} holds the proof in one hand and the way out in the other.`, dialogue: `${lead}: If I say it, I lose everything.` }],
    [9, { visual: `A message arrives on ${lead}'s phone, signed with ${lead}'s own name.`, dialogue: `${lead}: I never sent this.` }],
    [10, { visual: `${rival} blocks the exit, voice low.`, dialogue: `${rival}: Walk away now, and nobody gets hurt.` }],
    [8, { visual: `${lead} steps past ${rival} into the light, where everyone can see.`, dialogue: `${lead}: Everyone is about to hear the truth.` }],
    [11, { visual: `${rival} makes one call, and a lock turns somewhere behind ${lead}.`, caption: 'Someone was waiting.' }],
    [1, { visual: `Footsteps stop behind the door as ${lead} pulls the amber scarf tight and reaches for the handle.`, dialogue: `${lead}: Whoever you are, show yourself.` }],
  ];
  const interior = (count: number) => ranked.filter(([rank]) => rank <= count).map(([, beat]) => beat);
  return {
    lead, story, hook, cliffhanger, interior,
    opening: { visual: hook.toLowerCase().includes(place.toLowerCase()) ? hook : `At ${place}, ${hook}`, caption: hook },
    closing: { visual: `${lead} turns the handle. ${cliffhanger}`, caption: cliffhanger },
  };
}

function makeScript(bible: MockBible, targetSeconds: number) {
  const episode = arc(bible);
  return Script.parse({
    title: episodeTitle(bible.premise, episode.story.who), targetSeconds,
    hook: { text: episode.hook, tag: 'hook' },
    beats: [episode.opening, ...episode.interior(mockShotCount(targetSeconds) - 2), episode.closing],
    cliffhanger: { text: episode.cliffhanger, tag: 'cliffhanger' },
  });
}

function makeShotList(bible: Extract<GenerationRequest, { kind: 'shotList' }>['input']['bible'], script: Extract<GenerationRequest, { kind: 'shotList' }>['input']['script'], targetSeconds: number) {
  const seed = hash(JSON.stringify({ bible: { ...bible, visualRules: { ...bible.visualRules, style: undefined } }, script }));
  const count = mockShotCount(targetSeconds);
  const first = Math.min(HOOK_SECONDS_MAX, targetSeconds - (count - 1) * SHOT_SECONDS_MIN);
  const remaining = targetSeconds - first;
  const base = Math.floor(remaining / (count - 1));
  const durations = [first, ...Array.from({ length: count - 1 }, (_, index) => base + (index < remaining % (count - 1) ? 1 : 0))];
  // an edited script with too few beats is topped up from the bible's own arc, so no interior beat plays twice
  const written: Beat[] = script.beats.slice(1, -1);
  const seen = new Set(written.map((beat) => beat.visual));
  const interior = spread([...written, ...arc(bible).interior(Infinity).filter((beat) => !seen.has(beat.visual))].slice(0, Math.max(written.length, count - 2)), count - 2);
  const scenes: Beat[] = [
    { visual: script.beats.length > 1 ? script.beats[0].visual : script.hook.text, caption: script.hook.text },
    ...interior,
    { visual: script.beats.length > 1 ? script.beats[script.beats.length - 1].visual : script.cliffhanger.text, caption: script.cliffhanger.text },
  ];
  return ShotList.parse({ shots: durations.map((durationSeconds, index) => {
    const scene = scenes[index];
    // slugs come from the bible it is given: a fal-written or edited bible names its own people and places
    return { ordinal: index + 1, durationSeconds, castSlugs: bible.characters.slice(0, index % 3 === 0 ? 1 : 2).map((c) => c.slug),
      propSlugs: /amber scarf/i.test(scene.visual) ? bible.props.filter((prop) => prop.slug === 'amber-scarf').map((prop) => prop.slug) : [],
      locationSlug: (bible.locations[index > 6 ? 1 : 0] ?? bible.locations[0]).slug, framing: ['extreme close-up', 'wide vertical', 'over-shoulder'][number(seed, (index * 8) % 56) % 3],
      action: scene.visual, dialogue: scene.dialogue, subtitle: scene.caption,
      continuityNotes: bible.continuityNotes[0] ?? 'match the previous eyeline',
      imagePrompt: bible.visualRules.style?.mode === 'anime' ? scene.visual : `vertical microdrama frame, ${bible.visualRules.palette.join(', ')}, ${scene.visual}`,
      motionPrompt: 'subtle push-in, restrained movement, preserve identity and composition',
    };
  }) });
}

// the preview card keeps every word in a top band (y 64-272, 56 px side margins) and leaves the lower third empty: burned-in
// subtitles sit there (see assembly.ts), so they never cover the shot's metadata.
// a monospace face makes the cell budget in wrap() exact; the clip path still bounds any wider fallback glyph.
const MONO = `font-family="Menlo, 'DejaVu Sans Mono', monospace"`;
const tspans = (text: string[], y: number, step: number) => text.map((line, index) => `<tspan x="56" y="${y + index * step}">${safe(line)}</tspan>`).join('');
const svgCard = (label: string, headline: string, accent: string, kind: 'name' | 'action', anime: boolean) => `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}"><defs><clipPath id="portrait"><rect x="150" y="330" width="420" height="520" rx="210"/></clipPath><clipPath id="band"><rect x="56" y="64" width="608" height="208"/></clipPath></defs><rect width="100%" height="100%" fill="#10151d"/>${anime
  ? `<g stroke="#141927" stroke-width="10" stroke-linejoin="round"><path d="M170 830 L212 670 L300 605 L420 605 L508 670 L550 830 Z" fill="${safe(accent)}"/><path d="M275 433 L320 384 L414 390 L454 445 L430 541 L368 603 L308 565 Z" fill="#f5c6a0"/><path d="M454 445 L430 541 L368 603 L387 550 L410 507 L393 457 Z" fill="#d78c75" stroke="none"/><path d="M263 470 L277 400 L320 362 L427 373 L466 435 L418 461 L408 422 L354 466 L365 419 L308 484 Z" fill="#303450"/><path d="M314 491 L340 485 M390 483 L414 489" fill="none"/></g>`
  : `<circle cx="360" cy="560" r="230" fill="${safe(accent)}" opacity=".16"/><rect x="150" y="330" width="420" height="520" rx="210" fill="#202a38"/><circle cx="360" cy="470" r="105" fill="#d9b29a"/><path d="M255 460 Q360 350 465 460 Q440 370 360 360 Q280 370 255 460" fill="#171b25"/><path clip-path="url(#portrait)" d="M220 820 Q360 650 500 820 L540 1020 L180 1020Z" fill="${safe(accent)}"/><rect x="150" y="330" width="420" height="520" rx="210" fill="none" stroke="${safe(accent)}" stroke-width="8"/>`}<g clip-path="url(#band)" ${MONO}><text fill="${safe(accent)}" font-size="20" letter-spacing="2">${tspans([label.toUpperCase()], 104, 0)}</text>${kind === 'name'
  ? `<text fill="#f5f1e8" font-size="40" font-weight="bold">${tspans(wrap(headline, 25, 2), 168, 50)}</text>`
  : `<text fill="#f5f1e8" font-size="30">${tspans(wrap(headline, 33, 3), 160, 40)}</text>`}</g></svg>`;

// SVG text never wraps: the scene line breaks at words, and inside a word too long for one line, into at most three lines
// that fit between the 56 px margins; the last one ends in an ellipsis when the action is longer. it cuts only between
// graphemes, so an accented letter is never split. emoji are dropped whole: resvg has no emoji font and draws their
// whole line as wide boxes that overflow. shortcut: a cell budget where CJK counts as two cells, not measured glyph widths.
const WIDE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff01-\uff60\uffe0-\uffe6]/u;
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u;
const segmenter = new Intl.Segmenter();
const cells = (grapheme: string) => WIDE.test(grapheme) ? 2 : 1;

function wrap(text: string, max: number, count: number) {
  const lines: string[][] = [[]];
  let used = 0;
  const add = (grapheme: string) => {
    if (used + cells(grapheme) > max) { lines.push([]); used = 0; }
    lines[lines.length - 1].push(grapheme); used += cells(grapheme);
  };
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const graphemes = Array.from(segmenter.segment(word), (part) => part.segment).filter((grapheme) => !EMOJI.test(grapheme));
    if (graphemes.length === 0) continue;
    const width = graphemes.reduce((sum, grapheme) => sum + cells(grapheme), 0);
    if (used > 0 && used + 1 + width > max) { lines.push([]); used = 0; }
    else if (used > 0) add(' ');
    graphemes.forEach(add);
  }
  if (lines.length > count) {
    const last = lines[count - 1];
    let width = last.reduce((sum, grapheme) => sum + cells(grapheme), 0);
    while (width + 1 > max) width -= cells(last.pop() ?? '');
    last.push('…');
  }
  return lines.slice(0, count).map((line) => line.join(''));
}

const run = (args: string[]) => new Promise<void>((resolve, reject) => {
  const child = spawn(getMediaTools().ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = ''; child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  child.once('error', reject); child.once('close', (code) => code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${stderr}`)));
});

export class MockProvider implements GenerationProvider {
  readonly name = 'mock' as const;
  private readonly pending = new Map<string, Pending>();
  private readonly rootPromise = mkdtemp(path.join(os.tmpdir(), 'microdrama-mock-'));
  private readonly invalidOutputFor?: MockProviderOptions['invalidOutputFor'];

  constructor(options: MockProviderOptions = {}) {
    this.invalidOutputFor = options.invalidOutputFor;
  }

  estimate(request: GenerationRequest) { return { usdMicros: 0, model: MODEL, operation: request.kind, repair: 'repair' in request.input && Boolean(request.input.repair) }; }

  async submit(request: GenerationRequest, options: { reservationId: string }): Promise<SubmittedGeneration> {
    if (!options.reservationId) throw new Error('mock generation requires an active reservation');
    const requestId = randomUUID();
    this.pending.set(requestId, { request });
    return { provider: this.name, requestId, kind: request.kind, reservationId: options.reservationId, request };
  }

  async poll(submitted: SubmittedGeneration): Promise<GenerationStatus> {
    if (!this.pending.has(submitted.requestId)) return { state: 'failed', error: 'unknown request' };
    const delayMs = Number(process.env.MOCK_GENERATION_DELAY_MS ?? 0);
    if (Number.isFinite(delayMs) && delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    return { state: 'completed', progress: 1, logs: ['mock generation completed locally'] };
  }

  async collect(submitted: SubmittedGeneration, status: GenerationStatus): Promise<GenerationResult> {
    const pending = this.pending.get(submitted.requestId);
    if (!pending) throw new Error('unknown request');
    if (status.state !== 'completed') throw new Error(status.error ?? 'generation is not complete');
    const invalidOutput = this.invalidOutputFor?.(pending.request);
    if (invalidOutput) throw new GenerationOutputError(0, submitted.requestId, MODEL, invalidOutput);
    if (!pending.result) pending.result = await this.generate(pending.request, submitted.requestId);
    return pending.result;
  }

  private async generate(request: GenerationRequest, providerRequestId: string): Promise<GenerationResult> {
    if (request.kind === 'bible') return { kind: 'bible', content: resolveMockBible(request.input, providerRequestId), actualUsdMicros: 0, model: 'mock', providerRequestId };
    if (request.kind === 'script') return { kind: 'script', content: makeScript(request.input.bible, request.input.targetSeconds), actualUsdMicros: 0, model: 'mock', providerRequestId };
    if (request.kind === 'shotList') {
      const content = makeShotList(request.input.bible, request.input.script, request.input.targetSeconds);
      const issues = styleReferenceIssues(request.input.bible.visualRules.style, content);
      if (issues.length) throw new GenerationOutputError(0, providerRequestId, 'mock', { invalidOutput: JSON.stringify(content), issues, repairAllowed: !request.input.repair });
      return { kind: 'shotList', content, actualUsdMicros: 0, model: 'mock', providerRequestId };
    }
    if (request.kind === 'captions') {
      const { script, shots } = request.input;
      const captions = shots.map(({ id }, index) => {
        if (index === 0) return { shotId: id, subtitle: script.hook.text };
        if (index === shots.length - 1) return { shotId: id, subtitle: script.cliffhanger.text };
        const { dialogue, subtitle } = shots[index].content;
        return { shotId: id, ...(dialogue ? { dialogue } : subtitle ? { subtitle } : {}) };
      });
      return { kind: 'captions', captions, actualUsdMicros: 0, model: 'mock', providerRequestId };
    }
    const root = await this.rootPromise;
    const { visualRules } = request.input;
    const anime = visualRules !== undefined && effectiveStyle(visualRules).mode === 'anime';
    // Exclude provenance (and the new clip field) from the legacy mock seed.
    const seedText = JSON.stringify(request, (key, value: unknown) => {
      if (key === 'style') return undefined;
      if (key === 'visualRules' && request.kind === 'clip') return undefined;
      return value;
    });
    const fileKey = hash(anime ? `anime:${seedText}` : seedText);
    const requestedSeed = request.kind === 'clip' ? undefined : request.input.seed;
    const seed = requestedSeed ?? number(hash(seedText));
    const accent = ['#d88c72', '#8eb8a5', '#d6b36a', '#9b9bd0'][seed % 4];
    if (request.kind !== 'clip') {
      const svgPath = path.join(root, `${fileKey}.svg`);
      const pngPath = path.join(root, `${fileKey}.png`);
      const svg = request.kind === 'characterReference'
        ? ('prop' in request.input
          ? svgCard('mock · prop reference', request.input.prop.name, accent, 'name', anime)
          : svgCard('mock · character reference', request.input.character.name, accent, 'name', anime))
        : svgCard(`mock · shot ${String(request.input.shot.ordinal).padStart(2, '0')} · keyframe`, request.input.shot.action, accent, 'action', anime);
      await writeFile(svgPath, svg);
      await writeFile(pngPath, new Resvg(svg, { fitTo: { mode: 'width', value: WIDTH } }).render().asPng());
      return { kind: request.kind, file: { path: pngPath, mime: 'image/png', width: WIDTH, height: HEIGHT }, actualUsdMicros: 0, model: 'mock', seed, providerRequestId };
    }
    const keyframePath = request.input.keyframe.localPath;
    try { await readFile(keyframePath); } catch { throw new Error(`keyframe file is missing: ${keyframePath}`); }
    const clipPath = path.join(root, `${fileKey}.mp4`);
    await run(['-y', '-loop', '1', '-i', keyframePath, '-t', String(request.input.durationSeconds), '-vf', `zoompan=z='min(zoom+${anime ? '0.0004,1.04' : '0.0008,1.08'})':d=1:s=${WIDTH}x${HEIGHT}:fps=30`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', clipPath]);
    await readFile(clipPath);
    return { kind: 'clip', file: { path: clipPath, mime: 'video/mp4', width: WIDTH, height: HEIGHT, durationSeconds: request.input.durationSeconds }, actualUsdMicros: 0, model: 'mock', seed, providerRequestId };
  }
}

export async function generate(provider: MockProvider, request: GenerationRequest, reservationId = 'mock-reservation') {
  const submitted = await provider.submit(request, { reservationId });
  const status = await provider.poll(submitted);
  return provider.collect(submitted, status);
}
