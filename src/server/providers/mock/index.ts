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
import { READING_CHARS_PER_SECOND_MAX } from '../../../shared/captions.js';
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
  [/lighthouse/i, 'the lighthouse'], [/waitress|diner|cafe/i, 'the diner'], [/funeral|grave|cemetery/i, 'the cemetery'], [/gala|ball\b/i, 'the gala'],
];
// people the logline names beside the lead: the first one after its verb is who the lead is up against
const PERSON = /^(?:killer|murderer|thief|stalker|kidnapper|blackmailer|spy|enemy|groom|bride|husband|wife|ex|ex-wife|ex-husband|boss|sister|brother|mother|father|son|daughter|twins?|rival|detective|cop|stranger|ceo|heir|heiress|billionaire|keeper|customer|patient|guest|mayor|fianc[eé]e?|lover|client|student|teacher|maid|nurse|doctor|intern|uncle|aunt|neighbou?r|professor|prince|princess|mate|man|woman|girl|boy|partner|friend|dad|mom|nanny|bodyguard|tycoon|alpha|waitress|janitor|surgeon|orphan|widow|bartender|chef|boyfriend|girlfriend|stepmother|stepsister)$/;
// nouns too vague to hold up as the story's object ("the final one", "the dead")
const VAGUE = /^(?:one|ones|way|night|midnight|day|dawn|time|life|lives|death|dead|truth|pattern|everything|nothing|week|month|year|family|places|bodies|love|all|own|rest|end|moment|world|city|town)$/;
const AUX = /^(?:is|are|was|were|be|been|am|must|can|will|would|could|should|has|have|had|not|never|does|do|did)$/;
const tokens = (text: string) => text.replace(/\u2019/g, "'").toLowerCase().match(/[\p{L}'-]+|[,.;:!?]/gu) ?? [];
// shortcut: a noun phrase is a determiner and up to three lowercase words before a verb, a link word, or punctuation; english only
function nounPhrases(text: string) {
  const list = tokens(text);
  const found: { det: string; words: string[]; at: number; predicate: boolean }[] = [];
  let current: (typeof found)[number] | null = null;
  const close = () => { if (current?.words.length) found.push(current); current = null; };
  list.forEach((token, index) => {
    const owner = token.endsWith("'s");
    const bare = owner ? token.slice(0, -2) : token;
    const next = list[index + 1] ?? '.';
    if (current) {
      const verb = AUX.test(bare) || KNOWN_VERB.test(bare) || (/[a-z]s$/.test(bare) && !/ss$/.test(bare) && (DETERMINER.test(next) || LINK.test(next)));
      if (!/^[\p{Ll}-]+$/u.test(bare) || LINK.test(bare) || DETERMINER.test(bare) || verb || current.words.length === 3) close();
      else {
        if (bare !== 'own') current.words.push(bare);
        if (PERSON.test(bare)) close();
      }
    }
    if (!current && /^(?:the|a|an|her|his|their|its|every)$/.test(token)) current = { det: token, words: [], at: index, predicate: /^(?:is|are|was|were|secretly|really)$/.test(list[index - 1] ?? '') };
    if (owner) { close(); current = { det: "'s", words: [], at: index, predicate: false }; }
  });
  close();
  return found.map(({ det, words, at, predicate }) => ({ det, words: words.join(' '), head: words.at(-1)!, at, predicate }));
}

/** "thriller" for crime, "romance" for weddings, exes and revenge, "twist" for secrets and swaps, else "default". */
const familyOf = (logline: string) => /murder|kill|crime|witness|corpse|\bbod(?:y|ies)\b|\bdead\b|death|blood|detective|police|\bcops?\b|stalk|haunt|ghost/i.test(logline) ? 'thriller' as const
  : /wedding|bride|groom|\bex\b|ex-|husband|wife|\blove|marr|divorc|cheat|fianc|vows|revenge|\bceo\b|\bboss\b|\bmate\b/i.test(logline) ? 'romance' as const
  : /secret|identity|hidden|\bhides?\b|\blost\b|disguise|swap|switch|fake|pretend|really|reborn|twins?\b/i.test(logline) ? 'twist' as const : 'default' as const;
const RELATION = /\b(?:her|his|their)\s+(?:[a-z]+\s+)?(sister|brother|mother|father|husband|wife|ex-wife|ex-husband|ex|boss|fianc[eé]e?|son|daughter|partner|best friend|twin|rival)\b/i;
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
  // "A lighthouse keeper's parrot is ...": the owner leads, and what they own is the story's object
  const owned = head.match(/^(?:An?|The)\s+([a-z][a-z-]{0,30}(?: [a-z][a-z-]{0,30})?)['’]s ([a-z-]+)$/);
  const ownedThing = owned && !PERSON.test(owned[2]) ? owned : null;
  const role = ownedThing?.[1] ?? head.match(/(?:^(?:[Aa]n?|[Tt]he)|,\s*(?:an?|the))\s+([a-z][a-z-]{0,30}(?: [a-z][a-z-]{0,30})?)$/)?.[1];
  const [verb, object] = words.slice(verbAt);
  const clause = Boolean(object) && (KNOWN_VERB.test(verb) || DETERMINER.test(object));
  const who = role && clause && !role.split(' ').some((w) => DETERMINER.test(w) || LINK.test(w)) ? role : null;
  const action = who ? `${ownedThing ? `whose ${ownedThing[2]} ` : ''}${words.slice(verbAt).join(' ')}` : null;
  const [discovery, stake] = action ? action.split(/,?\s+and\s+(?=must\b|has to\b|needs to\b|tries to\b)/i) : [];
  const first = words[0];
  // a place the logline names ("at a mansion") wins over one its roles suggest ("maid": the hotel corridor)
  const place = text.match(/\b(?:at|inside) (?:the|a|an) ([a-z]+)\b/)?.slice(1).map((noun) => `the ${noun}`)[0]
    ?? PLACES.find(([pattern]) => pattern.test(text))?.[1] ?? null;
  const phrases = nounPhrases(text);
  const leadWord = who?.split(' ').at(-1);
  const afterVerb = tokens(head).length;
  const people = phrases.filter((p) => PERSON.test(p.head) && p.head !== leadWord && !p.predicate);
  // a read lead's opponent comes after its verb; with no read lead, the second person named ("a cop and a thief")
  const foe = who ? people.find((p) => p.at >= afterVerb) : people[1] ?? people.find((p) => p.at >= afterVerb);
  const thing = phrases.find((p) => !PERSON.test(p.head) && !VAGUE.test(p.head) && !(place && (place.includes(p.head) || p.words.split(' ').includes(place.split(' ').at(-1)!))) && !who?.includes(p.words));
  return {
    who,
    discovery: discovery ?? null,
    stake: stake ?? null,
    relation: RELATION.exec(text)?.[1]?.toLowerCase() ?? null,
    name: text.match(/\b[A-Z][a-z]+\b/g)?.find((w) => w !== first && w !== 'I') ?? null,
    place,
    /** the person the lead is up against, as written: "the killer", "her enemy" */
    foe: foe ? `${/^(?:her|his|their)$/.test(foe.det) ? foe.det : 'the'} ${foe.words}` : null,
    /** the story's object: "the parrot", "the song", "the wedding livestream" */
    object: thing ? `the ${thing.words}` : null,
    family: familyOf(text),
  };
}

/** who the rival is to the lead, from the logline: "Mara's sister", "the killer", or null. */
const opponent = (story: ReturnType<typeof readLogline>, lead: string) =>
  story.relation ? `${lead}'s ${story.relation}` : story.foe?.replace(/^(?:her|his|their) /, `${lead}'s `) ?? null;

function makeBible(input: Extract<GenerationRequest, { kind: 'bible' }>['input']) {
  const seed = hash(`${input.logline}|${input.genre ?? ''}|${(input.tropes ?? []).join(',')}`);
  const story = readLogline(input.logline);
  const lead = story.name ?? word(seed, 0, ['Mara', 'Iris', 'Nico', 'Sora']);
  const rival = word(seed, 8, ['Vale', 'June', 'Theo', 'Ren']);
  const against = opponent(story, lead);
  // no known place: the lead's own corner keeps the logline's nouns on screen
  const place = story.place ?? (story.who ? `the ${story.who}'s corner` : word(seed, 16, ['the last train', 'a rooftop diner', 'the night market', 'an empty cinema']));
  return Bible.parse({
    premise: input.logline,
    genre: input.genre ?? 'romantic suspense',
    tropes: input.tropes ?? ['secret promise', 'one last chance'],
    visualRules: { aspect: '9:16', palette: ['midnight blue', 'warm amber', 'soft rose'], lensLighting: ['50mm close-ups', 'neon edge light'], style: input.style },
    characters: [
      { slug: 'lead', name: lead, role: story.who ? `the ${story.who}` : 'the person who cannot leave',
        description: story.who && story.discovery ? `${lead}, ${/^[aeiou]/.test(story.who) ? 'an' : 'a'} ${story.who}, ${story.discovery}.` : `${lead} carries the unanswered part of the premise.`, wardrobe: 'deep blue jacket with a warm amber scarf', identityRules: ['short dark hair', 'steady gaze', 'amber scarf'] },
      { slug: 'rival', name: rival, role: against ?? 'the person holding the truth', description: against ? `${rival} is ${against}, and knows what the lead has been avoiding.` : `${rival} knows what the lead has been avoiding.`, wardrobe: 'cream coat with a rose pin', identityRules: ['cream coat', 'rose pin', 'calm expression'] },
    ],
    props: [{ slug: 'amber-scarf', name: 'Amber scarf', description: 'Warm amber wool scarf with short fringe and a loose weave.' }],
    relationships: [story.relation ? `${rival} is ${against}, and both keep the secret in the premise.` : against ? `${lead} is up against ${rival}, ${against}.` : `${lead} and ${rival} share a promise neither will name.`],
    locations: [
      { slug: 'primary', name: place, description: `${place.charAt(0).toUpperCase()}${place.slice(1)}: compact and cinematic, lit after dark.` },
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
// the longest line a viewer can read in the shortest shot
const CAPTION_CHARS_MIN_SHOT = Math.floor(SHOT_SECONDS_MIN * READING_CHARS_PER_SECOND_MAX);

/** one shot per beat, like the fal writer: the count fits the target with a hook of at most three seconds. */
const mockShotCount = (targetSeconds: number) => {
  const { min, max } = requiredShotCount(targetSeconds);
  return Math.min(max, Math.max(min, Math.round(targetSeconds / 4)));
};

/** spreads `count` picks across `list` in order, always keeping the first and the last. */
const spread = <T,>(list: T[], count: number) => count >= list.length ? list
  : Array.from({ length: count }, (_, index) => list[count === 1 ? list.length - 1 : Math.round((index * (list.length - 1)) / (count - 1))]);

/**
 * The episode arc built from the bible and the slots its premise gives (the lead, who they are up against, the story's
 * object, the place, the stake): a short hook line, interior beats that escalate (aftershock, the rival, confrontation,
 * reversal, a choice, a betrayal) to a setup line, then a cliffhanger that turns on the opponent or the object. The beat
 * wording comes from one of four families picked by the premise's cues. Every line fits two seconds at reading speed.
 */
function arc(bible: MockBible) {
  const L = bible.characters[0]?.name ?? 'The lead';
  const R = bible.characters[1]?.name ?? 'The rival';
  const story = readLogline(bible.premise);
  const P = bible.locations[0]?.name ?? 'the empty street';
  const foe = opponent(story, L);
  const F = foe ?? R;
  const tag = foe ? `, ${foe},` : '';
  // with no object in the premise, the secret belongs to someone it names: the lead ("the surgeon's secret"), else the opponent
  const owner = story.who ?? story.relation ?? story.foe?.replace(/^(?:the|her|his|their) /, '');
  const T = story.object ?? (owner ? `the ${owner}'s secret` : { thriller: 'the evidence', romance: 'the ring', twist: 'the locket', default: 'the key' }[story.family]);
  const cap = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
  // the first candidate that a viewer can read in the shortest shot
  const fit = (...lines: (string | false | null)[]) => lines.filter((line): line is string => Boolean(line)).find((line) => line.length <= CAPTION_CHARS_MIN_SHOT) ?? lines.filter(Boolean).at(-1) as string;
  const clock: Beat | null = story.stake ? { visual: `The clock jumps forward: ${L} ${story.stake}.`, caption: 'Time is running out.' } : null;
  const family = {
    thriller: () => ({
      hook: fit(story.object && `${cap(T)} knows who did it.`, `${L}: I saw who did it.`),
      opening: `At ${P}, ${L} freezes: ${T} has seen ${foe ?? 'the killer'}.`,
      cliffhanger: fit(story.object && `${cap(T)} says the killer's name.`, foe && `${cap(foe)} is already inside.`, 'The killer is already inside.'),
      beats: [
        [6, { visual: `${L} pulls the amber scarf up, keeps ${T} a secret, and scans ${P} for anyone watching.`, caption: 'Act normal. Breathe.' }],
        [3, clock ?? { visual: `The lights at ${P} die, and someone whispers about ${T}.`, caption: 'There is no way out.' }],
        [2, { visual: `${R}${tag} steps out of the dark at ${P}, eyes on ${T}.`, dialogue: `${R}: You look pale.` }],
        [4, { visual: `${L} pulls ${R} away from ${T}.`, dialogue: `${L}: You knew all along.` }],
        [7, { visual: `${R} shows a photo: ${L} at ${P} on the night it happened.`, dialogue: `${R}: Look closer.` }],
        [5, { visual: `${L} thinks about ${T}, thumb over the call button.`, dialogue: `${L}: If I tell, I am next.` }],
        [9, { visual: `A message about ${T} arrives, signed with ${L}'s own name.`, dialogue: `${L}: I never sent this.` }],
        [10, { visual: `${R} blocks the only way out of ${P}.`, dialogue: `${R}: Leave it alone.` }],
        [8, { visual: `${L} steps into the light, ready to tell everyone about ${T}.`, dialogue: `${L}: Everyone will know.` }],
        [11, { visual: `${R} makes one call, and a lock turns somewhere in ${P}.`, caption: 'Someone was waiting.' }],
        [1, { visual: `Footsteps cross ${P} and stop; ${L} keeps ${T} close, pulls the amber scarf tight, and reaches for the door.`, dialogue: `${L}: Show yourself.` }],
      ],
    }),
    romance: () => ({
      hook: fit(`${L}: I know what ${F.replace(`${L}'s `, 'my ')} did.`, `${L}: I know what you did.`),
      opening: `At ${P}, ${L} stops smiling and looks straight at ${F}.`,
      cliffhanger: fit(`${cap(F)} planned all of it.`, `${R} planned all of it.`),
      beats: [
        [6, { visual: `${L} hides a shaking hand in the amber scarf as ${P} fills with guests.`, caption: 'Smile. Not yet.' }],
        [3, clock ?? { visual: `Music swells across ${P}, and every guest is whispering about ${T}.`, caption: 'Everyone is watching.' }],
        [2, { visual: `${R}${tag} crosses ${P} toward ${T}, smiling with the mouth only.`, dialogue: `${R}: You look beautiful.` }],
        [4, { visual: `${L} pulls ${R} away from ${T}.`, dialogue: `${L}: You lied to me.` }],
        [7, { visual: `${R} shows a photo taken at ${P} last night.`, dialogue: `${R}: You are in it too.` }],
        [5, { visual: `${L} looks from ${T} to the exit and back.`, dialogue: `${L}: Say it, and I lose it all.` }],
        [9, { visual: `A text from ${F} lights up ${L}'s phone.`, dialogue: `${L}: How did you get this?` }],
        [10, { visual: `${R} blocks the way out of ${P}.`, dialogue: `${R}: Walk away now.` }],
        [8, { visual: `${L} steps into the light and points at ${T}, where everyone can see.`, dialogue: `${L}: Everyone will hear this.` }],
        [11, { visual: `${R} makes one call, and the doors of ${P} swing shut.`, caption: 'Someone planned this.' }],
        [1, { visual: `${L} pulls the amber scarf tight, glances at ${T}, and walks toward ${F}.`, dialogue: `${L}: Tell them the truth.` }],
      ],
    }),
    twist: () => ({
      hook: `${L}: Who are you really?`,
      opening: `At ${P}, ${L} catches ${R} staring at ${T}.`,
      cliffhanger: fit(`${cap(F)} knew about ${T} first.`, `${cap(F)} knew first.`, `${R} knew first.`),
      beats: [
        [6, { visual: `${L} pulls the amber scarf up, keeps ${T} out of sight, and studies every face at ${P}.`, caption: 'Nobody can know.' }],
        [3, clock ?? { visual: `The lights at ${P} flicker, and a stranger asks about ${T}.`, caption: 'Someone knows.' }],
        [2, { visual: `${R}${tag} steps out at ${P} and asks, quietly, about ${T}.`, dialogue: `${R}: I know what you are.` }],
        [4, { visual: `${L} pulls ${R} away from ${T}.`, dialogue: `${L}: Who told you?` }],
        [7, { visual: `${R} shows an old photo from ${P}: two faces, one name.`, dialogue: `${R}: Look at the date.` }],
        [5, { visual: `${L} looks from ${T} to the door and does the math.`, dialogue: `${L}: If they find out, I lose.` }],
        [9, { visual: `A letter about ${T} arrives, signed with ${L}'s real name.`, dialogue: `${L}: Nobody calls me that.` }],
        [10, { visual: `${R} blocks the way out of ${P}.`, dialogue: `${R}: Keep the secret.` }],
        [8, { visual: `${L} steps into the light at ${P} with ${T} in plain view.`, dialogue: `${L}: Then let them look.` }],
        [11, { visual: `${R} makes one call, and every phone at ${P} buzzes at once.`, caption: 'The secret is out.' }],
        [1, { visual: `${L} pulls the amber scarf tight, keeps ${T} close, and turns to face ${F}.`, dialogue: `${L}: Say my real name.` }],
      ],
    }),
    default: () => ({
      hook: fit(`${L}: Where did ${T} go?`, `${L}: Where did it go?`),
      opening: `At ${P}, ${L} finds the spot where ${T} should be, empty.`,
      cliffhanger: fit(`${cap(F)} has had ${T} all along.`, `${cap(F)} has ${T}.`, `${cap(F)} has it.`, `${R} has it.`),
      beats: [
        [6, { visual: `${L} hides the shock behind the amber scarf and scans ${P} for anyone watching.`, caption: 'Breathe. Act normal.' }],
        [3, clock ?? { visual: `The lights at ${P} flicker, and someone else is asking about ${T}.`, caption: 'There is no way out.' }],
        [2, { visual: `${R}${tag} steps from the blue light at ${P}, holding a clue about ${T}.`, dialogue: `${R}: Looking for something?` }],
        [4, { visual: `${L} pulls ${R} aside, away from the empty spot where ${T} was.`, dialogue: `${L}: You knew all along.` }],
        [7, { visual: `${R} shows a photo of ${T} with ${L} at the center of it.`, dialogue: `${R}: Look closer.` }],
        [5, { visual: `${L} holds the only proof about ${T} and looks at the way out.`, dialogue: `${L}: If I say it, I lose.` }],
        [9, { visual: `A message about ${T} arrives, signed with ${L}'s own name.`, dialogue: `${L}: I never sent this.` }],
        [10, { visual: `${R} blocks the exit of ${P}, voice low.`, dialogue: `${R}: Walk away now.` }],
        [8, { visual: `${L} steps past ${R} into the light, ready to tell everyone about ${T}.`, dialogue: `${L}: Everyone will know.` }],
        [11, { visual: `${R} makes one call, and a lock turns somewhere in ${P}.`, caption: 'Someone was waiting.' }],
        [1, { visual: `Footsteps stop behind the door at ${P}; ${L} keeps ${T} close and pulls the amber scarf tight.`, dialogue: `${L}: Show yourself.` }],
      ],
    }),
  }[story.family]();
  const { hook, cliffhanger } = family;
  // story order; `rank` says which beats a short episode keeps first (1 = always), so every length keeps a full arc
  const ranked = family.beats as [number, Beat][];
  const interior = (count: number) => ranked.filter(([rank]) => rank <= count).map(([, beat]) => beat);
  return {
    lead: L, story, hook, cliffhanger, interior,
    opening: { visual: family.opening, caption: hook },
    closing: { visual: `${L} turns the handle. ${cliffhanger}`, caption: cliffhanger },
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
