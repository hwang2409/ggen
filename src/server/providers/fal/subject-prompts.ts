import type { BibleCharacter, BibleInput, BibleProp, ShotListShot } from '../../../shared/schema/index.js';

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
const MEASUREMENT = new RegExp(`(?:,?\\s*\\b(?:measuring|about|roughly|approximately|around|nearly)\\s+)?\\b${measure}\\b(?:\\s+(?:tall|long|wide|high|deep|across|thick|in (?:diameter|length|width|height)))?(?:\\s+of\\b)?`, 'gi');

/** Bible text without sizes such as "measuring sixty centimeters tall" or "25 mm": image models draw them as labels or take them literally. */
export function withoutMeasurements(text: string): string {
  return text.replace(MEASUREMENT, '').replace(/\s+([,.;])/g, '$1').replace(/,(?=[,.;])/g, '').replace(/\s{2,}/g, ' ').trim();
}

export function characterAnchors(character: BibleCharacter, limit: number): string {
  const identity = withoutMeasurements(character.identityRules.join('; '));
  const wardrobe = withoutMeasurements(character.wardrobe);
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

const OUT_OF_FRAME = /\b(?:off[- ]?(?:screen|frame|camera)|out of (?:the )?(?:frame|shot|view|sight)|not (?:yet )?(?:visible|shown|in (?:the )?(?:frame|shot|view)|on screen)|unseen|hidden from view)\b/i;
const ONLY_PART = /\bonly (?:the |its |a |an )?([\w -]{1,40}?) (?:is |are )?(?:in (?:the )?frame|in (?:the )?shot|in view|visible|on screen|shown)\b/i;

/** Whether a prop state says the prop itself is not on screen: "off screen", or "only the spool is in frame" for a kite. */
export function stateKeepsPropOut(state: string, propName: string): boolean {
  if (OUT_OF_FRAME.test(state)) return true;
  const part = ONLY_PART.exec(state)?.[1];
  if (!part) return false;
  const nameWords = new Set(propName.toLowerCase().split(/\W+/).filter((word) => word.length > 2));
  return !part.toLowerCase().split(/\W+/).some((word) => nameWords.has(word));
}

/**
 * Whether a tagged prop is on screen at a moment of the shot. A clip shows the prop if either its opening or its end state does.
 * A prop with no state, or a state that does not say it is out of frame, is on screen.
 */
export function propOnScreen(shot: ShotListShot, prop: Pick<BibleProp, 'slug' | 'name'>, moment: 'opening' | 'clip' | 'closing'): boolean {
  const entry = shot.propStates?.find(({ slug }) => slug === prop.slug);
  if (!entry) return true;
  const states = moment === 'opening' ? [entry.state] : moment === 'closing' ? [entry.endState ?? entry.state] : [entry.state, ...(entry.endState ? [entry.endState] : [])];
  return states.some((state) => !stateKeepsPropOut(state, prop.name));
}

export function propStateBlock(shot: ShotListShot, moment: 'opening' | 'clip' | 'closing', props: BibleInput['props'] = []): string {
  if (!shot.propStates?.length) return '';
  const names = new Map(props.map(({ slug, name }) => [slug, name]));
  const states = shot.propStates.map(({ slug, state, endState }) => {
    const opening = stripTrailingPeriod(state);
    const visibleState = moment === 'clip' && endState ? `start with ${opening}, then change on screen to ${stripTrailingPeriod(endState)}`
      : moment === 'closing' && endState ? stripTrailingPeriod(endState) : opening;
    return `${shortAnchor(names.get(slug) ?? slug, 40)}: ${visibleState}`;
  });
  return `Prop states for this shot (for each prop, this state overrides the reference image): ${states.join('; ')}.`;
}
