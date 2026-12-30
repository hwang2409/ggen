import { CONTENT_CHECK_MESSAGE, CONTENT_REJECTION, CONTENT_REJECTION_TITLE } from '../../../shared/provider-errors.js';
import { fal } from '@fal-ai/client';
import { ProviderTerminalError } from '../types.js';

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

export function assertFalContentAllowed(error: unknown): void {
  const body = error && typeof error === 'object' && 'body' in error ? error.body : error;
  const detail = body && typeof body === 'object' && 'detail' in body ? body.detail : undefined;
  if ((typeof body === 'string' && body.includes(CONTENT_CHECK_MESSAGE))
    || [body, ...(Array.isArray(detail) ? detail : [])].some((item) => item?.type === 'content_policy_violation' || item?.msg === CONTENT_CHECK_MESSAGE)) {
    // A policy rejection does not itself confirm billing, even on submit.
    throw new ProviderTerminalError(`${CONTENT_REJECTION_TITLE}.`, false, CONTENT_REJECTION);
  }
}

function falErrorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'body' in error) {
    const detail = (error as { body?: { detail?: unknown } }).body?.detail;
    if (Array.isArray(detail)) {
      const messages = detail.flatMap((item) => item && typeof item === 'object' && 'msg' in item && typeof item.msg === 'string' ? [item.msg] : []);
      if (messages.length) return messages.join('; ');
    }
  }
  return error instanceof Error ? error.message : String(error);
}

export async function falCall<T>(phase: 'submit' | 'status' | 'result', call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const status = error && typeof error === 'object' && 'status' in error ? (error as { status?: unknown }).status : undefined;
    assertFalContentAllowed(error);
    if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429) {
      throw new ProviderTerminalError(`fal rejected the request: ${falErrorMessage(error)}`, phase === 'submit');
    }
    throw error;
  }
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
