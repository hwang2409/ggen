import type { BibleCharacter, BibleInput, BibleProp, ShotListShot } from '../../../shared/schema/index.js';
import { propFramingAt, type ShotMoment } from '../../../shared/prop-frame.js';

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
const nameWords = (prop: Pick<BibleProp, 'slug' | 'name'>) => [...prop.name.toLowerCase().split(/[^\p{L}\p{N}]+/u), ...prop.slug.toLowerCase().split(/[^\p{L}\p{N}]+/u)]
  .filter((word) => word.length > 2 && !/^(?:the|and|with|for|old)$/.test(word));

function holdsProp(clause: string, props: readonly Pick<BibleProp, 'slug' | 'name'>[]): boolean {
  if (!HOLDING.test(clause)) return false;
  const clauseWords = new Set(clause.toLowerCase().split(/[^\p{L}\p{N}]+/u).flatMap((word) => [word, word.replace(/s$/, ''), word.replace(/es$/, '')]));
  return props.some((prop) => nameWords(prop).some((word) => clauseWords.has(word)));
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

// "unlit", "not yet burning": image models read a negated light as the light itself and draw the flame
const UNLIT = /\b(?:unlit|unlighted|not (?:yet )?(?:lit|lighted|burning|switched on|turned on)|extinguished|switched off|turned off|blown out|snuffed out)\b/i;
const unlitLine = ' (unlit: nothing on it burns; it is dark except for the light of the scene)';

/**
 * The written state of each tagged prop at a moment of the shot. A prop its state keeps wholly out of frame at that
 * moment is left out: naming it draws it. A still spells out an unlit state in plain words.
 */
export function propStateBlock(shot: ShotListShot, moment: ShotMoment, props: BibleInput['props'] = []): string {
  const names = new Map(props.map(({ slug, name }) => [slug, name]));
  const states = (shot.propStates ?? []).filter(({ slug }) => propFramingAt(shot, { slug, name: names.get(slug) ?? slug }, moment).kind !== 'out').map(({ slug, state, endState }) => {
    const opening = stripTrailingPeriod(state);
    const visibleState = moment === 'clip' && endState ? `start with ${opening}, then change on screen to ${stripTrailingPeriod(endState)}`
      : moment === 'closing' && endState ? stripTrailingPeriod(endState) : opening;
    const unlit = moment !== 'clip' && UNLIT.test(visibleState) ? unlitLine : '';
    return `${shortAnchor(names.get(slug) ?? slug, 40)}: ${visibleState}${unlit}`;
  });
  if (!states.length) return '';
  return `Prop states for this shot (for each prop, this state overrides the reference image): ${states.join('; ')}.`;
}

/** What a still says of a prop only partly in frame at its moment: the part that shows, and that the frame edge cuts off the rest. */
export function partInFrameLine(shot: ShotListShot, prop: Pick<BibleProp, 'slug' | 'name'>, moment: 'opening' | 'closing'): string {
  const framing = propFramingAt(shot, prop, moment);
  if (framing.kind !== 'part') return '';
  const entry = shot.propStates?.find(({ slug }) => slug === prop.slug);
  const state = stripTrailingPeriod((moment === 'closing' ? entry?.endState : undefined) ?? entry?.state ?? '');
  return framing.part
    ? `Only the ${framing.part} of the ${prop.name} is in frame; the rest of it is cut off by the frame edge.`
    : `Only part of the ${prop.name} is in frame (${state}); the rest of it is cut off by the frame edge.`;
}
