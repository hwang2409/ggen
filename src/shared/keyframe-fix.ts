import { propFraming } from './prop-frame';
import { KEYFRAME_FIX_INSTRUCTION_MAX } from './schema/generation';
import type { DriftCheck } from './schema/index';

type Finding = NonNullable<DriftCheck['findings']>[number];
type Shot = { castSlugs: readonly string[]; endState?: string; propStates?: readonly { slug: string; state: string; endState?: string }[] };
/** The frame a fix edits: the start keyframe (the shot's opening) or the end frame (its closing moment). */
export type FixMoment = 'opening' | 'closing';
type Subject = { slug: string; name: string };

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

type Context = { cast: readonly Subject[]; propIn: (text: string) => Subject | undefined };
/**
 * What one finding adds to the instruction: a line, a prop whose written state at the frame's moment follows it, and
 * (`end`) the shot's end position before it, once per instruction.
 */
type Step = { line?: string; prop?: Subject; end?: true };
/** One kind of finding: undefined when the finding is not of this kind. The first rule that matches writes the finding. */
type Rule = (text: string, kind: Finding['kind'], context: Context) => Step | undefined;

/** "A lit tallow candle": the edit model follows a concrete target state ("unlit: no flame"), not a note that a state comes too early. */
function earlyLine(early: string): string {
  const thing = LIT.test(early) && bare(early.replace(LIT, ' ').replace(/^\s*(?:a|an|the)\s+/i, '').replace(/\s+/g, ' '));
  return thing ? `Make the ${thing} unlit: no flame, no glow, dark wick.` : `Undo ${article(early)}: a later shot makes that happen.`;
}
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// with a detail after "looks different", the line keeps it in brackets
const detail = (text: string | undefined) => (text ? ` (${text})` : '');

const RULES: readonly Rule[] = [
  (text, _kind, { propIn }) => {
    const early = /^(.+?) is already in the (?:keyframe|end frame)\b/.exec(text)?.[1];
    return early ? { line: earlyLine(early), prop: propIn(early) } : undefined;
  },
  (text) => {
    const unexpected = /^(.+?) is in the (?:keyframe|end frame)\b/.exec(text)?.[1];
    return unexpected ? { line: `Remove ${article(unexpected)}: the shot does not have it.` } : undefined;
  },
  (text, kind, { propIn }) => {
    const prop = kind === 'prop' ? propIn(text) : undefined;
    if (!prop) return undefined;
    const looks = new RegExp(`^${escape(prop.name)} looks different:? ?(.*)$`).exec(text);
    return { line: looks ? `Draw the ${prop.name} as its reference shows it${detail(looks[1])}.` : undefined, prop };
  },
  (text, kind, { cast }) => {
    const person = kind === 'cast' ? cast.find((character) => text.startsWith(character.name)) : undefined;
    if (!person) return undefined;
    const looks = /looks different:? ?(.*)$/.exec(text);
    return { line: looks ? `Draw ${person.name} as the reference shows them${detail(looks[1])}.` : `Show ${person.name}.` };
  },
  // an end frame's action findings (`ACTION_TEXT.end_keyframe`, `SAME_AS_START`): the edit names the end position to reach
  (text, kind) => {
    if (kind !== 'action' || !/^(?:Not at the end position|Wrong end position|The end frame|The end position)\b/.test(text)) return undefined;
    const detail = /^(?:Not at the end position|Wrong end position): (.+)$/.exec(text)?.[1];
    return { end: true, line: detail ? `Fix the end position: ${detail}.` : undefined };
  },
  (text, kind) => {
    if (kind !== 'action') return undefined;
    const staging = /^(?:Wrong staging|Not set up) in the keyframe: (.+)$/.exec(text)?.[1];
    return { line: staging ? `Fix the staging: ${staging}.` : `${text}.` };
  },
];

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
 * The instruction "Fix with edit" starts from: one line per finding of the frame's check (`judgeDriftCheck` in
 * src/server/pipeline/drift-check.ts writes their text), and for each prop a finding names, the shot's written state of
 * that prop at the frame's moment. An end frame (`closing`) is edited toward the closing state: the shot's end position
 * and each prop's end state. The user edits it before it runs; the server sends it as written.
 */
export function keyframeFixInstruction(findings: readonly Finding[], shot: Shot, cast: readonly Subject[], props: readonly Subject[], moment: FixMoment = 'opening'): string {
  const closing = moment === 'closing';
  const states = new Map((shot.propStates ?? []).map(({ slug, state, endState }) => [slug, closing ? endState ?? state : state]));
  // a prop a finding names: by its full name first ("Paper Lantern: the shot says ..."), else by a word of it ("a lit paper lantern")
  const propIn = (text: string) => props.find((prop) => text.startsWith(prop.name))
    ?? props.find((prop) => nameWords(prop.name).some((word) => new RegExp(`\\b${word}\\b`, 'i').test(text)));
  const lines: string[] = [];
  const stated = new Set<string>();
  let endStated = false;
  for (const finding of findings) {
    if (finding.source !== (closing ? 'end_keyframe' : 'keyframe')) continue;
    const text = bare(finding.text);
    const step = RULES.reduce<Step | undefined>((found, rule) => found ?? rule(text, finding.kind, { cast, propIn }), undefined) ?? { line: `${text}.` };
    if (step.end && closing && shot.endState && !endStated) {
      endStated = true;
      lines.push(`Show the end position: ${bare(shot.endState)}.`);
    }
    if (step.line) lines.push(step.line);
    if (step.prop && !stated.has(step.prop.slug)) {
      stated.add(step.prop.slug);
      lines.push(propLine(step.prop, states.get(step.prop.slug), moment));
    }
  }
  return fitted(lines);
}
