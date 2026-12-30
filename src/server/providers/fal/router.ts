import type { GenerationStatus, LlmUsage } from '../types.js';

// Shared by the writer (`openrouter/router`) and the clip check (`openrouter/router/vision`).
export const ROUTER_MODEL = 'google/gemini-3.8-flash';
// fal bills per input/completion token: https://fal.ai/models/openrouter/router/llms.txt
// Live fal usage.cost: 594 input / 2270 completion = $0.017916;
// 594 input / 28 completion = $0.001101. These are fal rates, not the upstream list price.
// The vision route bills the same rates: 4,819 input / 422 completion = $0.0103935.
export const INPUT_USD_PER_MILLION = 1.50;
export const COMPLETION_USD_PER_MILLION = 7.50;
// Both probes billed 594 prompt tokens for 2,634 app-sent UTF-8 bytes. Subtracting
// the byte bound leaves no positive residual: max(594 - 2_634, 0) + 512 = 512.
// This is headroom for fal/OpenRouter framing, not a measured provider guarantee.
export const ROUTER_FRAMING_TOKENS = 512;

/** Most a router call can bill: every sent byte as one token, framing, image tokens, and the full completion cap. */
export function routerMaximumUsdMicros({ systemPrompt, prompt, imageTokens = 0, maxTokens }: { systemPrompt: string; prompt: string; imageTokens?: number; maxTokens: number }): number {
  // Each text token covers at least one UTF-8 byte. All app-sent model text, including
  // JSON examples and format instructions, is in these two fields.
  const sentBytes = Buffer.byteLength(prompt, 'utf8') + Buffer.byteLength(systemPrompt, 'utf8');
  return Math.ceil((sentBytes + ROUTER_FRAMING_TOKENS + imageTokens) * INPUT_USD_PER_MILLION + maxTokens * COMPLETION_USD_PER_MILLION);
}

export type FalUsage = {
  cost?: number | null;
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  reasoning_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
  prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
};
export type FalRouterData = {
  output?: string; partial?: boolean; error?: string | null; usage?: FalUsage;
  finish_reason?: string | null; stop_reason?: string | null;
};
export type FalResult = { requestId?: string; data?: FalRouterData };
export type FalStatus = { status: string; logs?: Array<{ message?: string }> };

export class FalEnvelopeError extends Error {
  constructor(message: string) { super(message); this.name = 'FalEnvelopeError'; }
}

export class FalUsageCostError extends Error {
  constructor() { super('fal returned an absent, null, negative, or non-finite usage.cost'); this.name = 'FalUsageCostError'; }
}

export function stripFence(output: string): string {
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(output.trim());
  return match ? match[1] : output.trim();
}

export function hitOutputLimit(data: FalRouterData, usage: LlmUsage, cap: number): boolean {
  const reasons = [data.finish_reason, data.stop_reason].flatMap((reason) => typeof reason === 'string' ? [reason.toLowerCase()] : []);
  if (reasons.some((reason) => ['length', 'max_tokens', 'max_output_tokens'].includes(reason))) return true;
  const tokens = usage.completionTokens ?? 0;
  if (tokens >= cap) return true;
  // The paid script repair stopped mid-string at 2,196 of 2,200 tokens with no announced reason.
  // Only infer a cutoff within that small margin when JSON parsing also ends inside the document.
  if (reasons.length || tokens < cap - 4 || typeof data.output !== 'string') return false;
  try {
    JSON.parse(stripFence(data.output));
    return false;
  } catch (error) {
    return error instanceof SyntaxError && /unexpected end of json input|unterminated string/i.test(error.message);
  }
}

export function readUsage(raw: FalUsage | undefined): LlmUsage {
  const cost = raw?.cost;
  if (typeof cost !== 'number' || !Number.isSafeInteger(Math.ceil(cost * 1_000_000)) || cost < 0) throw new FalUsageCostError();
  const usage: LlmUsage = { costUsd: cost };
  const counts = {
    promptTokens: raw?.prompt_tokens,
    completionTokens: raw?.completion_tokens,
    totalTokens: raw?.total_tokens,
    reasoningTokens: raw?.completion_tokens_details?.reasoning_tokens ?? raw?.reasoning_tokens,
    cachedPromptTokens: raw?.prompt_tokens_details?.cached_tokens,
    cacheWriteTokens: raw?.prompt_tokens_details?.cache_write_tokens,
  };
  for (const key of Object.keys(counts) as Array<keyof typeof counts>) {
    const count = counts[key];
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) usage[key] = count;
  }
  return usage;
}

/** The envelope checks every router result passes before its output is read. */
export function routerData(result: FalResult): { data: FalRouterData; usage: LlmUsage; actualUsdMicros: number } {
  const data = result.data;
  if (!data) throw new FalEnvelopeError('fal returned a partial or missing result');
  if (data.error != null) throw new FalEnvelopeError(`fal returned an error: ${data.error}`);
  // A partial result without usage cannot be charged or classified by token count.
  if (data.partial === true && !data.usage) throw new FalEnvelopeError('fal returned a partial or missing result');
  const usage = readUsage(data.usage);
  return { data, usage, actualUsdMicros: Math.ceil(usage.costUsd * 1_000_000) };
}

export function routerStatus(response: FalStatus): GenerationStatus {
  const logs = response.logs?.map((log) => log.message ?? String(log));
  if (response.status === 'COMPLETED') return { state: 'completed', progress: 1, logs };
  if (response.status === 'IN_QUEUE') return { state: 'queued', logs };
  if (response.status === 'IN_PROGRESS') return { state: 'running', logs };
  return { state: 'failed', error: `fal request status: ${response.status}` };
}
