import { spawn } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Bible, Script, ShotList } from '../src/shared/schema/index';
import type { GenerationRequest } from '../src/server/providers/types';
import { MockProvider, generate, readLogline } from '../src/server/providers/mock/index';
import { validateAndNormalizeShotList } from '../src/server/providers/fal/llm';
import { scriptStoryWarnings, shotStoryWarnings } from '../src/server/providers/fal/story-warnings';
import { assemble } from '../src/server/media/assembly';
import { requiredShotCount } from '../src/server/pipeline/shot-list';
import { emptySeriesMemory, foldSeriesMemory } from '../src/server/pipeline/series-memory';
import { READING_CHARS_PER_SECOND_MAX, readableCaption } from '../src/shared/captions';

const bibleRequest = (logline: string) => ({ kind: 'bible' as const, input: { logline, targetSeconds: 45 } });
const shot = { ordinal: 1, durationSeconds: 4, castSlugs: ['lead'], locationSlug: 'primary', framing: 'close-up', action: 'turns', continuityNotes: 'keep the eyeline', imagePrompt: 'vertical frame', motionPrompt: 'subtle push-in', propSlugs: [] };
const character = { slug: 'lead', name: 'Mara', role: 'lead', description: 'A guarded baker', wardrobe: 'blue coat', identityRules: ['short dark hair'] };
const visualRules = { aspect: '9:16' as const, palette: ['blue'], lensLighting: ['soft'] };

function ffprobe(path: string, ...args: string[]) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn('ffprobe', ['-v', 'error', ...args, path], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; let error = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { error += chunk.toString(); });
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve(output.trim()) : reject(new Error(error)));
  });
}

function firstFrame(path: string, seconds = 0) {
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn('ffmpeg', ['-v', 'error', '-ss', String(seconds), '-i', path, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = []; let error = '';
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => { error += chunk.toString(); });
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(error)));
  });
}

// every logline from the PR #76 and PR #95 review rounds, plus common microdrama shapes; each either reads clean slots or keeps the generic template
const corpus: string[] = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'mock-loglines.json'), 'utf8'));
const lighthouse = corpus.find((logline) => logline.startsWith("A lighthouse keeper's parrot"))!;
const [wedding, subway] = corpus;

/** The bible, script, shots, and caption cues the mock writes for `logline` at `targetSeconds`. */
async function episode(provider: MockProvider, logline: string, targetSeconds = 45) {
  const bibleResult = await generate(provider, bibleRequest(logline));
  if (bibleResult.kind !== 'bible') throw new Error('expected bible result');
  const bible = Bible.parse(bibleResult.content);
  const scriptResult = await generate(provider, { kind: 'script', input: { bible, targetSeconds } });
  if (scriptResult.kind !== 'script') throw new Error('expected script result');
  const script = Script.parse(scriptResult.content);
  const shotsResult = await generate(provider, { kind: 'shotList', input: { bible, script, targetSeconds } });
  if (shotsResult.kind !== 'shotList') throw new Error('expected shot list result');
  const shots = ShotList.parse(shotsResult.content).shots;
  const captionResult = await generate(provider, { kind: 'captions', input: { scriptDocumentId: 'script', shotListDocumentId: 'shots', script, shots: shots.map((content, index) => ({ id: `shot-${index + 1}`, ordinal: content.ordinal, durationSeconds: content.durationSeconds, content })) } });
  if (captionResult.kind !== 'captions') throw new Error('expected caption result');
  return { bible, script, shots, cues: captionResult.captions.map((cue, index) => ({ line: readableCaption(cue)!, seconds: shots[index].durationSeconds })) };
}

// the nouns a logline names, read here independently of the mock: the word or two after an article or a possessive
const premiseNouns = (logline: string) => new Set([...logline.replace(/\u2019/g, "'").toLowerCase()
  .matchAll(/(?:\b(?:the|a|an|her|his|their|every)|'s)\s+(?=([a-z-]+)(?:\s+([a-z-]+))?)/g)]
  .flatMap((m) => [m[1], m[2]]).filter((w): w is string => Boolean(w) && w.length > 1 && !/^(?:of|to|in|at|on|is|as|it|he|so|by|only|next|final|first|last|own|one|dead|new|small|quiet|whole|wrong|same|that|this|with|from|into|over|before|after|when|while|must|who|and|for|finds|discovers|sees|learns|takes|falls|reveals|steals|predicts|arrives|saves|fakes|lies|hides|cheats|discover|swap|trade|plan|move|sign|fall)$/.test(w)));


describe('mock provider', { timeout: 30_000 }, () => {
  afterEach(() => vi.restoreAllMocks());

  it('uses anime-typical original names and defaults the locale only when unspecified', async () => {
    const provider = new MockProvider();
    const write = async (logline: string) => {
      const request = bibleRequest(logline);
      const output = await generate(provider, { ...request, input: { ...request.input, style: { mode: 'anime' } } });
      if (output.kind !== 'bible') throw new Error('expected bible result');
      return output.content;
    };
    const generic = await write('A gardener discovers a radio that predicts the rain.');
    expect(generic.characters[0].name).toMatch(/^(Aoi|Mei|Yuki|Sora)$/);
    expect(generic.locations[0].description).toContain('a Japanese town');
    const specific = await write('In 1930s Mexico City, a gardener discovers a radio that predicts the rain.');
    expect(specific.locations[0].description).toContain('1930s Mexico City');
    expect(specific.locations[0].description).not.toContain('Japanese town');
  });

  it('builds the bible, script, and shots from the logline’s own people, place, and discovery', async () => {
    const provider = new MockProvider();
    const logline = 'A night-shift florist discovers every bouquet predicts a customer’s death, and must break the pattern before her sister arrives.';
    const bible = await generate(provider, bibleRequest(logline));
    if (bible.kind !== 'bible') throw new Error('expected bible result');
    const content = Bible.parse(bible.content);
    expect(content.premise).toContain('florist');
    expect(content.characters[0].role).toBe('the night-shift florist');
    expect(content.characters[1].role).toBe(`${content.characters[0].name}'s sister`);
    expect(content.locations[0].name).toBe('the flower shop');
    const script = await generate(provider, { kind: 'script', input: { bible: content, targetSeconds: 45 } });
    if (script.kind !== 'script') throw new Error('expected script result');
    const scriptContent = Script.parse(script.content);
    // the hook is a short event about the premise's object, not the logline read back; no killing, so no killer
    expect(scriptContent.hook.text).toBe('The bouquet is a warning.');
    const shots = await generate(provider, { kind: 'shotList', input: { bible: content, script: scriptContent, targetSeconds: 45 } });
    if (shots.kind !== 'shotList') throw new Error('expected shot list result');
    const actions = ShotList.parse(shots.content).shots.map((shot) => shot.action);
    expect(actions[0]).toBe(`At the flower shop, ${content.characters[0].name} looks up from the bouquet: ${content.characters[0].name}'s sister is watching.`);
    expect(actions.some((action) => action.includes('before her sister arrives'))).toBe(true);
  });

  it('keeps the audited wedding and subway stories on one validated arc', async () => {
    const provider = new MockProvider();
    for (const logline of [
      'During her wedding livestream, a bride discovers the groom is her enemy, and must expose him before the vows are complete.',
      'A subway violinist discovers every song predicts the next crime, and must stop the final one before midnight.',
    ]) {
      const bibleResult = await generate(provider, bibleRequest(logline));
      if (bibleResult.kind !== 'bible') throw new Error('expected bible result');
      const bible = Bible.parse(bibleResult.content);
      expect(bible.locations[0].description).not.toContain('a the ');
      expect(bible.relationships[0]).toContain(bible.characters[0].name);
      const scriptResult = await generate(provider, { kind: 'script', input: { bible, targetSeconds: 45 } });
      if (scriptResult.kind !== 'script') throw new Error('expected script result');
      const script = Script.parse(scriptResult.content);
      expect(scriptStoryWarnings(script, bible)).toEqual([]);
      const shotsResult = await generate(provider, { kind: 'shotList', input: { bible, script, targetSeconds: 45 } });
      if (shotsResult.kind !== 'shotList') throw new Error('expected shot list result');
      const shots = validateAndNormalizeShotList(ShotList.parse(shotsResult.content), JSON.stringify(shotsResult.content), false, { kind: 'shotList', input: { bible, script, targetSeconds: 45 } }, { actualUsdMicros: 0, providerRequestId: 'test', model: 'mock', usage: { costUsd: 0 } }).shots;
      expect(shotStoryWarnings({ shots }, bible, script)).toEqual([]);
      expect(shots[0].durationSeconds).toBeLessThanOrEqual(3);
      expect(shots[0].subtitle).toBe(script.hook.text);
      expect(shots.at(-1)?.action).toContain(script.cliffhanger.text);
      expect(shots.at(-1)?.subtitle).toContain(script.cliffhanger.text);
      expect(shots.reduce((sum, shot) => sum + shot.durationSeconds, 0)).toBe(45);
      const interior = shots.slice(1, -1);
      expect(new Set(interior.map((shot) => shot.action))).toHaveLength(interior.length);
      const captionResult = await generate(provider, { kind: 'captions', input: { scriptDocumentId: 'script', shotListDocumentId: 'shots', script, shots: shots.map((content, index) => ({ id: `shot-${index + 1}`, ordinal: content.ordinal, durationSeconds: content.durationSeconds, content })) } });
      if (captionResult.kind !== 'captions') throw new Error('expected caption result');
      expect(captionResult.captions[0].subtitle).toContain(script.hook.text);
      expect(captionResult.captions.at(-1)?.subtitle).toContain(script.cliffhanger.text);
    }
  });

  it('names the episode, the first location, and shots from a logline with no known place', async () => {
    const provider = new MockProvider();
    const bible = await generate(provider, bibleRequest('A subway violinist discovers every song predicts the next crime, and must stop the final one before midnight.'));
    if (bible.kind !== 'bible') throw new Error('expected bible result');
    const content = Bible.parse(bible.content);
    expect(content.locations[0].name).toBe('the subway platform');
    const script = await generate(provider, { kind: 'script', input: { bible: content, targetSeconds: 45 } });
    if (script.kind !== 'script') throw new Error('expected script result');
    expect(Script.parse(script.content).title).toBe('The Subway Violinist');
    const shots = await generate(provider, { kind: 'shotList', input: { bible: content, script: script.content, targetSeconds: 45 } });
    if (shots.kind !== 'shotList') throw new Error('expected shot list result');
    const list = ShotList.parse(shots.content).shots;
    expect(list.some((s) => s.action.includes('subway platform') && s.action.includes('the song'))).toBe(true);
    expect(list.every((s) => content.locations.some((l) => l.slug === s.locationSlug) && s.castSlugs.every((slug) => content.characters.some((c) => c.slug === slug)))).toBe(true);
    expect(list.reduce((total, s) => total + s.durationSeconds, 0)).toBe(45);

    // an unknown setting still lands in the lead's own corner, and the title follows the logline when no role reads out
    const beekeeper = await generate(provider, bibleRequest('A beekeeper finds a message in a bottle.'));
    if (beekeeper.kind !== 'bible') throw new Error('expected bible result');
    expect(beekeeper.content.locations[0].name).toBe("the beekeeper's corner");
    const lena = await generate(provider, bibleRequest('Lena, a widow, hides a letter.'));
    if (lena.kind !== 'bible') throw new Error('expected bible result');
    const lenaScript = await generate(provider, { kind: 'script', input: { bible: lena.content, targetSeconds: 30 } });
    if (lenaScript.kind !== 'script') throw new Error('expected script result');
    expect(lenaScript.content.title).toBe('Lena');
  });

  it('casts and places mock shots with the slugs of the bible it is given', async () => {
    const provider = new MockProvider();
    const bible = Bible.parse({
      premise: 'A courier falls for her client.', genre: 'romance', tropes: [], visualRules,
      characters: [{ ...character, slug: 'mia', name: 'Mia' }, { ...character, slug: 'mr-grey', name: 'Mr Grey' }],
      relationships: [], locations: [{ slug: 'loft', name: 'the loft', description: 'a loft' }, { slug: 'lobby', name: 'the lobby', description: 'a lobby' }],
      promises: [], continuityNotes: [],
    });
    const script = await generate(provider, { kind: 'script', input: { bible, targetSeconds: 45 } });
    if (script.kind !== 'script') throw new Error('expected script result');
    const shots = await generate(provider, { kind: 'shotList', input: { bible, script: script.content, targetSeconds: 45 } });
    if (shots.kind !== 'shotList') throw new Error('expected shot list result');
    const list = ShotList.parse(shots.content).shots;
    expect([...new Set(list.flatMap((s) => s.castSlugs))].sort()).toEqual(['mia', 'mr-grey']);
    expect([...new Set(list.map((s) => s.locationSlug))].sort()).toEqual(['lobby', 'loft']);
  });

  it('takes the lead’s name from the logline, and keeps the generic role when it cannot read one', async () => {
    const bible = await generate(new MockProvider(), bibleRequest('Lena, a widow, hides a letter.'));
    if (bible.kind !== 'bible') throw new Error('expected bible result');
    expect(Bible.parse(bible.content).characters[0]).toMatchObject({ name: 'Lena', role: 'the person who cannot leave' });
  });

  it('cuts a long title fallback at a whole word, never inside one', async () => {
    const provider = new MockProvider();
    const logline = 'A broke pastry chef signs a 90-day marriage contract with the heir whose family ruined her father — and on the wedding night she finds her father’s ledger in his safe.';
    const bibleResult = await generate(provider, bibleRequest(logline));
    if (bibleResult.kind !== 'bible') throw new Error('expected bible result');
    const scriptResult = await generate(provider, { kind: 'script', input: { bible: Bible.parse(bibleResult.content), targetSeconds: 45 } });
    if (scriptResult.kind !== 'script') throw new Error('expected script result');
    const { title } = Script.parse(scriptResult.content);
    expect(title.length).toBeLessThanOrEqual(120);
    expect(title, 'ends on a whole word of the logline').toBe('A Broke Pastry Chef Signs a 90-day Marriage Contract with the Heir Whose Family Ruined Her Father — and on the Wedding');
  });

  it('reads the lead only from an article and a lowercase role, and otherwise keeps the generic lead, for every audited logline', async () => {
    const provider = new MockProvider();
    // [logline, role or null for the generic lead, title, first location or null for a seeded generic place, hook after the lead's name]
    const rows: [string, string | null, string, string | null, string][] = [
      ['During her wedding livestream, a bride discovers the groom is her enemy, and must expose him before the vows are complete.', 'bride', 'The Bride', 'the wedding hall', 'discovers the groom is her enemy.'],
      ['A subway violinist discovers every song predicts the next crime, and must stop the final one before midnight.', 'subway violinist', 'The Subway Violinist', 'the subway platform', 'discovers every song predicts the next crime.'],
      ['A widow finds her husband alive in the mansion, and must decide whether to forgive him.', 'widow', 'The Widow', 'the mansion', 'finds her husband alive in the mansion.'],
      ['On her first night, the maid finds a key to the forbidden suite.', 'maid', 'The Maid', 'the hotel corridor', 'finds a key to the forbidden suite.'],
      ['On the first day of school, the new teacher discovers her student is her son.', 'new teacher', 'The New Teacher', 'the empty classroom', 'discovers her student is her son.'],
      ['During a blackout, a nurse sees a dead patient walk.', 'nurse', 'The Nurse', 'the hospital ward', 'sees a dead patient walk.'],
      ['A lighthouse keeper finds a message in a bottle.', 'lighthouse keeper', 'The Lighthouse Keeper', 'the lighthouse', 'finds a message in a bottle.'],
      ['Two sisters inherit a haunted bakery.', null, 'Two Sisters Inherit a Haunted Bakery', 'the bakery', ''],
      ['When the lights go out at the gala, the heiress sees her father kill a guest.', null, 'When the Lights Go Out at the Gala', 'the gala', ''],
      ['In a small town, everyone knows the mayor lies.', null, 'In a Small Town', 'the campaign office', ''],
      ['At midnight, her sister finds a letter from the dead.', null, 'At Midnight', null, ''],
      ['After the crash, the twins swap lives.', null, 'After the Crash', null, ''],
      ['At dawn, it rains blood over the city.', null, 'At Dawn', null, ''],
      ['Lena, a widow, hides a letter.', null, 'Lena', null, ''],
    ];
    for (const [logline, role, title, location, hook] of rows) {
      const bibleResult = await generate(provider, bibleRequest(logline));
      if (bibleResult.kind !== 'bible') throw new Error('expected bible result');
      const bible = Bible.parse(bibleResult.content);
      const [lead, rival] = bible.characters;
      expect(lead.role, logline).toBe(role ? `the ${role}` : 'the person who cannot leave');
      expect(lead.description, logline).toBe(role ? `${lead.name}, a ${role}, ${hook.slice(0, -1)}.` : `${lead.name} carries the unanswered part of the premise.`);
      expect(location ? [location] : ['the last train', 'a rooftop diner', 'the night market', 'an empty cinema'], logline).toContain(bible.locations[0].name);
      const scriptResult = await generate(provider, { kind: 'script', input: { bible, targetSeconds: 45 } });
      if (scriptResult.kind !== 'script') throw new Error('expected script result');
      const script = Script.parse(scriptResult.content);
      expect(script.title, logline).toBe(title);
      // the lead's own place never doubles up ("the quietest corner of the lighthouse keeper's corner")
      expect(script.beats.map((beat) => beat.visual).join(' '), logline).not.toMatch(/corner of [^.]*corner/);
      // the hook is a short line or event, never the logline's discovery read back
      expect(script.hook.text.length, logline).toBeLessThanOrEqual(40);
      if (hook) expect(script.hook.text, logline).not.toContain(hook.slice(0, -1));
      expect(script.hook.text, logline).toMatch(new RegExp(`^(?:${lead.name}: |The )`));
      expect(rival.role, logline).toBeTruthy();
    }
  });

  it('reads a lead from every corpus logline only as an article and 1-2 content words, with a full clause after the name', async () => {
    const provider = new MockProvider();
    const article = /\b(?:the|a|an) (?:the|a|an|her|his|their|its)\b/i;
    const functionWord = /^(?:a|an|the|and|or|but|who|that|which|of|at|in|on|for|with|to|her|his|their|its|it|everyone|someone|nobody|he|she|they|two|three)$/;
    // a plural noun read as the verb ("Nico places at the altar", "Iris bodies for a week") is the failure this guards
    const notVerb = /^(?:places|bodies|lives|twins|sisters|brothers|lights|rivals|hires|people|friends)$/;
    for (const logline of corpus) {
      const bibleResult = await generate(provider, bibleRequest(logline));
      if (bibleResult.kind !== 'bible') throw new Error('expected bible result');
      const bible = Bible.parse(bibleResult.content);
      const [lead] = bible.characters;
      const roleWords = lead.role.split(' ').slice(1);
      if (lead.role !== 'the person who cannot leave') {
        expect(lead.role, logline).toMatch(/^the [a-z][a-z-]*(?: [a-z][a-z-]*)?$/);
        expect(roleWords.filter((w) => functionWord.test(w)), logline).toEqual([]);
      }
      const scriptResult = await generate(provider, { kind: 'script', input: { bible, targetSeconds: 45 } });
      if (scriptResult.kind !== 'script') throw new Error('expected script result');
      const script = Script.parse(scriptResult.content);
      for (const text of [script.title, script.hook.text, lead.description]) expect(text, logline).not.toMatch(article);
      if (lead.role === 'the person who cannot leave') continue;
      // a read lead's description goes on with its verb: "Mara, a bride, discovers ..." or "Mara, a keeper, whose parrot is ..."
      const an = /^the (?:[aeio]|heir|hour|honest)/.test(lead.role);
      expect(lead.description, logline).toMatch(new RegExp(`^${lead.name}, ${an ? 'an' : 'a'} ${lead.role.slice(4)}, `));
      const after = lead.description.slice(`${lead.name}, a ${lead.role.slice(4)}, `.length + (an ? 1 : 0)).split(' ');
      const [verb, ...rest] = after[0] === 'whose' ? after.slice(2) : after;
      expect(verb, `${logline} -> ${lead.description}`).toMatch(/^[a-z]+s$/);
      expect(notVerb.test(verb), `${logline} -> ${lead.description}`).toBe(false);
      expect(rest.length, `${logline} -> ${lead.description}`).toBeGreaterThan(0);
    }
    expect(corpus.length).toBeGreaterThanOrEqual(119);
  });

  it('writes every corpus episode from its own premise nouns, with a short hook and captions a viewer can read', async () => {
    const provider = new MockProvider();
    const article = /\b(?:a|an|the) (?:a|an|the)\b/i;
    for (const logline of corpus) {
      const nouns = premiseNouns(logline);
      for (const targetSeconds of [12, 45, 60]) {
        const { bible, script, shots, cues } = await episode(provider, logline, targetSeconds);
        const label = `${logline} at ${targetSeconds}s`;
        expect(script.hook.text.length, `${label}: hook "${script.hook.text}"`).toBeLessThanOrEqual(40);
        for (const text of [bible.locations[0].description, bible.relationships[0], ...bible.characters.map((c) => c.description), script.hook.text, script.cliffhanger.text, ...shots.flatMap((shot) => [shot.action, shot.dialogue ?? '', shot.subtitle ?? ''])]) {
          expect(text, label).not.toMatch(article);
        }
        for (const [index, cue] of cues.entries()) {
          expect(cue.line.length / cue.seconds, `${label}: shot ${index + 1} "${cue.line}" in ${cue.seconds} s`).toBeLessThanOrEqual(17);
        }
        // a logline the mock cannot read a lead or opponent from keeps the generic template; every other one is held to its nouns
        if (!nouns.size || (bible.characters[0].role === 'the person who cannot leave' && bible.characters[1].role === 'the person holding the truth')) continue;
        const beats = script.beats.map((beat) => [beat.visual, beat.dialogue, beat.caption].join(' ').toLowerCase());
        const grounded = beats.filter((beat) => [...nouns].some((noun) => new RegExp(`\\b${noun}\\b`).test(beat)));
        expect(grounded.length / beats.length, `${label}: beats naming one of ${[...nouns].join(', ')}:\n${beats.join('\n')}`).toBeGreaterThanOrEqual(0.6);
      }
    }
    // the review screen's delivery check warns past the same reading speed
    expect(READING_CHARS_PER_SECOND_MAX).toBe(17);
  });

  // the PR #95 review's blocker loglines: each once filled a slot with the wrong kind of phrase
  // `place`: the first location, or null for a seeded generic one; `lead`: the lead's role, or null for the generic lead;
  // `name`: the rival's name fits a woman's or a man's role
  type SlotRow = { rival?: string | null; absent: RegExp; place?: string | null; lead?: string | null; name?: 'woman' | 'man' };
  const slotBlockers: [string, SlotRow][] = [
    ['A cop and a thief swap bodies for a week.', { rival: 'the thief', absent: /secret has seen|killer/ }],
    ['Everyone thinks the heir is dead.', { absent: /has seen/ }],
    ['The mafia boss\'s daughter falls for the detective hunting her father.', { rival: "{lead}'s father", absent: /father's secret/ }],
    ['A rookie cop falls for the thief she must arrest.', { rival: 'the thief', absent: /secret has seen/ }],
    ['A security guard witnesses his boss commit murder.', { rival: "{lead}'s boss", absent: /secret has seen/ }],
    ['At dawn, it rains blood over the city.', { absent: /evidence has seen|killer/ }],
    ['Two sisters inherit a haunted bakery.', { absent: /evidence has seen|killer|saw who did it/ }],
    ['When the lights go out at the gala, the heiress sees her father kill a guest.', { absent: /lights go out|the lights/ }],
    ['The new hires at the firm discover a body.', { absent: /\bthe new\b(?! hires)|killer/i }],
    ['In a small town, everyone knows the mayor lies.', { absent: /mayor ha(?:s|d) [^.]*the mayor's/i }],
    ['A billionaire and his maid trade places for a month.', { absent: /maid ha(?:s|d) [^.]*the maid's/i }],
    ['Five years later, she returns with his son, and he wants them back.', { absent: /son ha(?:s|d) [^.]*the son's/i }],
    ['A rejected omega discovers she is the alpha king\'s fated mate.', { rival: null, absent: /is the fated mate/ }],
    ['A modern nurse wakes up in 1920 as a duke\'s unwanted wife.', { rival: null, absent: /is the unwanted wife/ }],
    ['A single dad and his twins move into a haunted house.', { absent: /twins/ }],
    ['A pregnant intern hides her baby from the CEO.', { rival: 'the CEO', absent: /\bceo\b/ }],
    ['A poor student signs a contract marriage with a cold CEO.', { rival: 'the cold CEO', absent: /\bceo\b/ }],
    ['A cop\u2019s daughter steals his badge.', { absent: /killer/ }],
    ['An heir hides his fortune from his greedy fianc\u00e9e.', { absent: /\ba heir\b/ }],
    // the PR #95 round-2 review: a person, a place, or a "whole/same" phrase read as the object; a phrase head read as the place
    ['A werewolf prince falls for the hunter sent to kill him.', { rival: 'the hunter', absent: /hunter sent/i }],
    ['A maid discovers her employer is the man who killed her mother.', { rival: "{lead}'s employer", absent: /\bthe employer\b|mother/i }],
    ['A vampire and a witch share an apartment.', { rival: 'the witch', name: 'woman', absent: /vampire go|had the vampire|the vampire\b(?!'s)|the apartment/i }],
    ['A janitor at the hospital is secretly the heir to the whole empire.', { place: 'the hospital', absent: /whole empire/i }],
    ['The alpha rejects his mate in front of the whole pack.', { absent: /whole pack/i }],
    ['Two brothers fight over the same woman.', { absent: /same woman's/i }],
    ['A small-town baker finds a diamond inside a loaf of bread.', { place: 'the bakery', absent: /\bthe loaf\b/i }],
    ['A widow opens a diner at the edge of town.', { place: 'the diner', absent: /\bthe edge\b/i }],
    ['A new tenant finds a letter inside the walls of her apartment.', { place: "the new tenant's corner", absent: /\bthe walls\b/i }],
    ['Every night at midnight, the old clock rewinds her day.', { lead: null, absent: /old clock's|a old clock/i }],
    // the rival's name fits the role: never "Theo is her mother" or "June is the groom"
    ['A disgraced lawyer defends the man who ruined her.', { rival: 'the man', name: 'man', absent: /^$/ }],
    ['A surgeon saves the man who ruined her life.', { rival: 'the man', name: 'man', absent: /^$/ }],
    ['A poor girl is mistaken for the missing princess.', { rival: 'the missing princess', name: 'woman', absent: /^$/ }],
    ['A vampire prince hunts the girl who saved him.', { rival: 'the girl', name: 'woman', absent: /^$/ }],
    ['A bride and her sister swap places at the altar.', { rival: "{lead}'s sister", name: 'woman', absent: /^$/ }],
    ['When the lights go out at the gala, the heiress sees her father kill a guest.', { rival: "{lead}'s father", name: 'man', absent: /^$/ }],
    ['A ghost bride haunts the groom who left her.', { rival: 'the groom', name: 'man', absent: /^$/ }],
    // a noun before "of" heads a longer phrase, so it is never the object: a body swap is no corpse, a ring of thieves no jewel
    ['After the car crash, a model wakes up in the body of her rival.', { absent: /\bthe body\b/i }],
    ['A nurse wakes up in the body of her rich patient.', { absent: /\bthe body\b/i }],
    ['A pickpocket joins a ring of thieves to find her father.', { absent: /\bthe ring\b/i }],
    // the victim is not the opponent, and no clue "has seen" them
    ['A hacker discovers the vial that killed her father.', { rival: null, absent: /father/i }],
  ];

  it('fills every slot only with a phrase of its own kind, for every corpus logline at 12, 45, and 60 seconds', async () => {
    const provider = new MockProvider();
    const norm = (text: string) => text.replace(/\u2019/g, "'");
    // read here independently of the mock, not imported from it: closed lists of people, of holdable things, of places, of
    // words that only describe a noun, and of the words that may follow a whole noun phrase. A slot holds its kind or nothing.
    const person = /^(?:killer|thief|groom|bride|husband|wife|ex|ex-wife|ex-husband|stepmother|stepsister|assassin|journalist|witness|boss|sister|brother|mother|mom|father|dad|son|daughter|rival|detective|cop|stranger|ceo|heir|heiress|billionaire|tycoon|keeper|beekeeper|customer|patient|guest|mayor|fianc[eé]e?|lover|client|student|teacher|maid|nanny|nurse|doctor|surgeon|intern|uncle|neighbou?r|professor|prince|princess|queen|king|duke|mate|alpha|omega|man|woman|girl|boy|friend|girlfriend|bodyguard|guard|waitress|target|assistant|secretary|enemy|spy|hunter|employer|vampire|witch|senator|director|prisoner|judge|hacker|lawyer|violinist|pianist|florist|baker|chef|singer|dancer|racer|stuntwoman|courier|diver|ghost|janitor|orphan|widow|housewife|tenant|model|pickpocket)$/i;
    const thing = /^(?:letter|ring|key|phone|necklace|locket|diary|bouquet|song|badge|camera|parrot|dog|bottle|message|photo|contract|diamond|baby|cake|shoe|finger|body|file|ticket|dress|veil|mask|book|vial)$/i;
    const place = /^(?:altar|airport|gala|prom|hospital|lighthouse|bakery|mansion|office|ward|kitchen|shop|depot|boat|hall|corridor|train|classroom|bar|platform|precinct|diner|cemetery|house|firm)$/i;
    const describing = /^(?:new|old|first|last|next|final|only|dead|real|whole|same|wrong|own|secret|single|poor|rich|missing|cold)$/i;
    const phraseEnd = /^(?:[,.;:!?]|that|and|or|but|who|which|when|while|where|as|at|in|inside|on|for|with|to|from|by|into|over|after|before|is|are|was|has|must|can|will|predicts|repeats|finds|hides|steals|discovers|reveals|returns|falls|sees|learns)?$/i;
    const anBefore = /\ban (?![aeiu]|o(?!ne)|h(?:eir|our|onest))[a-z]/i;
    const aBefore = /\ba (?:[aei]|o(?!ne)|heir|hour|honest)/i;
    for (const logline of corpus) {
      const text = norm(logline);
      const lower = text.toLowerCase();
      const capsWords = text.match(/\b[A-Z]{2,}\b/g)?.filter((w) => w !== 'I') ?? [];
      const story = readLogline(logline);
      // the story's object: "the <one or two words>" that follow a determiner in the logline and end that phrase
      if (story.object) {
        const words = story.object.replace(/^the /, '');
        const at = new RegExp(`(?:\\b(?:the|a|an|her|his|their|its|every)|'s) ${words.replace(/[-]/g, '\\$&')}(?: (\\S+?))?(?=[,.;:!?\\s]|$)`, 'i').exec(text);
        expect(at, `${logline}: object "${story.object}"`).not.toBeNull();
        expect(phraseEnd.test(at?.[1] ?? '') || /^[,.;:!?]/.test(text.slice((at?.index ?? 0) + (at?.[0].length ?? 0)).trimStart()), `${logline}: object "${story.object}" ends at "${at?.[1]}"`).toBe(true);
        expect(words.split(' ').length, `${logline}: object "${story.object}"`).toBeLessThanOrEqual(2);
        expect(thing.test(words.split(' ').at(-1)!), `${logline}: object "${story.object}" is not a thing`).toBe(true);
        expect(words.split(' ').length === 1 || !describing.test(words.split(' ')[0]), `${logline}: object "${story.object}"`).toBe(true);
      }
      // the setting names a place, never the first noun of a longer phrase ("a loaf of bread", "the edge of town")
      if (story.place) {
        expect(story.place.replace(/^the /, '').split(' ').some((w) => place.test(w)), `${logline}: place "${story.place}" is not a place`).toBe(true);
        expect(lower, `${logline}: place "${story.place}"`).not.toContain(`${story.place.replace(/^the /, '')} of `);
      }
      // the lead and the owner of the stock secret are people ("the old clock" is not a lead, "the same woman" owns as "the woman")
      if (story.who) expect(person.test(story.who.split(' ').at(-1)!), `${logline}: lead "${story.who}" is not a person`).toBe(true);
      if (story.owner) {
        expect(person.test(story.owner.split(' ').at(-1)!), `${logline}: owner "${story.owner}" is not a person`).toBe(true);
        // the lead keeps their own role ("the new teacher"); any other owner is named by the noun alone
        if (story.owner !== story.who) expect(describing.test(story.owner.split(' ')[0]) && story.owner.includes(' '), `${logline}: owner "${story.owner}"`).toBe(false);
      }
      // the opponent: a person noun after a determiner, singular, never what the lead is ("she is the alpha king's mate")
      if (story.foe) {
        const words = story.foe.replace(/^(?:the|her|his|their) /, '');
        const head = words.split(' ').at(-1)!;
        expect(person.test(head) && !/[^s]s$/.test(head), `${logline}: opponent "${story.foe}"`).toBe(true);
        expect(lower, `${logline}: opponent "${story.foe}"`).toMatch(new RegExp(`\\b(?:the|a|an|her|his|their) (?:own )?${words.toLowerCase()}(?!\\p{L})`, 'u'));
        expect(lower, `${logline}: opponent "${story.foe}" is a predicate`).not.toMatch(new RegExp(`\\b(?:is|are|was|as|becomes|secretly) (?:the|a|an|her|his|their) (?:[\\w-]+'s )?(?:[\\w-]+ )?${words.toLowerCase()}\\b`));
      }
      // no slot holds another slot's phrase, or the lead
      const slots = [story.who && `the ${story.who}`, story.foe?.replace(/^(?:her|his|their) /, 'the '), story.object, story.place].filter(Boolean) as string[];
      expect(new Set(slots.map((slot) => slot.toLowerCase())).size, `${logline}: slots ${slots.join(' | ')}`).toBe(slots.length);
      if (story.foe && story.who) expect(story.who.split(' ').at(-1), logline).not.toBe(story.foe.split(' ').at(-1));
      if (story.owner && story.foe) expect(story.owner.split(' ').at(-1), logline).not.toBe(story.foe.split(' ').at(-1)!.toLowerCase());

      for (const targetSeconds of [12, 45, 60]) {
        const { bible, script, shots } = await episode(provider, logline, targetSeconds);
        const label = `${logline} at ${targetSeconds}s`;
        const [lead, rival] = bible.characters;
        const lines = [bible.locations[0].name, bible.locations[0].description, bible.relationships[0], ...bible.characters.flatMap((c) => [c.role, c.description]), script.title, script.hook.text, script.cliffhanger.text, ...script.beats.flatMap((beat) => [beat.visual, beat.dialogue ?? '', beat.caption ?? '']), ...shots.flatMap((s) => [s.action, s.dialogue ?? '', s.subtitle ?? ''])];
        // nobody owns their own secret: "The mayor has the mayor's secret"
        for (const line of [script.hook.text, script.cliffhanger.text, shots[0].action]) {
          for (const owner of line.match(/\b[a-z][\w-]*(?='s\b)/g) ?? []) expect(line.replaceAll(`${owner}'s`, ''), `${label}: "${line}"`).not.toMatch(new RegExp(`\\b${owner}\\b`));
        }
        for (const line of lines) {
          // a secret or a piece of evidence cannot see
          expect(line, label).not.toMatch(/\b(?:secret|evidence) has seen\b/);
          // only a logline about a killing gets a killer
          if (!/murder|kill/i.test(text)) expect(line, label).not.toMatch(/\bkiller\b/i);
          // "CEO" stays "CEO"
          for (const caps of capsWords) expect(line, `${label}: "${caps}"`).not.toMatch(new RegExp(`\\b${caps.toLowerCase()}\\b`));
          expect(line, label).not.toMatch(aBefore);
          expect(line, label).not.toMatch(anBefore);
        }
        expect(rival.role.toLowerCase(), label).not.toBe(lead.role.toLowerCase());
        expect(rival.description, label).not.toContain(`is ${lead.role}`);
        // hooks and cliffhangers fit the shortest shot at reading speed, so a long name never makes one run over
        for (const line of [script.hook.text, script.cliffhanger.text]) expect(line.length, `${label}: "${line}"`).toBeLessThanOrEqual(34);
      }
    }
    // names written here, not read from the mock: the rival names it uses for women and for men
    const names = { woman: /^(?:June|Ada)$/, man: /^(?:Theo|Cal)$/ };
    for (const [logline, { rival, absent, place, lead: role, name }] of slotBlockers) {
      expect(corpus, logline).toContain(logline);
      const { bible, script, shots } = await episode(provider, logline);
      const [lead, opponent] = bible.characters;
      if (rival !== undefined) expect(opponent.role, logline).toBe(rival === null ? 'the person holding the truth' : rival.replace('{lead}', lead.name));
      if (place !== undefined) expect(place === null ? ['the last train', 'a rooftop diner', 'the night market', 'an empty cinema'] : [place], logline).toContain(bible.locations[0].name);
      if (role !== undefined) expect(lead.role, logline).toBe(role === null ? 'the person who cannot leave' : `the ${role}`);
      if (name) expect(opponent.name, `${logline}: ${opponent.name} is ${opponent.role}`).toMatch(names[name]);
      // the lead's description quotes the logline ("..., falls for the hunter sent to kill him."); every other line is written
      const text = [lead.role, opponent.role, opponent.description, script.hook.text, script.cliffhanger.text, ...shots.flatMap((s) => [s.action, s.dialogue ?? '', s.subtitle ?? ''])].join('\n');
      expect(text, logline).not.toMatch(absent);
    }
    expect((await episode(provider, 'An heir hides his fortune from his greedy fianc\u00e9e.')).bible.characters[0].description).toMatch(/, an heir, hides /);
    // the rival never shares the lead's name: "Theo is up against Theo, the groom"
    const named = (await episode(provider, 'A nurse named Theo discovers the groom is a killer.')).bible.characters;
    expect(named.map((c) => c.name), 'lead and rival names').toEqual(['Theo', 'Cal']);
  });

  it('writes different beats for different premises, and the lighthouse, wedding, and subway stories from their own nouns', async () => {
    const provider = new MockProvider();
    const stories = await Promise.all([lighthouse, wedding, subway].map((logline) => episode(provider, logline)));
    // with the names taken out, no two of the three stories share a single interior beat
    const shapes = stories.map(({ bible, script }) => new Set(script.beats.slice(1, -1).map((beat) => bible.characters.reduce((text, c) => text.replaceAll(c.name, 'X'), beat.visual))));
    for (const [a, b] of [[0, 1], [0, 2], [1, 2]]) expect([...shapes[a]].filter((beat) => shapes[b].has(beat)), `stories ${a} and ${b}`).toEqual([]);

    const [keeper, bride, violinist] = stories;
    const [lead, rival] = keeper.bible.characters;
    expect(keeper.bible.locations[0].name).toBe('the lighthouse');
    expect([lead.role, rival.role]).toEqual(['the lighthouse keeper', 'the killer']);
    expect(keeper.script.hook.text).toBe('The parrot knows who did it.');
    expect(keeper.shots[0].action).toBe(`At the lighthouse, ${lead.name} freezes: the parrot has seen the killer.`);
    // the cliffhanger turns on the premise's object, not a stock line
    expect(keeper.script.cliffhanger.text).toBe("The parrot says the killer's name.");
    expect(bride.script.hook.text).toBe(`${bride.bible.characters[0].name}: I know what the groom did.`);
    expect(bride.script.cliffhanger.text).toBe('The groom planned all of it.');
    expect(bride.bible.characters[1].role).toBe('the groom');
    // a crime with no killing: the song is a warning, and nobody names a killer
    expect(violinist.script.hook.text).toBe('The song is a warning.');
    expect(violinist.script.cliffhanger.text).toBe('The song was the warning.');
  });

  it('names the relation in a grammatical bible line and does not repeat the place in the opening shot', async () => {
    const provider = new MockProvider();
    const bibleResult = await generate(provider, bibleRequest('A widow finds her husband alive in the mansion, and must decide whether to forgive him.'));
    if (bibleResult.kind !== 'bible') throw new Error('expected bible result');
    const bible = Bible.parse(bibleResult.content);
    const [lead, rival] = bible.characters;
    expect(bible.relationships[0]).toBe(`${rival.name} is ${lead.name}'s husband, and both keep the secret in the premise.`);
    const scriptResult = await generate(provider, { kind: 'script', input: { bible, targetSeconds: 45 } });
    if (scriptResult.kind !== 'script') throw new Error('expected script result');
    const script = Script.parse(scriptResult.content);
    const shotsResult = await generate(provider, { kind: 'shotList', input: { bible, script, targetSeconds: 45 } });
    if (shotsResult.kind !== 'shotList') throw new Error('expected shot list result');
    const opening = ShotList.parse(shotsResult.content).shots[0].action;
    expect(opening.match(/the mansion/g), opening).toHaveLength(1);
  });

  it('generates deterministic, schema-valid documents that vary by logline', async () => {
    const provider = new MockProvider();
    const first = await generate(provider, bibleRequest('A baker steals the moon'));
    const again = await generate(provider, bibleRequest('A baker steals the moon'));
    const other = await generate(provider, bibleRequest('A diver finds a second ocean'));
    if (first.kind !== 'bible' || again.kind !== 'bible' || other.kind !== 'bible') throw new Error('expected bible results');
    const firstBible = Bible.parse(first.content);
    expect(first.actualUsdMicros).toBe(0);
    expect(first.model).toBe('mock');
    expect(first.providerRequestId).toBeTruthy();
    expect(firstBible).toEqual(again.content);
    expect(firstBible).not.toEqual(other.content);

    const script = await generate(provider, { kind: 'script', input: { bible: firstBible, targetSeconds: 37 } });
    if (script.kind !== 'script') throw new Error('expected script result');
    const scriptContent = Script.parse(script.content);
    const shotList = await generate(provider, { kind: 'shotList', input: { bible: firstBible, script: scriptContent, targetSeconds: 37, repair: { invalidOutput: '{}', issues: ['missing shots'] } } });
    if (shotList.kind !== 'shotList') throw new Error('expected shot list result');
    expect(scriptContent.targetSeconds).toBe(37);
    expect(scriptContent.cliffhanger.tag).toBe('cliffhanger');
    const shots = ShotList.parse(shotList.content).shots;
    expect(shots).toHaveLength(9);
    expect(shots.every(({ durationSeconds }) => Number.isInteger(durationSeconds) && durationSeconds >= 2 && durationSeconds <= 5)).toBe(true);
    expect(shots.reduce((total, { durationSeconds }) => total + durationSeconds, 0)).toBe(37);
  });

  it('distributes every supported target into the allowed shot count with a short hook and an exact sum', async () => {
    const provider = new MockProvider();
    const bible = await generate(provider, bibleRequest('A baker steals the moon'));
    if (bible.kind !== 'bible') throw new Error('expected bible result');
    for (let targetSeconds = 12; targetSeconds <= 60; targetSeconds += 1) {
      const script = await generate(provider, { kind: 'script', input: { bible: bible.content, targetSeconds } });
      if (script.kind !== 'script') throw new Error('expected script result');
      const shotList = await generate(provider, { kind: 'shotList', input: { bible: bible.content, script: script.content, targetSeconds } });
      if (shotList.kind !== 'shotList') throw new Error('expected shot list result');
      const shots = ShotList.parse(shotList.content).shots;
      const { min, max } = requiredShotCount(targetSeconds);
      expect(shots.length, `target ${targetSeconds}`).toBeGreaterThanOrEqual(min);
      expect(shots.length, `target ${targetSeconds}`).toBeLessThanOrEqual(max);
      expect(shots[0].durationSeconds, `target ${targetSeconds}: hook seconds`).toBeLessThanOrEqual(3);
      expect(shots.every(({ durationSeconds }) => Number.isInteger(durationSeconds) && durationSeconds >= 2 && durationSeconds <= 5), `target ${targetSeconds}`).toBe(true);
      expect(shots.reduce((total, { durationSeconds }) => total + durationSeconds, 0), `target ${targetSeconds}`).toBe(targetSeconds);
    }
  });

  it('plays every interior shot as its own sentence-case story beat for the wedding and subway fixtures at every length', async () => {
    const provider = new MockProvider();
    // a later cut that replays an earlier beat with a "(cut n)" label still reads as a repeat
    const normalize = (value: string | undefined) => (value ?? '').replace(/\s*\([^)]*\)\s*$/, '').trim().toLowerCase();
    for (const logline of [
      'During her wedding livestream, a bride discovers the groom is her enemy, and must expose him before the vows are complete.',
      'A subway violinist discovers every song predicts the next crime, and must stop the final one before midnight.',
    ]) {
      const bibleResult = await generate(provider, bibleRequest(logline));
      if (bibleResult.kind !== 'bible') throw new Error('expected bible result');
      const bible = Bible.parse(bibleResult.content);
      const names = bible.characters.map((c) => c.name);
      for (const targetSeconds of [12, 30, 45, 58, 59, 60]) {
        const label = `${logline.slice(0, 20)} at ${targetSeconds}s`;
        const scriptResult = await generate(provider, { kind: 'script', input: { bible, targetSeconds } });
        if (scriptResult.kind !== 'script') throw new Error('expected script result');
        const script = Script.parse(scriptResult.content);
        expect(scriptStoryWarnings(script, bible), label).toEqual([]);
        const lines = (beat: { visual: string; dialogue?: string; caption?: string }) => [beat.visual, beat.dialogue, beat.caption].map(normalize);
        // the beat before the cliffhanger sets it up; it never says the cliffhanger line itself
        expect(lines(script.beats.at(-2)!), label).not.toContain(normalize(script.cliffhanger.text));
        const shotsResult = await generate(provider, { kind: 'shotList', input: { bible, script, targetSeconds } });
        if (shotsResult.kind !== 'shotList') throw new Error('expected shot list result');
        const shots = validateAndNormalizeShotList(ShotList.parse(shotsResult.content), '{}', false, { kind: 'shotList', input: { bible, script, targetSeconds } }, { actualUsdMicros: 0, providerRequestId: 'test', model: 'mock', usage: { costUsd: 0 } }).shots;
        expect(shotStoryWarnings({ shots }, bible, script), label).toEqual([]);
        expect(shots[0].durationSeconds, label).toBeLessThanOrEqual(3);
        const interior = shots.slice(1, -1);
        expect(new Set(interior.map((s) => normalize(s.action))).size, `${label}: interior actions`).toBe(interior.length);
        const spoken = interior.map((s) => normalize(s.dialogue ?? s.subtitle)).filter(Boolean);
        expect(new Set(spoken).size, `${label}: interior lines`).toBe(spoken.length);
        for (const [index, s] of shots.entries()) {
          expect(s.action, `${label}: shot ${index + 1} action`).not.toMatch(/\(cut \d+\)/);
          for (const line of [s.dialogue, s.subtitle].filter((value): value is string => Boolean(value))) {
            expect(/^[A-Z]/.test(line) || names.some((name) => line.startsWith(`${name}:`)), `${label}: shot ${index + 1} caption "${line}"`).toBe(true);
          }
          if (index === 0) continue;
          const previous = shots[index - 1];
          // shot 2 follows on from the hook instead of restating it
          expect(normalize(s.action), `${label}: shot ${index + 1} repeats shot ${index}`).not.toBe(normalize(previous.action));
          expect(normalize(s.action), `${label}: shot ${index + 1} restates the hook`).not.toContain(normalize(script.hook.text));
        }
        // an edited script that keeps only three beats is topped up from the bible's arc, never by replaying a beat
        const short = { ...script, beats: [script.beats[0], script.beats[1], script.beats.at(-1)!] };
        const topped = await generate(provider, { kind: 'shotList', input: { bible, script: short, targetSeconds } });
        if (topped.kind !== 'shotList') throw new Error('expected shot list result');
        const toppedInterior = ShotList.parse(topped.content).shots.slice(1, -1).map((s) => normalize(s.action));
        expect(toppedInterior[0], label).toBe(normalize(script.beats[1].visual));
        expect(new Set(toppedInterior).size, `${label}: topped-up interior`).toBe(toppedInterior.length);
        const captions = await generate(provider, { kind: 'captions', input: { scriptDocumentId: 'script', shotListDocumentId: 'shots', script, shots: shots.map((content, index) => ({ id: `shot-${index + 1}`, ordinal: content.ordinal, durationSeconds: content.durationSeconds, content })) } });
        if (captions.kind !== 'captions') throw new Error('expected caption result');
        expect(captions.captions.map((c) => c.dialogue ?? c.subtitle), label).toEqual(shots.map((s, index) => index === 0 ? script.hook.text : index === shots.length - 1 ? script.cliffhanger.text : s.dialogue ?? s.subtitle));
      }
    }
  });

  it('renders deterministic 9:16 png references without network access', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(() => { throw new Error('network is forbidden'); });
    const provider = new MockProvider();
    const request = { kind: 'characterReference' as const, input: { character, visualRules } };
    const first = await generate(provider, request);
    const again = await generate(provider, request);
    if (first.kind !== 'characterReference' || again.kind !== 'characterReference') throw new Error('expected reference results');
    const bytes = await readFile(first.file.path);
    expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(bytes.readUInt32BE(16)).toBe(720);
    expect(bytes.readUInt32BE(20)).toBe(1280);
    expect(await readFile(again.file.path)).toEqual(bytes);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('runs every kind without network, keeps zero cost, and uses the keyframe for clips', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => { throw new Error('network is forbidden'); });
    vi.spyOn(http, 'request').mockImplementation(() => { throw new Error('network is forbidden'); });
    vi.spyOn(https, 'request').mockImplementation(() => { throw new Error('network is forbidden'); });
    const provider = new MockProvider();
    const bible = await generate(provider, { ...bibleRequest('A hostile <baker> & moon'), input: { ...bibleRequest('x').input, repair: { invalidOutput: '<bad>', issues: ['invalid'] } } });
    if (bible.kind !== 'bible') throw new Error('expected bible result');
    const script = await generate(provider, { kind: 'script', input: { bible: bible.content, targetSeconds: 45 } });
    if (script.kind !== 'script') throw new Error('expected script result');
    const shotList = await generate(provider, { kind: 'shotList', input: { bible: bible.content, script: script.content, targetSeconds: 45 } });
    if (shotList.kind !== 'shotList') throw new Error('expected shot list result');
    const characterResult = await generate(provider, { kind: 'characterReference', input: { character, visualRules } });
    if (characterResult.kind !== 'characterReference') throw new Error('expected character result');
    const keyframeResult = await generate(provider, { kind: 'keyframe', input: { shot: { ...shot, action: 'Door <image href="x"/> & waits' }, referenceAssets: [{ assetId: 'character', localPath: characterResult.file.path }], visualRules } });
    if (keyframeResult.kind !== 'keyframe') throw new Error('expected keyframe result');
    const otherKeyframe = await generate(provider, { kind: 'keyframe', input: { shot: { ...shot, action: 'Runs away' }, referenceAssets: [], visualRules } });
    if (otherKeyframe.kind !== 'keyframe') throw new Error('expected other keyframe result');
    expect(await readFile(keyframeResult.file.path)).not.toEqual(await readFile(otherKeyframe.file.path));
    const clip = await generate(provider, { kind: 'clip', input: { shot, keyframe: { assetId: 'keyframe', localPath: keyframeResult.file.path }, durationSeconds: 4 } });
    const otherClip = await generate(provider, { kind: 'clip', input: { shot, keyframe: { assetId: 'other-keyframe', localPath: otherKeyframe.file.path }, durationSeconds: 4 } });
    if (clip.kind !== 'clip' || otherClip.kind !== 'clip') throw new Error('expected clip results');
    expect(clip.file.mime).toBe('video/mp4');
    expect(await ffprobe(clip.file.path, '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height,pix_fmt', '-of', 'csv=p=0')).toBe('h264,720,1280,yuv420p');
    expect(Number(await ffprobe(clip.file.path, '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1'))).toBeCloseTo(4, 1);
    expect(await firstFrame(clip.file.path)).not.toEqual(await firstFrame(otherClip.file.path));
    const requests: GenerationRequest[] = [
      bibleRequest('x'),
      { kind: 'script', input: { bible: bible.content, targetSeconds: 45 } },
      { kind: 'shotList', input: { bible: bible.content, script: script.content, targetSeconds: 45 } },
      { kind: 'characterReference', input: { character, visualRules } },
      { kind: 'keyframe', input: { shot, referenceAssets: [], visualRules } },
      { kind: 'clip', input: { shot, keyframe: { assetId: 'keyframe', localPath: keyframeResult.file.path }, durationSeconds: 4 } },
    ];
    for (const [request, result] of requests.map((request, index) => [request, [bible, script, shotList, characterResult, keyframeResult, clip][index]] as const)) {
      expect(provider.estimate(request).usdMicros).toBe(0);
      expect(result.actualUsdMicros).toBe(0);
    }
    await expect(generate(provider, { kind: 'clip', input: { shot, keyframe: { assetId: 'missing', localPath: '/missing/keyframe.png' }, durationSeconds: 4 } })).rejects.toThrow('keyframe file is missing');
  });

  // the card's zones: words in the top band, the portrait in the middle, and nothing in the subtitle-safe lower third.
  // the background is #10151d; `ink` is any pixel visibly different from it.
  const BAND = { left: 56, right: 664, top: 64, bottom: 272 };
  const PORTRAIT = { left: 120, right: 600, top: 300, bottom: 860 };
  const SUBTITLE_SAFE_TOP = 880;
  const ink = (rgb: Buffer, x: number, y: number) => { const i = (y * 720 + x) * 3; return Math.abs(rgb[i] - 0x10) + Math.abs(rgb[i + 1] - 0x15) + Math.abs(rgb[i + 2] - 0x1d) > 24; };
  const inside = (zone: typeof BAND, x: number, y: number) => x >= zone.left && x < zone.right && y >= zone.top && y < zone.bottom;
  const keyframeFor = async (action: string, ordinal = 2) => {
    const result = await generate(new MockProvider(), { kind: 'keyframe', input: { shot: { ...shot, ordinal, action }, referenceAssets: [], visualRules } });
    if (result.kind !== 'keyframe') throw new Error('expected keyframe result');
    return result;
  };
  async function strayInk(action: string) {
    const result = await keyframeFor(action);
    const rgb = await firstFrame(result.file.path);
    const stray = { outsideZones: 0, subtitleZone: 0, bandText: 0 };
    for (let y = 0; y < 1280; y += 1) for (let x = 0; x < 720; x += 1) {
      if (!ink(rgb, x, y)) continue;
      if (y >= SUBTITLE_SAFE_TOP) stray.subtitleZone += 1;
      if (inside(BAND, x, y)) stray.bandText += 1;
      else if (!inside(PORTRAIT, x, y)) stray.outsideZones += 1;
    }
    return { stray, svg: await readFile(result.file.path.replace(/\.png$/, '.svg'), 'utf8') };
  }

  it.each([
    ['latin', 'A phone glows in Nico’s hand; the message from his sister arrives seconds before the lights in the apartment go out completely.'],
    ['no-space CJK', '電話在尼科手中發光姐姐的訊息在公寓燈光完全熄滅前幾秒到達這是一個非常長的動作描述需要保持在畫面內部不能裁切'],
    ['emoji', `${'W'.repeat(34)}${'👩‍👩‍👧'.repeat(60)} she reads the text 😱 and runs`],
  ])('keeps a long %s action inside the top band and leaves the subtitle zone empty', async (_name, action) => {
    const { stray } = await strayInk(action);
    expect(stray, 'keyframe ink outside the text band and portrait, or in the subtitle-safe lower third').toMatchObject({ outsideZones: 0, subtitleZone: 0 });
    expect(stray.bandText, 'the shot metadata is drawn').toBeGreaterThan(500);
  });

  it('never cuts an emoji at a wrap boundary, and labels the frame without a shot number that a renumber would make wrong', async () => {
    const family = '👩‍👩‍👧';
    const { svg } = await strayInk(`${'A'.repeat(31)}${family.repeat(60)} she reads the text 😱 and runs`);
    const text = [...svg.matchAll(/<tspan[^>]*>([^<]*)<\/tspan>/g)].map((match) => match[1]).join('\n');
    expect(text, 'text contains a replacement character').not.toContain('\uFFFD');
    expect(text, 'text contains a partial emoji').not.toMatch(/\u200d|\p{Extended_Pictographic}/u);
    expect(text).toBe('FREE PREVIEW · KEYFRAME\nAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\nshe reads the text and runs');
  });

  it('burns subtitles only where the mock keyframe has no ink, for latin, CJK, and emoji captions', async () => {
    const provider = new MockProvider();
    const subtitles = ['Nico: You said you would never come back.', '她說她永遠不會回來但是她今晚又出現在門口', 'The second message is from someone using my name 😱 and it says run.'];
    const clips = [];
    for (const [index, text] of subtitles.entries()) {
      const keyframe = await keyframeFor(`Shot ${index + 1}: Nico crosses an empty cinema while the city holds its breath, and the lights go out completely.`, index + 1);
      const clip = await generate(provider, { kind: 'clip', input: { shot: { ...shot, ordinal: index + 1 }, keyframe: { assetId: `keyframe-${index}`, localPath: keyframe.file.path }, durationSeconds: 1 } });
      if (clip.kind !== 'clip') throw new Error('expected clip result');
      clips.push({ path: clip.file.path, durationSeconds: 1, text });
    }
    const dir = await mkdtemp(join(tmpdir(), 'microdrama-subtitle-zone-'));
    try {
      const episode = await assemble(clips, clips, dir);
      for (const [index, clip] of clips.entries()) {
        const plain = await firstFrame(clip.path, 0.5);
        const burned = await firstFrame(episode.videoPath, index + 0.5);
        // the subtitle's box: its white glyph pixels, grown by the 12 px its outline and shadow reach
        const box = { left: 720, right: 0, top: 1280, bottom: 0 }; let glyphs = 0;
        for (let y = 0; y < 1280; y += 1) for (let x = 0; x < 720; x += 1) {
          const i = (y * 720 + x) * 3;
          if (Math.min(burned[i], burned[i + 1], burned[i + 2]) < 220 || Math.max(plain[i], plain[i + 1], plain[i + 2]) >= 120) continue;
          glyphs += 1;
          box.left = Math.min(box.left, x - 12); box.right = Math.max(box.right, x + 12); box.top = Math.min(box.top, y - 12); box.bottom = Math.max(box.bottom, y + 12);
        }
        let covered = 0;
        for (let y = Math.max(0, box.top); y <= Math.min(1279, box.bottom); y += 1) for (let x = Math.max(0, box.left); x <= Math.min(719, box.right); x += 1) if (ink(plain, x, y)) covered += 1;
        expect(glyphs, `subtitle ${index + 1} is burned in`).toBeGreaterThan(500);
        expect(covered, `subtitle ${index + 1} (box y ${box.top}-${box.bottom}) covers keyframe ink`).toBe(0);
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('writes schema-valid episode 1 and deterministic episode 2 scripts with memory and enterable continuity', async () => {
    const provider = new MockProvider();
    const logline = 'A night-shift florist discovers every bouquet predicts a customer’s death, and must break the pattern before her sister arrives.';
    const bibleResult = await generate(provider, bibleRequest(logline));
    if (bibleResult.kind !== 'bible') throw new Error('expected bible result');
    const bible = Bible.parse(bibleResult.content);
    const [lead, rival] = bible.characters;

    const ep1Result = await generate(provider, { kind: 'script', input: { bible, targetSeconds: 45, series: { episodeNumber: 1, memory: emptySeriesMemory() } } });
    if (ep1Result.kind !== 'script') throw new Error('expected script result');
    const ep1 = Script.parse(ep1Result.content);
    expect(ep1.question).toBeTruthy();
    expect(ep1.payoff?.tag).toBe('payoff');
    expect(ep1.memory?.happened.length).toBeGreaterThanOrEqual(1);
    expect(ep1.memory?.openThreads.length).toBeGreaterThanOrEqual(1);
    expect(ep1.memory?.stateChanges[0]?.slug).toBe(lead.slug);
    expect(scriptStoryWarnings(ep1, bible)).toEqual([]);

    const memory = foldSeriesMemory([{ number: 1, script: ep1 }]);
    const ep2Input = { bible, targetSeconds: 45, series: { episodeNumber: 2, memory } };
    const ep2Result = await generate(provider, { kind: 'script', input: ep2Input });
    const ep2Again = await generate(provider, { kind: 'script', input: ep2Input });
    if (ep2Result.kind !== 'script' || ep2Again.kind !== 'script') throw new Error('expected script results');
    const ep2 = Script.parse(ep2Result.content);
    expect(ep2).toEqual(Script.parse(ep2Again.content));
    expect(ep2.title).toBe(`${ep1.title} · Ep 2`);
    expect(ep2.question).toBeTruthy();
    expect(ep2.payoff?.tag).toBe('payoff');
    expect(ep2.memory?.happened.length).toBeGreaterThanOrEqual(1);
    expect(ep2.memory?.openThreads[0]).toBe(ep2.cliffhanger.text);
    expect(ep2.memory?.stateChanges[0]?.slug).toBe(lead.slug);
    expect(scriptStoryWarnings(ep2, bible)).toEqual([]);

    // First beat names lead, relationship, and a memory fact from episode 1 with no recap phrasing.
    const firstBeat = `${ep2.beats[0].visual} ${ep2.beats[0].caption ?? ''} ${ep2.beats[0].dialogue ?? ''}`;
    expect(firstBeat).toContain(lead.name);
    expect(firstBeat).toContain(rival.name);
    expect(firstBeat).toContain('sister');
    expect(firstBeat).toContain(memory.previousCliffhanger!);
    expect(firstBeat.toLowerCase()).not.toMatch(/\b(?:previously|last time|last episode|recap|as you know|remember when)\b/);

    // Payoff sits in the last third before the final beat and stays in the last third of shots.
    const lastThirdStart = Math.floor((ep2.beats.length * 2) / 3);
    expect(ep2.beats.slice(lastThirdStart, -1).some((beat) => beat.visual === ep2.payoff!.text)).toBe(true);
    const ep2ShotsResult = await generate(provider, { kind: 'shotList', input: { bible, script: ep2, targetSeconds: 45, series: { episodeNumber: 2, memory } } });
    if (ep2ShotsResult.kind !== 'shotList') throw new Error('expected shot list result');
    const ep2Shots = ShotList.parse(ep2ShotsResult.content).shots;
    expect(shotStoryWarnings({ shots: ep2Shots }, bible, ep2)).toEqual([]);
    const shotLastThirdStart = Math.floor((ep2Shots.length * 2) / 3);
    expect(ep2Shots.slice(shotLastThirdStart, -1).some((s) => s.action.includes(ep2.payoff!.text))).toBe(true);
  });

  it('reports zero cost, preserves the repair flag, and rejects submission without a reservation', async () => {
    const provider = new MockProvider();
    expect(provider.estimate(bibleRequest('x'))).toMatchObject({ usdMicros: 0, repair: false });
    expect(provider.estimate({ kind: 'script', input: { bible: Bible.parse({ premise: 'x', genre: 'x', tropes: [], visualRules, characters: [character], relationships: [], locations: [{ slug: 'primary', name: 'room', description: 'room' }], promises: [], continuityNotes: [] }), targetSeconds: 45, repair: { invalidOutput: '{}', issues: ['bad'] } } })).toMatchObject({ usdMicros: 0, repair: true });
    expect(provider.estimate({ kind: 'clip', input: { shot, keyframe: { assetId: 'keyframe', localPath: '/tmp/keyframe.png' }, durationSeconds: 4 } })).toMatchObject({ usdMicros: 0, repair: false });
    await expect(provider.submit(bibleRequest('x'), { reservationId: '' })).rejects.toThrow('active reservation');
  });
});
