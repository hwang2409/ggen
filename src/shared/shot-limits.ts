export const TARGET_SECONDS_MIN = 12;
export const TARGET_SECONDS_MAX = 60;
export const SHOT_COUNT_FLOOR = 6;
export const SHOT_COUNT_NORMAL_CAP = 12;
export const SHOT_SECONDS_MIN = 2;
export const SHOT_SECONDS_MAX = 5;
export const HOOK_SECONDS_MAX = 3;
/** The camera move the writer gives a shot when the story asks for none; a shot added by hand starts with it too. */
export const DEFAULT_MOTION_PROMPT = 'subtle push-in, restrained movement, preserve identity and composition';

export const minimumShotCount = (targetSeconds: number) =>
  Math.max(SHOT_COUNT_FLOOR, Math.ceil((targetSeconds - HOOK_SECONDS_MAX) / SHOT_SECONDS_MAX) + 1);

export const SHOT_COUNT_MAX = Math.max(SHOT_COUNT_NORMAL_CAP, minimumShotCount(TARGET_SECONDS_MAX));

export const maxShotListSeconds = (count: number) =>
  count === 0 ? 0 : HOOK_SECONDS_MAX + (count - 1) * SHOT_SECONDS_MAX;
