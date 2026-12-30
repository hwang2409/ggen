import type { BibleCharacter, BibleInput, ShotListShot } from '../../../shared/schema/index.js';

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

export function propStateBlock(shot: ShotListShot, props: BibleInput['props'] = []): string {
  if (!shot.propStates?.length) return '';
  const names = new Map(props.map(({ slug, name }) => [slug, name]));
  const states = shot.propStates.map(({ slug, state }) => `${shortAnchor(names.get(slug) ?? slug, 40)}: ${state}`);
  return `Prop states for this shot (for each prop, this state overrides the reference image): ${states.join('; ')}.`;
}
