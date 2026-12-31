import type { BibleCharacter, BibleInput, BibleProp, ShotListShot } from '../../../shared/schema/index.js';
import { propFramingAt, propOnScreen, type ShotMoment } from '../../../shared/prop-frame.js';

export const distinctCastRule = 'Keep each named person distinct: do not swap hair, wardrobe or features between people.';

export function shortAnchor(text: string, limit: number): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  const points = Array.from(compact);
  if (points.length <= limit) return compact;
  const excerpt = points.slice(0, limit - 1).join('');
  return `${excerpt.replace(/\s+\S*$/, '')}…`;
}

const numberWord = '(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|half)';
const amount = `(?:\\d+(?:[.,]\\d+)?|${numberWord}(?:[- ]${numberWord})*)`;
const longUnit = '(?:(?:milli|centi|kilo)?met(?:er|re)s?|inch(?:es)?|feet|foot|yards?|grams?|kilograms?|pounds?|ounces?)';
const shortUnit = '(?:mm|cm|km|m|kg|g|ft|oz|lbs?)';
const measure = `(?:${amount}(?:\\s*(?:x|×|by)\\s*${amount})*[\\s-]?${longUnit}|\\d+(?:[.,]\\d+)?(?:\\s*(?:x|×)\\s*\\d+(?:[.,]\\d+)?)*\\s?${shortUnit})`;
// a size label goes with its number (“height 160 cm”); a number in a marking stays (“plate marked 25cm”)
const sizeLabel = '(?:(?:a |an |the )?(?:height|length|width|depth|diameter|thickness|size|span|wingspan)(?: of|:)?\\s+)';
const marking = '(?<!\\b(?:marked|labell?ed|reads?|reading|stamped|engraved|inscribed|printed|numbered|says|saying)\\s+(?:with\\s+)?["“\']?)';
const MEASUREMENT = new RegExp(`(?:,?\\s*\\b${sizeLabel}?(?:(?:measuring|about|roughly|approximately|around|nearly)\\s+)?)?${marking}\\b${measure}\\b(?:\\s+(?:tall|long|wide|high|deep|across|thick|in (?:diameter|length|width|height)))?(?:\\s+of\\b)?`, 'gi');

/** Bible text without sizes such as "measuring sixty centimeters tall" or "25 mm": image models draw them as labels or take them literally. */
export function withoutMeasurements(text: string): string {
  return text.replace(MEASUREMENT, '').replace(/\s+([,.;])/g, '$1').replace(/,(?=[,.;])/g, '').replace(/\s{2,}/g, ' ').trim();
}

// "always holds", "grips", "carries": an identity clause that puts an object in the character's hands
const HOLDING = /\b(?:hold|holds|holding|held|grip|grips|gripping|gripped|grasp|grasps|grasping|clutch|clutches|clutching|clasp|clasps|clasping|carry|carries|carrying|carried|wield|wields|wielding|cradle|cradles|cradling|in (?:his|her|their|one|both) (?:(?:right|left) )?hands?)\b/i;
// the head noun of a prop: the last word of its name ("Carved Pipe": pipe) or of its slug. "Red Diamond Kite" must not match "a red umbrella"
const headNouns = (prop: Pick<BibleProp, 'slug' | 'name'>) => [prop.name, prop.slug].map((text) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).pop() ?? '');

function holdsProp(clause: string, props: readonly Pick<BibleProp, 'slug' | 'name'>[]): boolean {
  if (!HOLDING.test(clause)) return false;
  // a plural "s" only: "glasses" is not a "glass"
  const clauseWords = new Set(clause.toLowerCase().split(/[^\p{L}\p{N}]+/u).flatMap((word) => [word, word.replace(/s$/, '')]));
  return props.some((prop) => headNouns(prop).some((noun) => noun.length > 2 && clauseWords.has(noun)));
}

/**
 * A bible character as a reference or anchor prompt sends it: no sizes (a reference draws "five inches" as a label).
 * With `heldProps`, identity-rule clauses that hold one of those props are left out too: a canonical reference that draws
 * the pipe puts the pipe in every shot. Worn items stay; a keyframe that tags the prop keeps the full rule.
 */
export function referenceSubject(character: BibleCharacter, heldProps: readonly Pick<BibleProp, 'slug' | 'name'>[] = []): BibleCharacter {
  const identityRules = character.identityRules
    .map((rule) => heldProps.length ? rule.split(/(?<=[;,])\s*/).filter((clause) => !holdsProp(clause, heldProps)).join(' ').replace(/[;,]\s*$/, '') : rule)
    .map(withoutMeasurements)
    .filter(Boolean);
  return { ...character, description: withoutMeasurements(character.description), wardrobe: withoutMeasurements(character.wardrobe), identityRules };
}

export function characterAnchors(subject: BibleCharacter, limit: number): string {
  const character = referenceSubject(subject);
  const identity = character.identityRules.join('; ');
  const wardrobe = character.wardrobe;
  if (Array.from(`${identity}; ${wardrobe}`).length <= limit) return `${identity}; ${wardrobe}`;
  // Give both identity and wardrobe space; long identity lists must not push the wardrobe out.
  const identityBudget = Math.floor((limit - 2) * 0.6);
  const compactIdentity = shortAnchor(identity, identityBudget);
  return `${compactIdentity}; ${shortAnchor(wardrobe, limit - Array.from(compactIdentity).length - 2)}`;
}

export const stripTrailingPeriod = (text: string): string => text.replace(/[.…]+$/, '');

export function shotComposition(shot: ShotListShot): string {
  const people = shot.extras?.length
    ? `No unnamed people except the listed extras. Allowed extras: ${shot.extras.map(stripTrailingPeriod).join('; ')}.`
    : `No unnamed people; only the listed cast may appear.${shot.castSlugs.length ? '' : ' The frame stays empty of people.'}`;
  return `Keep one continuous single-frame composition: no split panels, collage, comic panels, or inset faces. ${people}`;
}

export function propDesign(prop: BibleProp | undefined, shot: ShotListShot): string | undefined {
  // Legacy descriptions can include active effects that conflict with a shot override.
  if (!prop) return undefined;
  const design = prop.neutralAppearance ?? (shot.propStates?.some(({ slug }) => slug === prop.slug) ? undefined : prop.description);
  return design === undefined ? undefined : withoutMeasurements(design);
}

/**
 * The written state of each tagged prop at a moment of the shot. A prop whose state does not put it on screen at that
 * moment (kept out, or only another thing such as its spool in frame) is left out: naming it draws it.
 */
export function propStateBlock(shot: ShotListShot, moment: ShotMoment, props: BibleInput['props'] = []): string {
  const names = new Map(props.map(({ slug, name }) => [slug, name]));
  const states = (shot.propStates ?? []).filter(({ slug }) => propOnScreen(shot, { slug, name: names.get(slug) ?? slug }, moment)).map(({ slug, state, endState }) => {
    const opening = stripTrailingPeriod(state);
    const visibleState = moment === 'clip' && endState ? `start with ${opening}, then change on screen to ${stripTrailingPeriod(endState)}`
      : moment === 'closing' && endState ? stripTrailingPeriod(endState) : opening;
    return `${shortAnchor(names.get(slug) ?? slug, 40)}: ${visibleState}`;
  });
  if (!states.length) return '';
  return `Prop states for this shot (for each prop, this state overrides the reference image): ${states.join('; ')}.`;
}

/**
 * What a still says of a prop not wholly in frame at its moment, beside its reference image: a prop partly in frame is
 * cut off by the frame edge; a prop whose state shows only another thing (its spool) is drawn only as far as the state says.
 */
export function framingLine(shot: ShotListShot, prop: Pick<BibleProp, 'slug' | 'name'>, moment: 'opening' | 'closing'): string {
  const { kind } = propFramingAt(shot, prop, moment);
  const entry = shot.propStates?.find(({ slug }) => slug === prop.slug);
  const state = stripTrailingPeriod((moment === 'closing' ? entry?.endState : undefined) ?? entry?.state ?? '');
  if (kind === 'part') return `Only part of the ${prop.name} is in frame (${state}); the rest of it is cut off by the frame edge.`;
  if (kind === 'other') return `Its shot state keeps the whole ${prop.name} out of frame: draw only the parts that state names, or none (${state}).`;
  return '';
}
