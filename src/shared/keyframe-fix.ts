import { readEarly, readEndPosition, readLooksDifferent, readStaging, readUnexpected } from './finding-text';
import { propFraming, propStateAt } from './prop-frame';
import { writesDark } from './light-state';
import { KEYFRAME_FIX_INSTRUCTION_MAX } from './schema/generation';
import type { DriftCheck } from './schema/index';

type Finding = NonNullable<DriftCheck['findings']>[number];
// the shot's props: those it lists (`propSlugs`) and those it writes a state for
type Shot = { castSlugs: readonly string[]; endState?: string; propSlugs?: readonly string[]; propStates?: readonly { slug: string; state: string; endState?: string }[] };
/** The frame a fix edits: the start keyframe (the shot's opening) or the end frame (its closing moment). */
export type FixMoment = 'opening' | 'closing';
type Subject = { slug: string; name: string };
// a bible prop: its neutral look names the parts it holds ("a central unlit tallow candle")
type Prop = Subject & { neutralAppearance?: string };

// "A second matchstick" inside a sentence; a name keeps its capital
const article = (text: string) => text.replace(/^(?:A|An|The)\b/, (word) => word.toLowerCase());
const bare = (text: string) => text.trim().replace(/[.\s]+$/, '');
// a lit state a later shot makes ("a lit tallow candle", "a burning paper lantern")
const LIT = /\b(?:lit|burning|glowing|alight|aflame|ablaze|flaming)\b/i;
const nameWords = (name: string) => name.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 2);

/** How the shot writes a prop at the frame's moment: as a framing (part of it, none of it) when the state says so, else its state. */
function propLine(prop: Subject, state: string | undefined, moment: FixMoment): string {
  if (!state) return `Show the ${prop.name} as in its reference.`;
  const { kind } = propFraming(state, prop.name);
  if (kind === 'out') return `Take the ${prop.name} out of the frame (${bare(state)}).`;
  if (kind === 'part') return `Only part of the ${prop.name} may be in frame (${bare(state)}); the frame edge cuts off the rest.`;
  return `Show the ${prop.name} as the shot writes it${moment === 'closing' ? ' at the end' : ''}: ${bare(state)}.`;
}

type Context = {
  cast: readonly Subject[];
  propIn: (text: string) => Prop | undefined;
  /** The shot's prop another thing is a part of ("candle": the lantern whose state or look names a candle), if any. */
  holderOf: (part: string) => Prop | undefined;
};
/**
 * What one finding adds to the instruction: a line, a prop whose written state at the frame's moment follows it, and
 * (`end`) the shot's end position before it, once per instruction.
 */
type Step = { line?: string; prop?: Prop; end?: true; dark?: true };
/** One kind of finding: undefined when the finding is not of this kind. The first rule that matches writes the finding. */
type Rule = (text: string, kind: Finding['kind'], context: Context) => Step | undefined;

// a place phrase after a thing: "lamp on the desk"
const PLACE = /\s(?:on|in|at|inside|within|by|near|beside|under|over|behind|with|from|of|atop|above|below|against|next\s+to)\s/i;
/**
 * "A lit tallow candle": the edit model follows a concrete target state ("unlit: no flame"), not a note that a state
 * comes too early. A part of a prop is named through it ("the tallow candle inside the Festival Paper Lantern"): a paid
 * edit told only "make the tallow candle unlit" put the flame out and left the lantern paper glowing.
 */
function earlyLine(early: string, context: Context): Step {
  const thing = LIT.test(early) && bare(early.replace(LIT, ' ').replace(/^\s*(?:a|an|the)\s+/i, '').replace(/\s+/g, ' '));
  if (!thing) return { line: `Undo ${article(early)}: a later shot makes that happen.`, prop: context.propIn(early) };
  // the part is the words before a place phrase: "lamp on the desk" is a lamp
  const part = thing.split(PLACE)[0].trim();
  const holder = context.holderOf(part);
  if (!holder) return { line: `Make the ${thing} unlit: no flame, no glow, dark wick.`, prop: context.propIn(early) };
  return { line: `Make the ${part} inside the ${holder.name} unlit: no flame, no glow, dark wick.`, prop: holder, dark: true };
}

// what a lit holder shows its light through
const SHELL = /\b(paper|glass|silk|fabric|cloth|shade|window|screen)\b/i;

/** A prop that holds a dark light source is dark as a whole: nothing lights it from inside. */
function darkLine(prop: Prop): string {
  const shell = SHELL.exec(`${prop.name} ${prop.neutralAppearance ?? ''}`)?.[1]?.toLowerCase();
  return `The ${prop.name} is not lit from inside: ${shell ? `the ${shell} is dark, with no light showing through it` : 'it is dark, with no light coming from it'}.`;
}
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// with a detail after "looks different", the line keeps it in brackets
const detail = (text: string | undefined) => (text ? ` (${text})` : '');

// the finding text is read in ./finding-text.ts, next to the check's writers of it
const RULES: readonly Rule[] = [
  (text, _kind, context) => {
    const early = readEarly(text);
    return early ? earlyLine(early, context) : undefined;
  },
  (text) => {
    const unexpected = readUnexpected(text);
    return unexpected ? { line: `Remove ${article(unexpected)}: the shot does not have it.` } : undefined;
  },
  (text, kind, { propIn }) => {
    const prop = kind === 'prop' ? propIn(text) : undefined;
    if (!prop) return undefined;
    const looks = readLooksDifferent(text, prop.name);
    return { line: looks === undefined ? undefined : `Draw the ${prop.name} as its reference shows it${detail(looks)}.`, prop };
  },
  (text, kind, { cast }) => {
    const person = kind === 'cast' ? cast.find((character) => text.startsWith(character.name)) : undefined;
    if (!person) return undefined;
    const looks = readLooksDifferent(text);
    return { line: looks === undefined ? `Show ${person.name}.` : `Draw ${person.name} as the reference shows them${detail(looks)}.` };
  },
  // an end frame's action findings: the edit names the end position to reach
  (text, kind) => {
    const end = kind === 'action' ? readEndPosition(text) : undefined;
    return end && { end: true, line: end.detail ? `Fix the end position: ${end.detail}.` : undefined };
  },
  // a plain action finding is its own line
  (text, kind) => {
    if (kind !== 'action') return undefined;
    const staging = readStaging(text);
    return { line: staging ? `Fix the staging: ${staging}.` : `${text}.` };
  },
];

/** What one finding adds: the first rule that reads it, else the finding as its own line. */
const stepOf = ({ text, kind }: Finding, context: Context): Step => {
  const said = bare(text);
  return RULES.reduce<Step | undefined>((found, rule) => found ?? rule(said, kind, context), undefined) ?? { line: `${said}.` };
};

const CLOSING = 'Change nothing else.';

/**
 * The instruction within the request's limit (UTF-16 units, as the schema counts them), always with its closing line:
 * the whole sentences that fit, or, when the first does not, its whole words. It never ends mid-word or mid-character.
 */
function fitted(lines: readonly string[]): string {
  const all = [...lines, CLOSING].join(' ');
  if (all.length <= KEYFRAME_FIX_INSTRUCTION_MAX) return all;
  const room = KEYFRAME_FIX_INSTRUCTION_MAX - CLOSING.length - 1;
  const sentences = lines.join(' ').match(/\S.*?[.!?](?=\s|$)|\S.*$/gsu) ?? [];
  let head = '';
  for (const sentence of sentences) {
    const next = head ? `${head} ${sentence}` : sentence;
    if (next.length > room) break;
    head = next;
  }
  if (!head) head = wholeWords(sentences[0] ?? '', room);
  return head ? `${head} ${CLOSING}` : CLOSING;
}

/** The whole words of `text` that fit in `room` UTF-16 units, read by code point so no character is split. */
function wholeWords(text: string, room: number): string {
  let head = '';
  for (const char of text) {
    if (head.length + char.length > room) break;
    head += char;
  }
  // a word the limit cut through goes
  return (/\S/.test(text.charAt(head.length)) ? head.replace(/\S*$/u, '') : head).trimEnd();
}

/**
 * The shot's prop a part belongs to: one whose written state at the frame's moment names the part's noun ("candle"),
 * else one whose neutral look names it. A bible prop the shot does not have is never a holder, nor is a part that is a
 * prop itself ("a lit lantern").
 */
function holders(shot: Shot, props: readonly Prop[], states: ReadonlyMap<string, string | undefined>): Context['holderOf'] {
  const inShot = new Set([...(shot.propSlugs ?? []), ...(shot.propStates ?? []).map(({ slug }) => slug)]);
  const candidates = props.filter((prop) => inShot.has(prop.slug));
  return (part) => {
    const noun = part.toLowerCase().split(/\s+/).at(-1) ?? '';
    const names = new RegExp(`\\b${escape(noun)}s?\\b`, 'i');
    if (noun.length <= 2 || props.some((prop) => names.test(prop.name))) return undefined;
    return candidates.find((prop) => names.test(states.get(prop.slug) ?? '')) ?? candidates.find((prop) => names.test(prop.neutralAppearance ?? ''));
  };
}

/**
 * The instruction "Fix with edit" starts from: one line per finding of the frame's check (`judgeDriftCheck` in
 * src/server/pipeline/drift-check.ts writes their text), and for each prop a finding names, the shot's written state of
 * that prop at the frame's moment. An end frame (`closing`) is edited toward the closing state: the shot's end position
 * and each prop's end state. The user edits it before it runs; the server sends it as written.
 */
export function keyframeFixInstruction(findings: readonly Finding[], shot: Shot, cast: readonly Subject[], props: readonly Prop[], moment: FixMoment = 'opening'): string {
  const closing = moment === 'closing';
  const source = closing ? 'end_keyframe' : 'keyframe';
  const states = new Map((shot.propStates ?? []).map(({ slug }) => [slug, propStateAt(shot, slug, moment)?.state]));
  // a prop a finding names: by its full name first ("Paper Lantern: the shot says ..."), else by a word of it ("a lit paper lantern")
  const propIn = (text: string) => props.find((prop) => text.startsWith(prop.name))
    ?? props.find((prop) => nameWords(prop.name).some((word) => new RegExp(`\\b${word}\\b`, 'i').test(text)));
  const holderOf = holders(shot, props, states);
  const lines: string[] = [];
  const said = new Set<string>();
  // a line said once per instruction: the end position, and each prop's dark line and written state
  const once = (key: string, line: string) => {
    if (said.has(key)) return;
    said.add(key);
    lines.push(line);
  };
  for (const finding of findings.filter((found) => found.source === source)) {
    const step = stepOf(finding, { cast, propIn, holderOf });
    if (step.end && closing && shot.endState) once('end', `Show the end position: ${bare(shot.endState)}.`);
    if (step.line) lines.push(step.line);
    if (!step.prop) continue;
    const state = states.get(step.prop.slug);
    // a prop that holds a dark light, or that the shot writes dark: the edit says so of the whole prop, so no glow is left behind
    if (step.dark || writesDark(state)) once(`dark:${step.prop.slug}`, darkLine(step.prop));
    once(`state:${step.prop.slug}`, propLine(step.prop, state, moment));
  }
  return fitted(lines);
}
