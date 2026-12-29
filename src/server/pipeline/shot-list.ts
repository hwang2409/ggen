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
