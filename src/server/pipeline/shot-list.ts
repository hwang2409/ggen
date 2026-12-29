import { referenceSlugs, type BibleInput, type ShotListInput } from '../../shared/schema/index.js';
import {
  minimumShotCount, SHOT_COUNT_NORMAL_CAP, SHOT_SECONDS_MIN, TARGET_SECONDS_MIN, TARGET_SECONDS_MAX,
} from '../../shared/shot-limits.js';

export class ShotListTargetError extends Error {
  readonly status = 422;

  constructor(targetSeconds: number) {
    super(`shot list targetSeconds ${targetSeconds} must be an integer from ${TARGET_SECONDS_MIN} through ${TARGET_SECONDS_MAX}`);
    this.name = 'ShotListTargetError';
  }
}

export function requiredShotCount(targetSeconds: number): { min: number; max: number; text: string } {
  if (!Number.isInteger(targetSeconds) || targetSeconds < TARGET_SECONDS_MIN || targetSeconds > TARGET_SECONDS_MAX) {
    throw new ShotListTargetError(targetSeconds);
  }
  const min = minimumShotCount(targetSeconds);
  const max = Math.max(Math.min(SHOT_COUNT_NORMAL_CAP, Math.floor(targetSeconds / SHOT_SECONDS_MIN)), min);
  return { min, max, text: min === max ? String(min) : `${min}-${max}` };
}

/** A keyframe takes at most this many references (see the keyframe gate in orchestrator.ts). */
const REFERENCES_MAX = 10;
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A character named in a shot's action or line is in that shot's cast, so the keyframe uses their reference.
 * A name matches whole, or by its first word ("Celeste" for "Celeste Vance"); writers often name a character the cast list left out.
 */
// "The Stranger" is not matched by "The"
const names = (name: string) => [...new Set([name, name.split(/\s+/)[0]])].filter((word) => !/^(?:the|a|an)$/i.test(word));

export function withNamedCast(shotList: ShotListInput, bible: Pick<BibleInput, 'characters'>): ShotListInput {
  const patterns = bible.characters.map(({ slug, name }) => ({
    slug, pattern: new RegExp(`(?<![\\p{L}\\p{N}])(?:${names(name).map(escapeRegExp).join('|')})(?![\\p{L}\\p{N}])`, 'u'),
  }));
  return {
    shots: shotList.shots.map((shot) => {
      const text = [shot.action, shot.dialogue, shot.subtitle].filter(Boolean).join('\n');
      const castSlugs = [...shot.castSlugs];
      for (const { slug, pattern } of patterns) {
        if (!castSlugs.includes(slug) && referenceSlugs({ ...shot, castSlugs }).length < REFERENCES_MAX && pattern.test(text)) castSlugs.push(slug);
      }
      return { ...shot, castSlugs };
    }),
  };
}
