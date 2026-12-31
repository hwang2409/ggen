/**
 * How much of a tagged prop a shot frame shows, read from its written prop state. One reader for the server
 * (which reference images a frame is drawn from, its prompt, staleness) and the board (the retry and reference rows).
 */
type ShotProps = { castSlugs: readonly string[]; propSlugs?: readonly string[]; propStates?: readonly { slug: string; state: string; endState?: string }[] };
type PropName = { slug: string; name: string };

/** All of the prop, part of it (the part the state names, if any), or none of it. */
export type PropFraming = { kind: 'whole' } | { kind: 'part'; part?: string } | { kind: 'out' };
/** A still of the shot (its opening or closing moment), or the clip, which shows a prop if either state does. */
export type ShotMoment = 'opening' | 'clip' | 'closing';

const OUT_OF_FRAME = /\b(?:off[- ]?(?:screen|frame|camera)|out of (?:the )?(?:frame|shot|view|sight)|(?:not (?:yet )?|no longer )(?:visible|shown|in (?:the )?(?:frame|shot|view)|on screen)|unseen|hidden from view)\b/i;
const ONLY_PART = /\bonly (?:the |its |a |an )?([\w -]{1,40}?) (?:is |are )?(?:in (?:the )?frame|in (?:the )?shot|in view|visible|on screen|shown)\b/i;
// "half out of frame", "partly in frame", "cut off by the frame edge": some of the prop shows ("power cut off" says nothing of the frame)
const PARTLY = /\b(?:(?:partly|partially|half(?:way)?)[- ](?:in|out|inside|outside|visible|hidden|off|on|cropped)\b|(?:cut off|cropped)(?: by| at)? (?:the )?(?:frame|edge|border)\b)/i;
// "only partly in frame": a manner, not a part
const MANNER_WORD = /^(?:partly|partially|half|halfway|just|barely|slightly)$/i;
// "only a faint glow is visible": a light or effect of the prop, so the prop itself is on screen
const EFFECT_WORD = /^(?:glow|glows|glowing|light|lights|beam|beams|shine|shimmer|sparkle|writing|text|words|color|colour|flame|flicker)$/i;
// words a subject can carry besides its noun: "the kite is still", "it stays", "the lantern hangs" (a resting place, not an effect)
const SUBJECT_FILLER = /^(?:the|a|an|its|is|are|was|were|be|stays|remains|still|yet|now|kept|completely|fully|entirely|totally|wholly|hangs?|hanging|sits?|sitting|rests?|resting|lies|lying|stands?|standing|waits?|waiting|dangles?|dangling)$/i;
const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}']+/u).filter(Boolean);

function clauseFraming(clause: string, nameWords: Set<string>): PropFraming | undefined {
  const part = ONLY_PART.exec(clause)?.[1];
  if (part) {
    const partWords = words(part);
    if (partWords.some((word) => nameWords.has(word) || EFFECT_WORD.test(word))) return { kind: 'whole' };
    return partWords.every((word) => MANNER_WORD.test(word)) ? { kind: 'part' } : { kind: 'part', part: part.trim() };
  }
  if (PARTLY.test(clause)) return { kind: 'part' };
  const match = OUT_OF_FRAME.exec(clause);
  if (!match) return undefined;
  // the subject is what the clause says is out of frame: the words after the last conjunction, before the phrase.
  // only "it" or the prop's own name counts: "its glow not yet visible" leaves the prop on screen.
  const subject = words(clause.slice(0, match.index).split(/\b(?:and|but|while|as|so|then|with)\b/i).pop() ?? '').filter((word) => !SUBJECT_FILLER.test(word));
  return subject.every((word) => word === 'it' || nameWords.has(word)) ? { kind: 'out' } : undefined;
}

/** How one prop state frames the prop. Each clause is judged on its own; a part in frame wins over out, and out over a plain state. */
export function propFraming(state: string, propName: string): PropFraming {
  const nameWords = new Set(words(propName).filter((word) => word.length > 2));
  const clauses = state.split(/[;:,.]/).map((clause) => clauseFraming(clause, nameWords));
  return clauses.find((framing) => framing?.kind === 'part') ?? clauses.find((framing) => framing?.kind === 'out') ?? { kind: 'whole' };
}

/** Whether a prop state keeps the whole prop out of frame: "off screen below the ledge". A part in frame ("only the stem is in frame") does not. */
export function stateKeepsPropOut(state: string, propName: string): boolean {
  return propFraming(state, propName).kind === 'out';
}

const RANK = { whole: 2, part: 1, out: 0 } as const;

/** How a tagged prop is framed at a moment of the shot. A prop with no state is whole; a clip shows the most of its two states. */
export function propFramingAt(shot: ShotProps, prop: PropName, moment: ShotMoment): PropFraming {
  const entry = shot.propStates?.find(({ slug }) => slug === prop.slug);
  if (!entry) return { kind: 'whole' };
  const states = moment === 'opening' ? [entry.state] : moment === 'closing' ? [entry.endState ?? entry.state] : [entry.state, ...(entry.endState ? [entry.endState] : [])];
  return states.map((state) => propFraming(state, prop.name)).reduce((best, framing) => RANK[framing.kind] > RANK[best.kind] ? framing : best);
}

export function propOnScreen(shot: ShotProps, prop: PropName, moment: ShotMoment): boolean {
  return propFramingAt(shot, prop, moment).kind !== 'out';
}

/**
 * The reference subjects a still of the shot is drawn from, in image order: the cast, then each tagged prop that is at
 * least partly on screen at that moment. A prop kept wholly out of frame sends no image, as if it were not tagged.
 * `props` names the bible props; a prop missing from it is judged by its slug.
 */
export function frameReferenceSlugs(shot: ShotProps, props: readonly PropName[], moment: 'opening' | 'closing'): string[] {
  const names = new Map(props.map(({ slug, name }) => [slug, name]));
  return [...shot.castSlugs, ...(shot.propSlugs ?? []).filter((slug) => propOnScreen(shot, { slug, name: names.get(slug) ?? slug }, moment))];
}

/** Every reference subject any still of the shot is drawn from: what a new reference version makes stale. */
export function shotReferenceSlugs(shot: ShotProps, props: readonly PropName[]): string[] {
  const closing = new Set(frameReferenceSlugs(shot, props, 'closing'));
  const opening = new Set(frameReferenceSlugs(shot, props, 'opening'));
  return [...shot.castSlugs, ...(shot.propSlugs ?? [])].filter((slug, index, all) => all.indexOf(slug) === index && (opening.has(slug) || closing.has(slug)));
}
