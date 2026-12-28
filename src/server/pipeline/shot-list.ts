export class ShotListTargetError extends Error {
  readonly status = 422;

  constructor(targetSeconds: number) {
    super(`shot list targetSeconds ${targetSeconds} cannot fit 6-12 shots of 2-5 seconds`);
    this.name = 'ShotListTargetError';
  }
}

export function requiredShotCount(targetSeconds: number): { min: number; max: number; text: string } {
  const min = Math.max(6, Math.ceil(targetSeconds / 5));
  const max = Math.min(12, Math.floor(targetSeconds / 2));
  if (min > max) throw new ShotListTargetError(targetSeconds);
  return { min, max, text: min === max ? String(min) : `${min}-${max}` };
}
