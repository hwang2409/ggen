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

/** A keyframe takes at most this many references; the keyframe gate in orchestrator.ts enforces it. */
export const REFERENCES_MAX = 10;
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// articles and forms of address: "The Stranger", "Dr. Lin", "Grandma Rose" never match by their first word
const TITLE_WORD = /^(?:the|a|an|dr|doctor|mr|mrs|ms|miss|mx|sir|lady|lord|madam|professor|prof|detective|det|officer|captain|capt|sergeant|sgt|nurse|father|mother|sister|brother|aunt|auntie|uncle|grandma|grandpa|granny|gran|nana|mom|mum|dad|ma|pa)\.?$/i;
const firstWord = (name: string) => name.trim().split(/\s+/)[0];

/**
 * A character named in a shot's action or line is in that shot's cast, so the keyframe uses their reference.
 * A name matches whole, or by its first word ("Celeste" for "Celeste Vance") when that word is not a title
 * and no other bible character shares it; writers often name a character the cast list left out.
 */
export function withNamedCast(shotList: ShotListInput, bible: Pick<BibleInput, 'characters'>): ShotListInput {
  const firstWords = bible.characters.map(({ name }) => firstWord(name).toLowerCase());
  const shared = (word: string) => firstWords.filter((other) => other === word.toLowerCase()).length > 1;
  const names = (name: string) => [...new Set([name.trim(), firstWord(name)])].filter((word) => word === name.trim() || !(TITLE_WORD.test(word) || shared(word)));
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
