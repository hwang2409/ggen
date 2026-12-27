import { fal } from '@fal-ai/client';

let configured = false;

/** Maps FAL_AI_KEY -> FAL_KEY once and configures the fal client. Never logs the key. */
export function getFalClient(env: NodeJS.ProcessEnv = process.env): typeof fal {
  if (!configured) {
    if (!env.FAL_KEY && env.FAL_AI_KEY) env.FAL_KEY = env.FAL_AI_KEY;
    if (!env.FAL_KEY) throw new FalKeyMissingError();
    fal.config({ credentials: env.FAL_KEY });
    configured = true;
  }
  return fal;
}

export class FalKeyMissingError extends Error {
  constructor() {
    super('fal is unavailable: FAL_AI_KEY is not set in .env');
    this.name = 'FalKeyMissingError';
  }
}

/** test-only */
export function resetFalClientForTests(): void {
  configured = false;
}
