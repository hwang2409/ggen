import { propFraming } from './prop-frame';
import { KEYFRAME_FIX_INSTRUCTION_MAX } from './schema/generation';
import type { DriftCheck } from './schema/index';

type Finding = NonNullable<DriftCheck['findings']>[number];
type Shot = { castSlugs: readonly string[]; propStates?: readonly { slug: string; state: string }[] };
type Subject = { slug: string; name: string };

// "A second matchstick" inside a sentence; a name keeps its capital
const article = (text: string) => text.replace(/^(?:A|An|The)\b/, (word) => word.toLowerCase());
const bare = (text: string) => text.trim().replace(/[.\s]+$/, '');
// a lit state a later shot makes ("a lit tallow candle", "a burning paper lantern")
const LIT = /\b(?:lit|burning|glowing|alight|aflame|ablaze|flaming)\b/i;
const nameWords = (name: string) => name.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 2);

/** How the shot writes a prop at its opening: as a framing (part of it, none of it) when the state says so, else its state. */
function propLine(prop: Subject, state: string | undefined): string {
  if (!state) return `Show the ${prop.name} as in its reference.`;
  const { kind } = propFraming(state, prop.name);
  if (kind === 'out') return `Take the ${prop.name} out of the frame (${bare(state)}).`;
  if (kind === 'part') return `Only part of the ${prop.name} may be in frame (${bare(state)}); the frame edge cuts off the rest.`;
  return `Show the ${prop.name} as the shot writes it: ${bare(state)}.`;
}

/**
 * The instruction "Fix with edit" starts from: one line per keyframe finding of the check (`judgeDriftCheck` in
 * src/server/pipeline/drift-check.ts writes their text), and for each prop a finding names, the shot's written opening
 * state of that prop. The user edits it before it runs; the server sends it as written.
 */
export function keyframeFixInstruction(findings: readonly Finding[], shot: Shot, cast: readonly Subject[], props: readonly Subject[]): string {
  const states = new Map((shot.propStates ?? []).map(({ slug, state }) => [slug, state]));
  const lines: string[] = [];
  const stated = new Set<string>();
  const stateOf = (prop: Subject) => {
    if (stated.has(prop.slug)) return;
    stated.add(prop.slug);
    lines.push(propLine(prop, states.get(prop.slug)));
  };
  // a prop a finding names: by its full name first ("Paper Lantern: the shot says ..."), else by a word of it ("a lit paper lantern")
  const propIn = (text: string) => props.find((prop) => text.startsWith(prop.name))
    ?? props.find((prop) => nameWords(prop.name).some((word) => new RegExp(`\\b${word}\\b`, 'i').test(text)));
  for (const finding of findings) {
    if (finding.source !== 'keyframe') continue;
    const text = bare(finding.text);
    const early = /^(.+?) is already in the keyframe\b/.exec(text)?.[1];
    const unexpected = /^(.+?) is in the keyframe\b/.exec(text)?.[1];
    const person = cast.find((character) => text.startsWith(character.name));
    if (early) {
      // the edit model follows a concrete target state ("unlit: no flame"), not a note that a state comes too early
      const lit = LIT.exec(early);
      const thing = lit && bare(early.replace(LIT, ' ').replace(/^\s*(?:a|an|the)\s+/i, '').replace(/\s+/g, ' '));
      lines.push(thing ? `Make the ${thing} unlit: no flame, no glow, dark wick.` : `Undo ${article(early)}: a later shot makes that happen.`);
      const prop = propIn(early);
      if (prop) stateOf(prop);
    } else if (unexpected) {
      lines.push(`Remove ${article(unexpected)}: the shot does not have it.`);
    } else if (finding.kind === 'prop' && propIn(text)) {
      const prop = propIn(text)!;
      const looks = new RegExp(`^${prop.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} looks different:? ?(.*)$`).exec(text);
      if (looks) lines.push(`Draw the ${prop.name} as its reference shows it${looks[1] ? ` (${looks[1]})` : ''}.`);
      stateOf(prop);
    } else if (finding.kind === 'cast' && person) {
      const looks = /looks different:? ?(.*)$/.exec(text);
      lines.push(looks ? `Draw ${person.name} as the reference shows them${looks[1] ? ` (${looks[1]})` : ''}.` : `Show ${person.name}.`);
    } else if (finding.kind === 'action') {
      const detail = /^(?:Wrong staging|Not set up) in the keyframe: (.+)$/.exec(text)?.[1];
      lines.push(detail ? `Fix the staging: ${detail}.` : `${text}.`);
    } else {
      lines.push(`${text}.`);
    }
  }
  return [...lines, 'Change nothing else.'].join(' ').slice(0, KEYFRAME_FIX_INSTRUCTION_MAX);
}
