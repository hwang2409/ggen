/**
 * A tagged prop's written state at a moment of the shot (`propStateAt`: the one place that reads opening, closing and
 * clip states), and how much of the prop a shot frame shows, read from that state. One reader for the server
 * (which reference images a frame is drawn from, its prompt, staleness) and the board (the retry and reference rows).
 */
type ShotProps = { castSlugs: readonly string[]; propSlugs?: readonly string[]; propStates?: readonly { slug: string; state: string; endState?: string }[] };
type PropName = { slug: string; name: string };

/**
 * All of the prop, part of it ("partly in frame", "half out of frame": the frame edge cuts it off), only another thing
 * ("only the spool is in frame" for a kite: a separate object, so the prop itself may be absent), or none of it.
 */
export type PropFraming = { kind: 'whole' } | { kind: 'part' } | { kind: 'other' } | { kind: 'out' };
/** A still of the shot (its opening or closing moment), or the clip, which shows a prop if either state does. */
export type ShotMoment = 'opening' | 'clip' | 'closing';

const OUT_OF_FRAME = /\b(?:off[- ]?(?:screen|frame|camera)|out of (?:the )?(?:frame|shot|view|sight)|(?:not (?:yet )?|no longer )(?:visible|shown|in (?:the )?(?:frame|shot|view)|on screen)|unseen|hidden from view)\b/i;
const ONLY_PART = /\bonly (?:the |its |a |an )?([\w' -]{1,40}?) (?:is |are )?(?:in (?:the )?frame|in (?:the )?shot|in view|visible|on screen|shown)\b/i;
// "half out of frame", "partly in frame", "cut off by the frame edge": some of the prop shows ("power cut off" says nothing of the frame)
const PARTLY = /\b(?:(?:partly|partially|half(?:way)?)[- ](?:in|out|inside|outside|visible|hidden|off|on|cropped)\b|(?:cut off|cropped)(?: by| at)? (?:the )?(?:frame|edge|border)\b)/i;
// "only partly in frame": how much of the prop shows, not another thing
const MANNER_WORD = /^(?:partly|partially|half|halfway|just|barely|slightly)$/i;
// "only a faint glow is visible": a light or effect of the prop, so the prop itself is on screen
const EFFECT_WORD = /^(?:glow|glows|glowing|light|lights|beam|beams|shine|shimmer|sparkle|writing|text|words|color|colour|flame|flicker)$/i;
// words a subject can carry besides its noun: "the kite is still", "it stays", "the lantern hangs" (a resting place, not an effect)
const SUBJECT_FILLER = /^(?:the|a|an|its|is|are|was|were|be|stays|remains|still|yet|now|kept|completely|fully|entirely|totally|wholly|hangs?|hanging|sits?|sitting|rests?|resting|lies|lying|stands?|standing|waits?|waiting|dangles?|dangling)$/i;
// words that join the words of a part (“the bowl of the pipe”) and name nothing
const LINK_WORD = /^(?:the|a|an|its|of|and)$/i;
// a word that names its owner (“Kenji's pipe”, “the pipe's bowl”)
const POSSESSIVE = /'s$/;
const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}']+/u).filter(Boolean);

/**
 * The words of the "only ..." words that name a piece of the prop. A piece comes after the prop's name in a possessive
 * (“the pipe's bowl”) or before “of” the name (“the brass bowl of the pipe”); other words before the name only describe it
 * (“the lit lantern”, “Kenji's pipe”), and “and” adds another thing (“the pipe and its smoke”).
 */
function pieceWords(raw: readonly string[], named: number, nameWords: Set<string>): string[] {
  const bareWords = raw.map((word) => word.replace(POSSESSIVE, ''));
  const owner = raw.findIndex((word, index) => POSSESSIVE.test(word) && nameWords.has(bareWords[index]));
  const of = bareWords.lastIndexOf('of', named);
  const piece = owner >= 0 ? bareWords.slice(owner + 1) : of >= 0 ? bareWords.slice(0, of) : [];
  return piece.filter((word) => !nameWords.has(word) && !MANNER_WORD.test(word) && !LINK_WORD.test(word));
}

function clauseFraming(clause: string, nameWords: Set<string>): PropFraming | undefined {
  const part = ONLY_PART.exec(clause)?.[1];
  if (part) {
    // “the pipe's bowl” names the pipe
    const raw = words(part);
    const partWords = raw.map((word) => word.replace(POSSESSIVE, ''));
    if (partWords.some((word) => EFFECT_WORD.test(word))) return { kind: 'whole' };
    const named = partWords.findIndex((word) => nameWords.has(word));
    if (named >= 0) return { kind: pieceWords(raw, named, nameWords).length ? 'part' : 'whole' };
    // "only the spool is in frame": a word is no proof that the thing is a piece of the prop, so the prop is not on screen
    return partWords.every((word) => MANNER_WORD.test(word)) ? { kind: 'part' } : { kind: 'other' };
  }
  if (PARTLY.test(clause)) return { kind: 'part' };
  const match = OUT_OF_FRAME.exec(clause);
  if (!match) return undefined;
  // the subject is what the clause says is out of frame: the words after the last conjunction, before the phrase.
  // only "it" or the prop's own name counts: "its glow not yet visible" leaves the prop on screen.
  // an owner (“Kenji's pipe”) is not the subject
  const subject = words(clause.slice(0, match.index).split(/\b(?:and|but|while|as|so|then|with)\b/i).pop() ?? '')
    .filter((word) => !SUBJECT_FILLER.test(word) && !POSSESSIVE.test(word));
  return subject.every((word) => word === 'it' || nameWords.has(word)) ? { kind: 'out' } : undefined;
}

/** How one prop state frames the prop. Each clause is judged on its own: part wins over out, out over other, and other over a plain state. */
export function propFraming(state: string, propName: string): PropFraming {
  const nameWords = new Set(words(propName).filter((word) => word.length > 2));
  const clauses = state.replace(/\u2019/g, "'").split(/[;:,.]/).map((clause) => clauseFraming(clause, nameWords));
  return (['part', 'out', 'other'] as const).map((kind) => clauses.find((framing) => framing?.kind === kind)).find(Boolean) ?? { kind: 'whole' };
}

/** A prop's written state at a moment: one state for a still, and for a clip its start state and the end state it changes to. */
export type PropStateAt = { state: string; endState?: string };

/**
 * The written state of a tagged prop at a moment of the shot, or undefined when the shot writes none: the opening shows
 * its state, the closing its end state (else the state it keeps), and the clip both.
 */
export function propStateAt(shot: Pick<ShotProps, 'propStates'>, slug: string, moment: ShotMoment): PropStateAt | undefined {
  const entry = shot.propStates?.find((written) => written.slug === slug);
  if (!entry) return undefined;
  if (moment === 'opening') return { state: entry.state };
  if (moment === 'closing') return { state: entry.endState ?? entry.state };
  return { state: entry.state, ...(entry.endState ? { endState: entry.endState } : {}) };
}

/** Each state a moment shows, in order: none when the shot writes no state. */
export const momentStates = (at: PropStateAt | undefined): string[] => !at ? [] : [at.state, ...(at.endState ? [at.endState] : [])];

const RANK = { whole: 3, part: 2, other: 1, out: 0 } as const;

/** How a tagged prop is framed at a moment of the shot. A prop with no state is whole; a clip shows the most of its two states. */
export function propFramingAt(shot: ShotProps, prop: PropName, moment: ShotMoment): PropFraming {
  const at = propStateAt(shot, prop.slug, moment);
  if (!at) return { kind: 'whole' };
  return momentStates(at).map((state) => propFraming(state, prop.name)).reduce((best, framing) => RANK[framing.kind] > RANK[best.kind] ? framing : best);
}

/** Whether the prop itself is at least partly on screen: what a clip roster and a state block name. */
export function propOnScreen(shot: ShotProps, prop: PropName, moment: ShotMoment): boolean {
  const { kind } = propFramingAt(shot, prop, moment);
  return kind === 'whole' || kind === 'part';
}

/**
 * The reference subjects a still of the shot is drawn from, in image order: the cast, then each tagged prop not kept
 * wholly out of frame at that moment. A prop kept out sends no image, as if it were not tagged; a prop whose state shows
 * only another thing keeps its image, and the still draws only what the state names.
 * `props` names the bible props; a prop missing from it is judged by its slug.
 */
export function frameReferenceSlugs(shot: ShotProps, props: readonly PropName[], moment: 'opening' | 'closing'): string[] {
  const names = new Map(props.map(({ slug, name }) => [slug, name]));
  return [...shot.castSlugs, ...(shot.propSlugs ?? []).filter((slug) => propFramingAt(shot, { slug, name: names.get(slug) ?? slug }, moment).kind !== 'out')];
}

/** Every reference subject any still of the shot is drawn from: what a new reference version makes stale. */
export function shotReferenceSlugs(shot: ShotProps, props: readonly PropName[]): string[] {
  const closing = new Set(frameReferenceSlugs(shot, props, 'closing'));
  const opening = new Set(frameReferenceSlugs(shot, props, 'opening'));
  return [...shot.castSlugs, ...(shot.propSlugs ?? [])].filter((slug, index, all) => all.indexOf(slug) === index && (opening.has(slug) || closing.has(slug)));
}
