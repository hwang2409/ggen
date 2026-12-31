import type { BibleCharacter, BibleInput, BibleProp, ShotListShot } from '../../../shared/schema/index.js';

export const distinctCastRule = 'Keep each named person distinct: do not swap hair, wardrobe or features between people.';

export function shortAnchor(text: string, limit: number): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  const points = Array.from(compact);
  if (points.length <= limit) return compact;
  const excerpt = points.slice(0, limit - 1).join('');
  return `${excerpt.replace(/\s+\S*$/, '')}…`;
}

export function characterAnchors(character: BibleCharacter, limit: number): string {
  const identity = character.identityRules.join('; ');
  if (Array.from(`${identity}; ${character.wardrobe}`).length <= limit) return `${identity}; ${character.wardrobe}`;
  // Give both identity and wardrobe space; long identity lists must not push the wardrobe out.
  const identityBudget = Math.floor((limit - 2) * 0.6);
  const compactIdentity = shortAnchor(identity, identityBudget);
  return `${compactIdentity}; ${shortAnchor(character.wardrobe, limit - Array.from(compactIdentity).length - 2)}`;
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
  return prop.neutralAppearance ?? (shot.propStates?.some(({ slug }) => slug === prop.slug) ? undefined : prop.description);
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
