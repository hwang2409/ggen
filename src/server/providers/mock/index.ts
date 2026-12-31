import { applyStyleResolution, styleReferenceIssues } from '../../pipeline/style-reference.js';
import { animeStoryBrief, effectiveStyle } from '../../../shared/style.js';
import { Resvg } from '@resvg/resvg-js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { ZodType } from 'zod';
import { Bible, DOCUMENT_TEXT_MAX, Script, ShotList, type SeriesMemory } from '../../../shared/schema/index.js';
import { getMediaTools } from '../../media/tools.js';
import { driftCheckSubject, freePreviewSkipped } from '../../pipeline/drift-check.js';
import { memoryDigest } from '../../pipeline/series-memory.js';
import { requiredShotCount } from '../../pipeline/shot-list.js';
import { DEFAULT_MOTION_PROMPT, HOOK_SECONDS_MAX, SHOT_SECONDS_MIN } from '../../../shared/shot-limits.js';
import { READING_CHARS_PER_SECOND_MAX } from '../../../shared/captions.js';
import { GenerationOutputError, spendOperation } from '../types.js';
import type {
  GenerationProvider,
  GenerationRequest,
  GenerationResult,
  GenerationStatus,
  SeriesContext,
  SubmittedGeneration,
} from '../types.js';

const WIDTH = 720;
const HEIGHT = 1280;
const MODEL = 'mock';

// Mock templates combine independently valid inputs. Shorten the composed text
// before validation, not the final media prompt (which has no document limit).
function fitText(value: string, max = DOCUMENT_TEXT_MAX): string {
  if (value.length <= max) return value;
  const prefix = value.slice(0, max - 1);
  return `${(prefix.replace(/\s+\S*$/, '') || prefix).trimEnd().replace(/[\uD800-\uDBFF]$/, '')}…`;
}

function parseMockDocument<T>(schema: ZodType<T>, value: unknown, requestId: string, repairAllowed: boolean): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issues = result.error.issues.map(({ path, message }) => `/${path.join('/')}: ${message}`);
  throw new GenerationOutputError(0, requestId, MODEL, { invalidOutput: JSON.stringify(value), issues, repairAllowed });
}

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
  [/lighthouse/i, 'the lighthouse'], [/waitress|diner|cafe/i, 'the diner'], [/funeral|grave|cemetery/i, 'the cemetery'], [/gala|ball\b/i, 'the gala'], [/haunted house/i, 'the haunted house'],
];
// people the logline may name; a closed list, so a slot that needs a person (the lead, the opponent, the owner) never holds a verb or a thing
const PERSON = /^(?:killer|murderer|thief|stalker|kidnapper|blackmailer|spy|enemy|groom|bride|husband|wife|ex|ex-wife|ex-husband|boss|sister|brother|mother|father|son|daughter|twins?|rival|detective|cop|stranger|ceo|heir|heiress|billionaire|keeper|customer|patient|guest|mayor|fianc[eé]e?|lover|client|student|teacher|maid|nurse|doctor|intern|uncle|aunt|neighbou?r|professor|prince|princess|mate|man|woman|girl|boy|partner|friend|dad|mom|nanny|bodyguard|tycoon|alpha|waitress|janitor|surgeon|orphan|widow|bartender|chef|boyfriend|girlfriend|stepmother|stepsister|target|assistant|secretary|waiter|guard|queen|king|duke|assassin|journalist|witness|hunter|employer|vampire|witch|werewolf|senator|director|prisoner|judge|defendant|hacker|lawyer|violinist|pianist|florist|baker|singer|dancer|racer|stuntwoman|courier|diver|omega|ghost|housewife|mom|actress|actor|pilot|soldier|officer|agent|butler|driver|chauffeur|landlord|roommate|coworker|artist|writer|photographer|priest|nun|stepfather|stepbrother|beekeeper|zookeeper|housekeeper|fisherman|farmer|sailor|gardener|cleaner|mechanic|tailor|painter|poet|librarian|hairdresser|barista|cashier|clerk|accountant|banker|scientist|engineer|programmer|chemist|vet|paramedic|firefighter|sheriff|ranger|monk|knight|warrior|wizard|mermaid|cowboy|model|influencer|streamer|idol|rapper|drummer|guitarist|producer|reporter|editor|novelist|author|tutor|coach|athlete|boxer|gambler|smuggler|translator|receptionist|concierge|caretaker|babysitter|governess|servant|cook|butcher|vendor|mailman|postman|trucker|captain|astronaut|empress|emperor|lord|lady|countess|sheikh|survivor|refugee|celebrity|superstar|tenant)$/;
// holdable, filmable things the story's object may be; a closed list, so a person, a place, an event, or a verb never is one
const THING = /^(?:letter|ring|key|phone|necklace|locket|pendant|bracelet|earring|watch|diary|journal|notebook|bouquet|song|badge|camera|parrot|dog|cat|puppy|bottle|message|note|envelope|photo|photograph|video|tape|recording|contract|diamond|baby|cake|shoe|finger|body|knife|gun|file|folder|map|ticket|passport|wallet|bag|suitcase|box|gift|coin|crown|dress|veil|mask|painting|book|laptop|card|invitation|deed|bone|vial|pill|poison)$/;
// places a logline may name after "at" or "inside"; a closed list, so "a loaf of bread" or "the edge of town" is never the setting
const PLACE_NOUN = /^(?:airport|altar|gala|prom|wedding|funeral|party|reunion|hospital|clinic|station|platform|subway|lighthouse|bakery|mansion|castle|palace|church|chapel|hotel|motel|resort|office|school|academy|university|classroom|library|museum|theater|theatre|cinema|bar|club|casino|restaurant|diner|cafe|kitchen|ballroom|cemetery|graveyard|beach|pier|harbor|dock|market|mall|boutique|salon|gym|stadium|courthouse|prison|jail|precinct|farm|ranch|vineyard|apartment|penthouse|villa|cabin|lake|bridge|rooftop|garden|park|lab|studio|stage|embassy|bank|warehouse|factory|garage|orphanage|island|village|firm|company)$/;
// person nouns by gender, so the rival's name fits the role ("June is her mother", "Theo is the groom")
const FEMALE = /^(?:bride|wife|ex-wife|sister|stepsister|mother|stepmother|daughter|heiress|fianc[eé]e|princess|woman|girl|mom|queen|aunt|waitress|girlfriend|widow|witch|actress|housewife|stuntwoman|nun)$/;
const MALE = /^(?:groom|husband|ex-husband|brother|stepbrother|father|stepfather|son|heir|fianc[eé]|prince|man|boy|dad|uncle|king|duke|boyfriend|waiter|actor|butler|priest)$/;
// words that only describe a noun: a phrase that stops on one ("the new hires" read as "the new") has lost its noun
const ADJECTIVE = /^(?:new|old|first|last|next|final|only|dead|real|true|rich|poor|same|whole|wrong|other|own|young|cold|single|secret|lost|quiet|small|big|full|empty|alive|blind|married|engaged|pregnant|missing)$/;
const AUX = /^(?:is|are|was|were|be|been|am|must|can|will|would|could|should|has|have|had|not|never|does|do|did)$/;
// closed lists: a role holds neither ("bride and her sister", "girl who", "mother of", "her sister", "it"); a plain "-s" verb
// counts only when a determiner opens its object ("inherits a", "loves her"), so a plural noun ("twins swap") is no verb
const DETERMINER = /^(?:a|an|the|her|his|their|its|my|our|your|this|that|these|those|every|each|some|no|all|both|one|two|it|he|she|they|him|them|everyone|everybody|someone|somebody|nobody|everything|something|nothing)$/;
const LINK = /^(?:and|or|but|nor|who|whom|whose|which|when|while|where|if|as|of|at|in|inside|on|for|with|to|from|by|into|over|after|before)$/;
const KNOWN_VERB = /^(?:is|has|works|takes|discovers|finds|learns|sees|witnesses|catches|steals|hides|predicts|returns|falls|breaks|loses|meets|gets|opens|reveals)$/;
// a phrase that ends here is a whole noun phrase: punctuation, a link word, the end, or a verb from the closed lists
const CLEAN_END = (next: string) => /^(?:[,.;:!?]|that)$/.test(next) || LINK.test(next) || AUX.test(next) || KNOWN_VERB.test(next);
const singular = (word: string) => !/[^s]s$/.test(word);
/** "a" or "an" by sound, not by letter: "an heir", "a unicorn", "a one-eyed". */
export const article = (word: string) => /^(?:[aei]|o(?!ne)|u(?!ni|s[eu])|hour|heir|honest|honou?r)/i.test(word) ? 'an' : 'a';
const tokens = (text: string) => text.replace(/\u2019/g, "'").match(/[\p{L}'-]+|[,.;:!?]/gu) ?? [];

/**
 * a determiner and up to three words as written ("the CEO" stays "CEO"), what follows them, if they are a predicate
 * ("is the X"), and if they are an aside between commas ("Maya, a florist, ...": who Maya is, not a thing).
 */
type Phrase = { det: string; words: string; head: string; at: number; next: string; predicate: boolean; aside: boolean };
// shortcut: english-only heuristics for the mock; the fal writer reads the logline itself
function nounPhrases(text: string): Phrase[] {
  const list = tokens(text);
  const lower = list.map((token) => token.toLowerCase());
  const found: Phrase[] = [];
  let current: { det: string; words: string[]; at: number; predicate: boolean } | null = null;
  const close = (next: string) => {
    if (current?.words.length) found.push({ ...current, words: current.words.join(' '), head: current.words.at(-1)!.toLowerCase(), next, aside: lower[current.at - 1] === ',' && next === ',' });
    current = null;
  };
  lower.forEach((token, index) => {
    const owner = token.endsWith("'s");
    const bare = owner ? token.slice(0, -2) : token;
    const written = owner ? list[index].slice(0, -2) : list[index];
    const next = lower[index + 1] ?? '.';
    // a possessive ("the alpha king's mate") is a predicate when its owner is
    let ownerPredicate = false;
    if (current) {
      const verb = AUX.test(bare) || KNOWN_VERB.test(bare) || (/[a-z]s$/.test(bare) && !/ss$/.test(bare) && (DETERMINER.test(next) || LINK.test(next)));
      const word = /^[\p{Ll}-]+$/u.test(written) || /^\p{Lu}{2,}$/u.test(written);
      if (!word || LINK.test(bare) || DETERMINER.test(bare) || verb || current.words.length === 3) close(token);
      else {
        if (bare !== 'own') current.words.push(written);
        ownerPredicate = current.predicate;
        if (owner) close("'s");
        // a person word before another one describes it ("his billionaire uncle")
        else if (PERSON.test(bare) && !PERSON.test(next)) close(next);
      }
    }
    if (!current && /^(?:the|a|an|her|his|their|its|every)$/.test(token)) current = { det: token, words: [], at: index, predicate: /^(?:is|are|was|were|be|becomes|as|secretly|really)$/.test(lower[index - 1] ?? '') };
    if (owner) { close("'s"); current = { det: "'s", words: [], at: index, predicate: ownerPredicate }; }
  });
  close('.');
  return found;
}

/**
 * The person the lead is up against: a determiner (the, a, her, his, their) and a person noun from the closed list, so the
 * phrase ends at that noun; not someone's ("the bride's mother"), singular, not what the lead is ("she is the alpha king's mate"), and not the lead's own role. With a read
 * lead it comes after the lead's verb; with none, it is a later person than the first one named ("a cop and a thief").
 * A relative ("her sister") wins over a stranger ("a customer"). Never the victim, so a clue that "has seen" the opponent
 * has seen the killer.
 */
function pickOpponent(phrases: Phrase[], lead: { role: string | null; verbAt: number }, words: string[]) {
  // the victim is not the opponent: "the vial that killed her father", "the murder of her sister"
  const victim = (p: Phrase) => /^(?:kill|kills|killed|murders?|murdered)$/.test(words[p.at - 1] ?? '') || (words[p.at - 1] === 'of' && /^murders?$/.test(words[p.at - 2] ?? ''));
  const people = phrases.filter((p) => PERSON.test(p.head) && !victim(p));
  const later = lead.role ? people.filter((p) => p.at >= lead.verbAt) : people.slice(1);
  const fits = later.filter((p) => p.det !== "'s" && !p.predicate && singular(p.head)
    && p.head !== lead.role?.split(' ').at(-1) && p.words.toLowerCase() !== lead.role);
  return fits.find((p) => /^(?:her|his|their)$/.test(p.det)) ?? fits[0] ?? null;
}

/**
 * The story's object, a thing: one or two words after a determiner that end the phrase, with a head from the closed THING
 * list and at most one modifier that is not a describing word ("the hidden camera", never "the whole pack"), not the head of
 * an "X of Y" phrase ("the body of her rival", "a ring of thieves"), and not the
 * lead, the opponent, or the place. Else none, and the stock object line is used.
 */
function pickObject(phrases: Phrase[], taken: string[]) {
  const thing = phrases.find((p) => p.det !== "'s" && !p.predicate && !p.aside && p.words.split(' ').length <= 2 && CLEAN_END(p.next) && p.next !== 'of'
    && THING.test(p.head) && !ADJECTIVE.test(p.words.split(' ')[0].toLowerCase())
    && !taken.some((slot) => slot.toLowerCase().split(' ').includes(p.head) || p.words.toLowerCase().split(' ').includes(slot.toLowerCase().split(' ').at(-1)!)));
  return thing ? `the ${thing.words}` : null;
}

/**
 * The setting: "at/inside the <noun>" when that noun is in the closed PLACE_NOUN list and ends its phrase (never before "of":
 * "a loaf of bread"), else one a role or noun suggests ("maid": the hotel corridor).
 */
function pickPlace(text: string) {
  const named = /\b(?:at|inside) (?:the|a|an) ([a-z-]+)(?=\s*(?:[,.;:!?]|$|\s(?:and|or|but|who|which|when|while|where|at|in|on|for|with|to|from|by|into|over|after|before|is|was)\b))/.exec(text)?.[1];
  return named && PLACE_NOUN.test(named) ? `the ${named}` : PLACES.find(([pattern]) => pattern.test(text))?.[1] ?? null;
}

/**
 * Whose secret the story keeps when it names no object: the lead's role, else the first person the logline names, never the
 * opponent ("the mayor has the mayor's secret") and never a predicate or a plural; "the same woman" owns as "the woman".
 */
function pickOwner(phrases: Phrase[], lead: string | null, foe: Phrase | null) {
  if (lead) return lead.split(' ').at(-1) !== foe?.head ? lead : null;
  const first = phrases.find((p) => PERSON.test(p.head) && p.det !== "'s" && !p.predicate && singular(p.head));
  return first && first.head !== foe?.head ? (ADJECTIVE.test(first.words.split(' ')[0].toLowerCase()) ? first.head : first.words) : null;
}

/** "thriller" for crime, "romance" for weddings, exes and revenge, "twist" for secrets and swaps, else "default". */
const familyOf = (logline: string) => /murder|kill|crime|witness|corpse|\bbod(?:y|ies)\b|\bdead\b|death|blood|detective|police|\bcops?\b|stalk|haunt|ghost/i.test(logline) ? 'thriller' as const
  : /wedding|bride|groom|\bex\b|ex-|husband|wife|\blove|marr|divorc|cheat|fianc|vows|revenge|\bceo\b|\bboss\b|\bmate\b/i.test(logline) ? 'romance' as const
  : /secret|identity|hidden|\bhides?\b|\blost\b|disguise|swap|switch|fake|pretend|really|reborn|twins?\b/i.test(logline) ? 'twist' as const : 'default' as const;

/**
 * Reads "A <who> <verb>s <discovery>, and must <stake>" loglines: who the lead is, what they find, what is at stake, a
 * proper name if it gives one, and the slots each picker accepts (opponent, object, place, owner). The lead is accepted only
 * as an article and 1-2 lowercase content words ending in a PERSON noun, at the start ("A night-shift florist") or after a scene-setting comma
 * ("During her wedding livestream, a bride"), followed by a full clause (verb + object); anything else leaves the generic
 * template. A slot no picker accepts stays empty, and every template line has a line for that case.
 */
export function readLogline(logline: string) {
  const text = logline.trim().replace(/[.!?]+$/, '');
  const words = text.split(/\s+/);
  const verbAt = words.findIndex((w, index) => index > 0 && index <= 9 && /^[a-z]+s$/.test(w) && !/ss$/.test(w));
  const head = verbAt > 0 ? words.slice(0, verbAt).join(' ') : '';
  // "A lighthouse keeper's parrot is ...": the owner leads, and what they own (the subject) is the story's object
  const owned = head.match(/^(?:An?|The)\s+([a-z][a-z-]{0,30}(?: [a-z][a-z-]{0,30})?)['’]s ([a-z-]+)$/);
  const ownedThing = owned && THING.test(owned[2]) ? owned : null;
  const role = ownedThing?.[1] ?? head.match(/(?:^(?:[Aa]n?|[Tt]he)|,\s*(?:an?|the))\s+([a-z][a-z-]{0,30}(?: [a-z][a-z-]{0,30})?)$/)?.[1];
  const [verb, object] = words.slice(verbAt);
  const clause = Boolean(object) && (KNOWN_VERB.test(verb) || DETERMINER.test(object));
  // the lead is a person: "the old clock" leaves the generic lead
  const who = role && clause && PERSON.test(role.split(' ').at(-1)!) && !role.split(' ').some((w) => DETERMINER.test(w) || LINK.test(w)) ? role : null;
  const action = who ? `${ownedThing ? `whose ${ownedThing[2]} ` : ''}${words.slice(verbAt).join(' ')}` : null;
  const [discovery, stake] = action ? action.split(/,?\s+and\s+(?=must\b|has to\b|needs to\b|tries to\b)/i) : [];
  const first = words[0];
  const place = pickPlace(text);
  const phrases = nounPhrases(text);
  const foe = pickOpponent(phrases, { role: who, verbAt: tokens(head).length }, tokens(text).map((token) => token.toLowerCase()));
  const foeText = foe ? `${/^(?:her|his|their)$/.test(foe.det) ? foe.det : 'the'} ${foe.words}` : null;
  return {
    who,
    discovery: discovery ?? null,
    stake: stake ?? null,
    /** the opponent when the logline names them as the lead's own ("her sister"): "sister" */
    relation: foe && /^(?:her|his|their)$/.test(foe.det) ? foe.words : null,
    // a capital after a preposition or an article is a place or a describing word ("In Paris", "an American"), not the lead's name
    name: [...text.matchAll(/(?:(\w+)\s+)?\b([A-Z][a-z]+)\b/g)].find(([, before, w]) => w !== first && w !== 'I' && !LINK.test(before?.toLowerCase() ?? '') && !DETERMINER.test(before?.toLowerCase() ?? ''))?.[2] ?? null,
    place,
    /** the person the lead is up against, as written: "the killer", "her enemy", "the CEO" */
    foe: foeText,
    /** the story's object: "the parrot", "the song", "the wedding livestream" */
    object: ownedThing ? `the ${ownedThing[2]}` : pickObject(phrases, [who ?? '', foe?.words ?? '', place ?? '']),
    /** whose secret the story keeps when it has no object: the lead's role, never the opponent */
    owner: pickOwner(phrases, who, foe),
    /** only a logline about a killing gets lines that name a killer */
    murder: /murder|\bkill/i.test(text),
    family: familyOf(text),
  };
}

/** who the rival is to the lead, from the logline: "Mara's sister", "the killer", or null. */
const opponent = (story: ReturnType<typeof readLogline>, lead: string) =>
  story.foe?.replace(/^(?:her|his|their) /, `${lead}'s `) ?? null;

function animeCast(logline: string, story: ReturnType<typeof readLogline>, seed: string) {
  const locale = /^(?:In|Near|Outside) ([^,]+),/.exec(logline)?.[1]
    ?? /\b(?:in|near|outside) ((?:[A-Z][\p{L}’'-]*)(?: [A-Z][\p{L}’'-]*)*)/u.exec(logline)?.[1];
  const name = locale ? readLogline(logline.replace(locale, 'the area')).name : story.name;
  const lead = name ?? word(seed, 0, ['Aoi', 'Mei', 'Yuki', 'Sora']);
  const foeHead = story.foe?.split(' ').at(-1)?.toLowerCase() ?? '';
  const rivalNames = FEMALE.test(foeHead) ? ['Mio', 'Rin'] : MALE.test(foeHead) ? ['Ren', 'Riku'] : ['Kaoru', 'Haru', 'Ren', 'Rin'];
  return { lead, rival: word(seed, 8, rivalNames.filter((n) => n !== lead)), locale: locale ?? 'a Japanese town' };
}

function makeBible(input: Extract<GenerationRequest, { kind: 'bible' }>['input']) {
  const seed = hash(`${input.logline}|${input.genre ?? ''}|${(input.tropes ?? []).join(',')}`);
  const story = readLogline(input.logline);
  const cast = input.style?.mode === 'anime' ? animeCast(input.logline, story, seed) : undefined;
  const lead = cast?.lead ?? story.name ?? word(seed, 0, ['Mara', 'Iris', 'Nico', 'Sora']);
  const foeHead = story.foe?.split(' ').at(-1)?.toLowerCase() ?? '';
  // never the lead's own name: "Theo is up against Theo"
  const rivalNames = !story.foe ? ['Vale', 'June', 'Theo', 'Ren'] : FEMALE.test(foeHead) ? ['June', 'Ada'] : MALE.test(foeHead) ? ['Theo', 'Cal'] : ['Vale', 'Ren'];
  const rival = cast?.rival ?? word(seed, 8, rivalNames.filter((n) => n !== lead));
  const against = opponent(story, lead);
  // no known place: the lead's own corner keeps the logline's nouns on screen
  const place = story.place ?? (story.who ? `the ${story.who}'s corner` : word(seed, 16, ['the last train', 'a rooftop diner', 'the night market', 'an empty cinema']));
  return {
    premise: input.logline,
    genre: input.genre ?? 'romantic suspense',
    tropes: input.tropes ?? ['secret promise', 'one last chance'],
    visualRules: { aspect: '9:16', palette: ['midnight blue', 'warm amber', 'soft rose'], lensLighting: ['50mm close-ups', 'neon edge light'], style: input.style },
    characters: [
      { slug: 'lead', name: fitText(lead, 200), role: story.who ? fitText(`the ${story.who}`, 200) : 'the person who cannot leave',
        description: fitText(story.who && story.discovery ? `${lead}, ${article(story.who)} ${story.who}, ${story.discovery}.` : `${lead} carries the unanswered part of the premise.`), wardrobe: 'deep blue jacket with a warm amber scarf', identityRules: ['short dark hair', 'steady gaze', 'amber scarf'] },
      { slug: 'rival', name: rival, role: against ? fitText(against, 200) : 'the person holding the truth', description: fitText(against ? `${rival} is ${against}, and knows what the lead has been avoiding.` : `${rival} knows what the lead has been avoiding.`), wardrobe: 'cream coat with a rose pin', identityRules: ['cream coat', 'rose pin', 'calm expression'] },
    ],
    props: [{ slug: 'amber-scarf', name: 'Amber scarf', description: 'Warm amber wool scarf with short fringe and a loose weave.', neutralAppearance: 'Warm amber wool scarf with short fringe and a loose weave.' }],
    relationships: [fitText(story.relation ? `${rival} is ${against}, and both keep the secret in the premise.` : against ? `${lead} is up against ${rival}, ${against}.` : `${lead} and ${rival} share a promise neither will name.`)],
    locations: [
      { slug: 'primary', name: fitText(place, 200), description: fitText(`${place.charAt(0).toUpperCase()}${place.slice(1)}${cast ? ` in ${cast.locale}` : ''}: compact and cinematic, lit after dark.`) },
      { slug: 'threshold', name: 'the blue-lit doorway', description: 'A narrow threshold where choices become public.' },
    ],
    promises: ['the secret will surface before sunrise', 'one choice will change their relationship'],
    continuityNotes: ['keep the amber scarf and rose pin visible when characters face one another'],
  };
}

/** "The Subway Violinist" from the lead's role, else the logline's first clause ("In a Small Town"): never one fixed title. */
function episodeTitle(logline: string, who: string | null) {
  const words = who ? ['the', ...who.split(/\s+/)] : logline.replace(/[,.!?;:].*$/, '').split(/\s+/);
  const title = words.map((w, index) => index > 0 && /^(?:a|an|the|of|in|on|at|to|for|and|or|but|as|by|from|with|into|over)$/i.test(w) ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  // a long title ends at a whole word (and not on a dash), never inside one
  return (title.length <= 120 ? title : title.slice(0, 121).replace(/\s+\S*$/, '').replace(/[\s—–-]+$/, '')) || 'Episode 1';
}

function resolveMockBible(input: Extract<GenerationRequest, { kind: 'bible' }>['input'], requestId: string) {
  const bible = input.styleOnly ?? parseMockDocument(Bible, makeBible(input), requestId, !input.repair);
  const style = input.style;
  const reference = style?.reference;
  if (!reference || !input.resolveStyle) return bible;
  const seed = hash(reference.toLowerCase());
  // Use "unknown anime" to exercise fallback without making a paid request.
  const resolution = /^unknown anime$/i.test(reference) ? { status: 'unrecognized' } : {
    status: 'resolved',
    avoidTerms: [`Mock franchise emblem ${seed.slice(48, 56)}`],
    brief: {
      ...animeStoryBrief(style),
      linework: `${word(seed, 0, ['Tapered ink', 'Fine pen', 'Bold brush', 'Dry pencil', 'Variable-weight ink'])} contours with ${word(seed, 8, ['spare', 'crosshatched', 'delicate', 'broken'])} interior strokes.`,
      shading: `${word(seed, 16, ['Hard-edged two-tone', 'Directional cel', 'Soft feathered', 'Flat graphic', 'Broad brushed'])} shadows with ${word(seed, 24, ['narrow', 'broken', 'diffuse', 'sharp'])} highlights.`,
      characterDesign: `Original ${word(seed, 32, ['angular', 'rounded', 'square', 'long', 'compact'])} faces, expressive eyes, readable hair silhouettes, distinct proportions, and practical layered clothing.`,
      framing: `${word(seed, 40, ['Tight reaction close-ups', 'Layered depth', 'Balanced mid-shots', 'Centered silhouettes', 'Off-center close-ups'])} with room for gestures.`,
    },
  };
  const { content, issues } = applyStyleResolution(bible, style, resolution);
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
 * wording comes from one of four families picked by the premise's cues. Every line is true for any value its slot can hold
 * and has a line for an empty slot; hooks and cliffhangers fit two seconds at reading speed.
 */
function arc(bible: MockBible) {
  const L = bible.characters[0]?.name ?? 'The lead';
  const R = bible.characters[1]?.name ?? 'The rival';
  const story = readLogline(bible.premise);
  const P = bible.locations[0]?.name ?? 'the empty street';
  const foe = opponent(story, L);
  const F = foe ?? R;
  // the opponent in the lead's own mouth: "Mara's father" -> "my father"
  const M = F.replace(`${L}'s `, 'my ');
  const tag = foe ? `, ${foe},` : '';
  const { object, murder } = story;
  // T is a thing a hand can hold or a camera can find ("the parrot", else "the nurse's key"); S is what people talk about,
  // the owner's secret when the premise names no thing
  const stock = { thriller: 'file', romance: 'ring', twist: 'locket', default: 'key' }[story.family];
  const T = object ?? (story.owner ? `the ${story.owner}'s ${stock}` : `the ${stock}`);
  const S = object ?? (story.owner ? `the ${story.owner}'s secret` : T);
  const cap = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
  // the first candidate that a viewer can read in the shortest shot; every call ends with a short line, so this never runs long
  const fit = (...lines: (string | false | null)[]) => lines.find((line): line is string => typeof line === 'string' && line.length <= CAPTION_CHARS_MIN_SHOT) ?? 'Not again.';
  const clock: Beat | null = story.stake ? { visual: `The clock jumps forward: ${L} ${story.stake}.`, caption: 'Time is running out.' } : null;
  const family = {
    thriller: () => ({
      question: `Will ${L} keep ${S} safe at ${P} and force who is watching to show themselves?`,
      hook: fit(murder && object && `${cap(T)} knows who did it.`, murder && `${L}: I saw who did it.`, murder && 'I saw who did it.', object && `${cap(T)} is a warning.`, foe && `${L}: ${cap(M)} is here.`, `${L}: Someone is here.`, 'Someone is here.'),
      opening: murder && object ? `At ${P}, ${L} freezes: ${T} has seen ${foe ?? 'the killer'}.` : `At ${P}, ${L} looks up from ${T}: ${foe ?? 'someone'} is watching.`,
      cliffhanger: fit(murder && object && `${cap(T)} says the killer's name.`, foe && `${cap(foe)} is already inside.`, object && `${cap(T)} was the warning.`, murder ? 'The killer is already inside.' : 'Someone is already inside.'),
      beats: [
        [6, { visual: `${L} pulls the amber scarf up, keeps ${S} hidden, and scans ${P} for anyone watching.`, caption: 'Act normal. Breathe.' }],
        [3, clock ?? { visual: `The lights at ${P} die, and someone whispers about ${S}.`, caption: 'There is no way out.' }],
        [2, { visual: `${R}${tag} steps out of the dark at ${P}, eyes on ${T}.`, dialogue: `${R}: You look pale.` }],
        [4, { visual: `${L} pulls ${R} away from ${T}.`, dialogue: `${L}: You knew all along.` }],
        [7, { visual: `${R} shows a photo: ${L} at ${P} on the night it happened.`, dialogue: `${R}: Look closer.` }],
        [5, { visual: `${L} thinks about ${S}, thumb over the call button.`, dialogue: `${L}: If I tell, I am next.` }],
        [9, { visual: `A message about ${S} arrives, signed with ${L}'s own name.`, dialogue: `${L}: I never sent this.` }],
        [10, { visual: `${R} blocks the only way out of ${P}.`, dialogue: `${R}: Leave it alone.` }],
        [8, { visual: `${L} steps into the light, ready to tell everyone about ${S}.`, dialogue: `${L}: Everyone will know.` }],
        [11, { visual: `${R} makes one call, and a lock turns somewhere in ${P}.`, caption: 'Someone was waiting.' }],
        [1, { visual: `Footsteps cross ${P} and stop; ${L} keeps ${S} close, pulls the amber scarf tight, and reaches for the door.`, dialogue: `${L}: Show yourself.` }],
      ],
    }),
    romance: () => ({
      question: `Will ${L} confront ${F} with ${T} and demand the truth?`,
      hook: fit(`${L}: I know what ${M} did.`, `${L}: I know what you did.`, 'I know what you did.'),
      opening: `At ${P}, ${L} stops smiling and looks straight at ${F}.`,
      cliffhanger: fit(`${cap(F)} planned all of it.`, `${R} planned all of it.`, 'It was all planned.'),
      beats: [
        [6, { visual: `${L} hides a shaking hand in the amber scarf as ${P} fills with guests.`, caption: 'Smile. Not yet.' }],
        [3, clock ?? { visual: `Music swells across ${P}, and every guest is whispering about ${S}.`, caption: 'Everyone is watching.' }],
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
      question: `Will ${L} face ${F} with ${S} and force the real truth out?`,
      hook: fit(`${L}: Who are you really?`, 'Who are you really?'),
      opening: `At ${P}, ${L} catches ${R} staring at ${T}.`,
      cliffhanger: fit(`${cap(F)} knew about ${S} first.`, `${cap(F)} knew first.`, `${R} knew first.`, 'Someone knew first.'),
      beats: [
        [6, { visual: `${L} pulls the amber scarf up, keeps ${T} out of sight, and studies every face at ${P}.`, caption: 'Nobody can know.' }],
        [3, clock ?? { visual: `The lights at ${P} flicker, and a stranger asks about ${S}.`, caption: 'Someone knows.' }],
        [2, { visual: `${R}${tag} steps out at ${P} and asks, quietly, about ${S}.`, dialogue: `${R}: I know what you are.` }],
        [4, { visual: `${L} pulls ${R} away from ${T}.`, dialogue: `${L}: Who told you?` }],
        [7, { visual: `${R} shows an old photo from ${P}: two faces, one name.`, dialogue: `${R}: Look at the date.` }],
        [5, { visual: `${L} looks from ${T} to the door and does the math.`, dialogue: `${L}: If they find out, I lose.` }],
        [9, { visual: `A letter about ${S} arrives, signed with ${L}'s real name.`, dialogue: `${L}: Nobody calls me that.` }],
        [10, { visual: `${R} blocks the way out of ${P}.`, dialogue: `${R}: Keep the secret.` }],
        [8, { visual: `${L} steps into the light at ${P} with ${T} in plain view.`, dialogue: `${L}: Then let them look.` }],
        [11, { visual: `${R} makes one call, and every phone at ${P} buzzes at once.`, caption: 'The secret is out.' }],
        [1, { visual: `${L} pulls the amber scarf tight, keeps ${S} close, and turns to face ${F}.`, dialogue: `${L}: Say my real name.` }],
      ],
    }),
    default: () => ({
      question: `Will ${L} protect ${S} at ${P} and confront who is behind the door?`,
      hook: fit(`${L}: Where did ${T} go?`, `${L}: Where did it go?`, 'Where did it go?'),
      opening: `At ${P}, ${L} finds the spot where ${T} should be, empty.`,
      cliffhanger: fit(`${cap(F)} has had ${T} all along.`, `${cap(F)} has ${T}.`, `${cap(F)} has it.`, `${R} has it.`, 'Someone has it.'),
      beats: [
        [6, { visual: `${L} hides the shock behind the amber scarf and scans ${P} for anyone watching.`, caption: 'Breathe. Act normal.' }],
        [3, clock ?? { visual: `The lights at ${P} flicker, and someone else is asking about ${S}.`, caption: 'There is no way out.' }],
        [2, { visual: `${R}${tag} steps from the blue light at ${P}, holding a clue about ${S}.`, dialogue: `${R}: Looking for something?` }],
        [4, { visual: `${L} pulls ${R} aside, away from the empty spot where ${T} was.`, dialogue: `${L}: You knew all along.` }],
        [7, { visual: `${R} shows a photo of ${T} with ${L} at the center of it.`, dialogue: `${R}: Look closer.` }],
        [5, { visual: `${L} holds the only proof about ${S} and looks at the way out.`, dialogue: `${L}: If I say it, I lose.` }],
        [9, { visual: `A message about ${S} arrives, signed with ${L}'s own name.`, dialogue: `${L}: I never sent this.` }],
        [10, { visual: `${R} blocks the exit of ${P}, voice low.`, dialogue: `${R}: Walk away now.` }],
        [8, { visual: `${L} steps past ${R} into the light, ready to tell everyone about ${S}.`, dialogue: `${L}: Everyone will know.` }],
        [11, { visual: `${R} makes one call, and a lock turns somewhere in ${P}.`, caption: 'Someone was waiting.' }],
        [1, { visual: `Footsteps stop behind the door at ${P}; ${L} keeps ${S} close and pulls the amber scarf tight.`, dialogue: `${L}: Show yourself.` }],
      ],
    }),
  }[story.family]();
  const { hook, cliffhanger } = family;
  // story order; `rank` says which beats a short episode keeps first (1 = always), so every length keeps a full arc
  const ranked = family.beats as [number, Beat][];
  const interior = (count: number) => ranked.filter(([rank]) => rank <= count).map(([, beat]) => beat);
  return {
    lead: L, rival: R, place: P, target: F, thing: T, secret: S, story, question: family.question, hook, cliffhanger, interior, fit,
    opening: { visual: family.opening, caption: hook },
    closing: { visual: `${L} turns the handle. ${cliffhanger}`, caption: cliffhanger },
  };
}

function cliffhangerObject(memory: SeriesMemory, fallback: string): string {
  const source = memory.previousCliffhanger ?? memory.openThreads[0] ?? '';
  const phrases = nounPhrases(source);
  const thing = phrases.find((p) => THING.test(p.head));
  if (thing) return `the ${thing.words}`;
  const nonGeneric = phrases.find((p) => p.det !== "'s" && p.words.split(' ').length <= 2 && !/^(?:all|it|one|way|night|time|name)$/i.test(p.head));
  if (nonGeneric) return `the ${nonGeneric.words}`;
  const wordMatch = source.match(/\b([a-z]{4,})\b/i);
  return wordMatch ? `the ${wordMatch[1].toLowerCase()}` : fallback;
}

function makeScript(bible: MockBible, targetSeconds: number, series?: SeriesContext) {
  const episode = arc(bible);
  const count = mockShotCount(targetSeconds);
  const leadSlug = bible.characters[0]?.slug ?? 'lead';
  const baseTitle = episodeTitle(bible.premise, episode.story.who);

  if (series && series.episodeNumber >= 2) {
    const L = episode.lead;
    const R = episode.rival;
    const P = episode.place;
    const cap = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
    const epSeed = hash(`${bible.premise}|ep:${series.episodeNumber}|${memoryDigest(series.memory)}`);
    const suffix = ` · Ep ${series.episodeNumber}`;
    const title = `${baseTitle.slice(0, 200 - suffix.length).trimEnd()}${suffix}`;
    const rivalRole = bible.characters[1]?.role ?? '';
    const relationPhrase = episode.story.relation
      ? `your ${episode.story.relation}`
      : rivalRole.startsWith(`${L}'s `)
        ? `your ${rivalRole.slice(L.length + 3)}`
        : episode.story.foe
          ?? (rivalRole && rivalRole !== 'the person holding the truth' ? rivalRole : R);
    const rawObj = cliffhangerObject(series.memory, episode.thing);
    const obj = rawObj.toLowerCase() === relationPhrase.toLowerCase() ? episode.thing : rawObj;
    const hook = episode.fit(
      `${L}, ${relationPhrase} kept ${obj}.`,
      `${L}: ${relationPhrase} has ${obj}.`,
      `${L}, ${R} kept ${obj}.`,
      `${L}: ${R} has ${obj}.`,
      `${L}: ${relationPhrase} lied.`,
      `${L}: ${R} has it.`,
    );
    const prevFact = series.memory.previousCliffhanger ?? series.memory.openThreads[0] ?? `${R} kept ${obj}`;
    const relationTag = relationPhrase === R ? '' : ` (${relationPhrase})`;
    const opening: Beat = {
      visual: fitText(`At ${P}, ${L} confronts ${R}${relationTag} over ${obj}: ${prevFact}`),
      caption: hook,
    };
    const question = fitText(`Will ${L} take back ${obj} from ${R} and expose the truth at ${P}?`, 300);
    const payoffVisual = fitText(`${L} corners ${R} at ${P}, reclaims ${obj}, and forces the truth out in the open.`);
    const payoffDialogue = episode.fit(`${L}: ${cap(obj)} is mine now.`, `${L}: Now everyone knows.`, 'Now everyone knows.');
    const payoffBeat: Beat = { visual: payoffVisual, dialogue: payoffDialogue };
    const baseInterior = episode.interior(count - 2);
    const interior = [...baseInterior.slice(0, Math.max(0, count - 3)), payoffBeat];
    const bareObj = obj.replace(/^the /, '');
    const cliffhangerCandidates = [
      episode.fit(`${R} calls someone above ${L}.`, `${R} makes one call.`, 'A new name appears.'),
      episode.fit(`A second ${bareObj} arrives.`, `${cap(obj)} is a trap.`, 'It was a decoy.'),
      episode.fit(`${L}'s phone shows ${R}'s witness.`, `${R} was never alone.`, 'Someone else watched.'),
      episode.fit(`The door locks behind ${L}.`, `${cap(P)} is sealed shut.`, 'No one leaves tonight.'),
    ];
    const fresh = cliffhangerCandidates.filter((line) => line !== series.memory.previousCliffhanger);
    const pool = fresh.length ? fresh : cliffhangerCandidates;
    const cliffhanger = pool[number(epSeed, 0) % pool.length];
    const closing: Beat = { visual: fitText(`${L} turns as the next trap springs. ${cliffhanger}`), caption: cliffhanger };
    const beats = [opening, ...interior, closing].map((beat) => ({ ...beat, visual: fitText(beat.visual) }));
    const openThreads = [
      fitText(cliffhanger, 200),
      ...series.memory.openThreads.slice(1).map((thread) => fitText(thread, 200)),
    ]
      .filter((thread, index, list) => Boolean(thread) && list.indexOf(thread) === index)
      .slice(0, 6);
    return {
      title,
      targetSeconds,
      question,
      hook: { text: hook, tag: 'hook' },
      beats,
      payoff: { text: payoffVisual, tag: 'payoff' },
      cliffhanger: { text: cliffhanger, tag: 'cliffhanger' },
      memory: {
        happened: [fitText(payoffVisual, 200)],
        openThreads,
        stateChanges: [{
          slug: fitText(leadSlug, 100),
          state: fitText(`${L} reclaimed ${obj} from ${R} in episode ${series.episodeNumber}`, 200),
        }],
      },
    };
  }

  const beats = [episode.opening, ...episode.interior(count - 2), episode.closing]
    .map((beat) => ({ ...beat, visual: fitText(beat.visual) }));
  const payoffText = (beats.at(-2) ?? beats[0]).visual;
  return {
    title: baseTitle,
    targetSeconds,
    question: fitText(episode.question, 300),
    hook: { text: episode.hook, tag: 'hook' },
    beats,
    payoff: { text: payoffText, tag: 'payoff' },
    cliffhanger: { text: episode.cliffhanger, tag: 'cliffhanger' },
    memory: {
      happened: [fitText(payoffText, 200)],
      openThreads: [fitText(episode.cliffhanger, 200)],
      stateChanges: [{
        slug: fitText(leadSlug, 100),
        state: fitText(`${episode.lead} confronted ${episode.target} at ${episode.place} over ${episode.secret}`, 200),
      }],
    },
  };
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
  const arcInterior = arc(bible).interior(Infinity);
  const interior = spread([...written, ...arcInterior.filter((beat) => !seen.has(beat.visual))].slice(0, Math.max(written.length, count - 2)), count - 2);
  if (script.payoff && interior.length > 0) {
    const payoffText = script.payoff.text.trim().toLowerCase();
    const matchesPayoff = (beat: Beat) => {
      const visual = beat.visual.trim().toLowerCase();
      return visual === payoffText || visual.includes(payoffText) || payoffText.includes(visual);
    };
    const lastThirdInteriorStart = Math.max(0, Math.floor((count * 2) / 3) - 1);
    if (!interior.slice(lastThirdInteriorStart).some(matchesPayoff)) {
      const existingIndex = interior.findIndex(matchesPayoff);
      if (existingIndex >= 0) {
        const [moved] = interior.splice(existingIndex, 1);
        interior.push(moved);
      } else {
        const sourcePayoff = written.find(matchesPayoff)
          ?? arcInterior.find(matchesPayoff)
          ?? { visual: fitText(script.payoff.text) };
        interior[interior.length - 1] = sourcePayoff;
      }
    }
  }
  const scenes: Beat[] = [
    { visual: script.beats.length > 1 ? script.beats[0].visual : script.hook.text, caption: script.hook.text },
    ...interior,
    { visual: script.beats.length > 1 ? script.beats[script.beats.length - 1].visual : script.cliffhanger.text, caption: script.cliffhanger.text },
  ];
  return { shots: durations.map((durationSeconds, index) => {
    const scene = scenes[index];
    const action = fitText(scene.visual);
    const palettePrompt = `vertical microdrama frame, ${bible.visualRules.palette.join(', ')}, ${action}`;
    // Keep the entire action when the optional palette prefix would overflow.
    const imagePrompt = bible.visualRules.style?.mode === 'anime' || palettePrompt.length > DOCUMENT_TEXT_MAX ? action : palettePrompt;
    // slugs come from the bible it is given: a fal-written or edited bible names its own people and places
    return { ordinal: index + 1, durationSeconds, castSlugs: bible.characters.slice(0, index % 3 === 0 ? 1 : 2).map((c) => c.slug),
      propSlugs: /amber scarf/i.test(scene.visual) ? bible.props.filter((prop) => prop.slug === 'amber-scarf').map((prop) => prop.slug) : [],
      locationSlug: (bible.locations[index > 6 ? 1 : 0] ?? bible.locations[0]).slug, framing: ['extreme close-up', 'wide vertical', 'over-shoulder'][number(seed, (index * 8) % 56) % 3],
      action, dialogue: scene.dialogue, subtitle: scene.caption,
      // one shot ends in a written position, so the end-position field has sample data
      ...(index === 1 ? { endState: 'The lead ends one step closer to the camera, centered in frame.' } : {}),
      continuityNotes: bible.continuityNotes[0] ?? 'match the previous eyeline',
      imagePrompt,
      motionPrompt: DEFAULT_MOTION_PROMPT,
    };
  }) };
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
  /** How many times each end frame request was drawn: a redraw sends the same request, so the draw number varies its seed and pixels. */
  private readonly endDraws = new Map<string, number>();

  constructor(options: MockProviderOptions = {}) {
    this.invalidOutputFor = options.invalidOutputFor;
  }

  estimate(request: GenerationRequest) { return { usdMicros: 0, model: MODEL, operation: spendOperation(request), repair: 'repair' in request.input && Boolean(request.input.repair) }; }

  async submit(request: GenerationRequest, options: { reservationId: string }): Promise<SubmittedGeneration> {
    if (!options.reservationId) throw new Error('mock generation requires an active reservation');
    // the pipeline marks free preview keyframes and clips skipped and never submits a check
    if (request.kind === 'clipCheck' || request.kind === 'keyframeCheck') throw new Error(freePreviewSkipped(driftCheckSubject(request)));
    if (request.kind === 'wardrobeCheck') throw new Error(freePreviewSkipped('clip'));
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
    if (request.kind === 'clipCheck' || request.kind === 'keyframeCheck') throw new Error(freePreviewSkipped(driftCheckSubject(request)));
    if (request.kind === 'wardrobeCheck') throw new Error(freePreviewSkipped('clip'));
    if (request.kind === 'neutralAppearance') return { kind: 'neutralAppearance', neutralAppearance: 'A simple, solid object with a matte finish.', actualUsdMicros: 0, model: MODEL, providerRequestId };
    if (request.kind === 'bible') return { kind: 'bible', content: resolveMockBible(request.input, providerRequestId), actualUsdMicros: 0, model: 'mock', providerRequestId };
    if (request.kind === 'script') return { kind: 'script', content: parseMockDocument(Script, makeScript(request.input.bible, request.input.targetSeconds, request.input.series), providerRequestId, !request.input.repair), actualUsdMicros: 0, model: 'mock', providerRequestId };
    if (request.kind === 'shotList') {
      const content = parseMockDocument(ShotList, makeShotList(request.input.bible, request.input.script, request.input.targetSeconds), providerRequestId, !request.input.repair);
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
      // read only by the drift check: another shot's edit must not change this shot's mock media
      if (key === 'later') return undefined;
      return value;
    });
    // an end frame redraw is the same request again: its draw number varies the seed, so each version shows different pixels
    const baseKey = hash(anime ? `anime:${seedText}` : seedText);
    const isEnd = request.kind === 'keyframe' && request.input.end !== undefined;
    const draw = isEnd ? (this.endDraws.get(baseKey) ?? 0) + 1 : 1;
    if (isEnd) this.endDraws.set(baseKey, draw);
    const fileKey = draw > 1 ? hash(`${baseKey}:draw${draw}`) : baseKey;
    const requestedSeed = request.kind === 'clip' ? undefined : request.input.seed;
    const seed = requestedSeed ?? number(draw > 1 ? hash(`${seedText}:draw${draw}`) : hash(seedText));
    const accent = ['#d88c72', '#8eb8a5', '#d6b36a', '#9b9bd0'][seed % 4];
    if (request.kind !== 'clip') {
      const svgPath = path.join(root, `${fileKey}.svg`);
      const pngPath = path.join(root, `${fileKey}.png`);
      const svg = request.kind === 'characterReference'
        ? ('prop' in request.input
          ? svgCard('free preview · prop reference', request.input.prop.name, accent, 'name', anime)
          : svgCard('free preview · character reference', request.input.character.name, accent, 'name', anime))
        // no shot number: it is burned into the pixels, so a renumber would make it wrong
        : request.input.end ? svgCard(`free preview · end frame${draw > 1 ? ` · draw ${draw}` : ''}`, request.input.end.endState, accent, 'action', anime)
        : svgCard('free preview · keyframe', request.input.shot.action, accent, 'action', anime);
      await writeFile(svgPath, svg);
      await writeFile(pngPath, new Resvg(svg, { fitTo: { mode: 'width', value: WIDTH } }).render().asPng());
      return { kind: request.kind, file: { path: pngPath, mime: 'image/png', width: WIDTH, height: HEIGHT }, actualUsdMicros: 0, model: 'mock', seed, providerRequestId };
    }
    const keyframePath = request.input.keyframe.localPath;
    try { await readFile(keyframePath); } catch { throw new Error(`keyframe file is missing: ${keyframePath}`); }
    const clipPath = path.join(root, `${fileKey}.mp4`);
    const seconds = request.input.durationSeconds;
    const zoom = `zoompan=z='min(zoom+${anime ? '0.0004,1.04' : '0.0008,1.08'})':d=1:s=${WIDTH}x${HEIGHT}:fps=30`;
    const { end } = request.input;
    if (end) {
      try { await readFile(end.localPath); } catch { throw new Error(`end keyframe file is missing: ${end.localPath}`); }
    }
    // with an end frame the preview fades from the keyframe into it, so its last frame is the end frame
    const video = end
      ? ['-loop', '1', '-t', String(seconds), '-i', keyframePath, '-loop', '1', '-t', String(seconds), '-i', end.localPath,
        '-filter_complex', `[0]${zoom},format=yuv420p[a];[1]scale=${WIDTH}:${HEIGHT},setsar=1,fps=30,format=yuv420p[b];[a][b]xfade=transition=fade:duration=${seconds * 0.4}:offset=${seconds * 0.5}`, '-t', String(seconds)]
      : ['-loop', '1', '-i', keyframePath, '-t', String(seconds), '-vf', zoom];
    await run(['-y', ...video, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', clipPath]);
    await readFile(clipPath);
    return { kind: 'clip', file: { path: clipPath, mime: 'video/mp4', width: WIDTH, height: HEIGHT, durationSeconds: request.input.durationSeconds }, actualUsdMicros: 0, model: 'mock', seed, providerRequestId };
  }
}

export async function generate(provider: MockProvider, request: GenerationRequest, reservationId = 'mock-reservation') {
  const submitted = await provider.submit(request, { reservationId });
  const status = await provider.poll(submitted);
  return provider.collect(submitted, status);
}
