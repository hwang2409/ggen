import type Database from 'better-sqlite3';
import type { GenerationProvider, GenerationRequest, GenerationResult, SubmittedGeneration } from '../providers/types.js';
import {
  activeReservationsForJob,
  assertActiveReservation,
  isProviderRequestSettled,
  markSubmitted,
  release,
  reservationForProviderRequest,
  reserve,
  settle,
} from '../spend/index.js';
import { getJob, heartbeat, updateJob } from './store.js';

export class ProviderTimeoutError extends Error {
  readonly providerRequestId: string;

  constructor(providerRequestId: string) {
    super(`provider request ${providerRequestId} timed out and remains reserved`);
    this.name = 'ProviderTimeoutError';
    this.providerRequestId = providerRequestId;
  }
}

type ResultMeta = GenerationResult & {
  actualUsdMicros: number;
  model: string;
  providerRequestId: string;
};

const wait = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function reservedTotal(db: Database.Database, jobId: string): number {
  return activeReservationsForJob(db, jobId).reduce((total, reservation) => total + reservation.estimateUsdMicros, 0);
}

function savedProviderResult(db: Database.Database, jobId: string): ResultMeta | undefined {
  const row = db.prepare('SELECT provider_result_json FROM jobs WHERE id = ?').get(jobId) as { provider_result_json: string | null } | undefined;
  return row?.provider_result_json ? JSON.parse(row.provider_result_json) as ResultMeta : undefined;
}

function saveProviderResult(db: Database.Database, jobId: string, result: ResultMeta | null): void {
  db.prepare('UPDATE jobs SET provider_result_json = ?, updated_at = ? WHERE id = ?').run(result ? JSON.stringify(result) : null, new Date().toISOString(), jobId);
}

async function beforeDeadline<T>(promise: Promise<T>, deadline: number, providerRequestId: string): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new ProviderTimeoutError(providerRequestId);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ProviderTimeoutError(providerRequestId)), remaining);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runGeneration(
  db: Database.Database,
  jobId: string,
  provider: GenerationProvider,
  request: GenerationRequest,
  options: { pollIntervalMs?: number; timeoutMs?: number; resumeProviderRequestId?: string; reservationId?: string } = {},
): Promise<GenerationResult> {
  const job = getJob(db, jobId);
  if (!job) throw new Error(`job ${jobId} not found`);
  const estimate = provider.estimate(request);
  let reservation = options.resumeProviderRequestId
    ? reservationForProviderRequest(db, jobId, options.resumeProviderRequestId)
    : options.reservationId
      ? assertActiveReservation(db, options.reservationId)
      : undefined;
  let submitted: SubmittedGeneration;

  const savedResult = options.resumeProviderRequestId ? savedProviderResult(db, jobId) : undefined;
  if (options.resumeProviderRequestId && savedResult?.providerRequestId === options.resumeProviderRequestId) {
    if (!isProviderRequestSettled(db, jobId, options.resumeProviderRequestId)) {
      if (!reservation) throw new Error(`active reservation for provider request ${options.resumeProviderRequestId} not found`);
      settle(db, reservation.reservationId, savedResult.actualUsdMicros, options.resumeProviderRequestId);
    }
    saveProviderResult(db, jobId, null);
    updateJob(db, jobId, { reservedUsdMicros: reservedTotal(db, jobId) });
    return savedResult;
  }

  if (options.resumeProviderRequestId) {
    if (!reservation) throw new Error(`active reservation for provider request ${options.resumeProviderRequestId} not found`);
    submitted = {
      provider: provider.name,
      requestId: options.resumeProviderRequestId,
      kind: request.kind,
      reservationId: reservation.reservationId,
    };
    markSubmitted(db, reservation.reservationId, submitted.requestId);
  } else {
    reservation ??= reserve(db, {
      jobId,
      estimateUsdMicros: estimate.usdMicros,
      model: estimate.model,
      operation: estimate.operation,
    });
    if (reservation.jobId !== jobId || reservation.estimateUsdMicros < estimate.usdMicros || reservation.operation !== estimate.operation || reservation.model !== estimate.model) {
      throw new Error('reserved estimate does not authorize this generation request');
    }
    updateJob(db, jobId, { phase: 'generating', reservedUsdMicros: reservedTotal(db, jobId) });
    if (getJob(db, jobId)?.status === 'cancel_requested') {
      release(db, reservation.reservationId, 'job cancelled before submission');
      updateJob(db, jobId, { reservedUsdMicros: reservedTotal(db, jobId) });
      throw new Error('job cancelled');
    }
    assertActiveReservation(db, reservation.reservationId);
    submitted = await provider.submit(request, { reservationId: reservation.reservationId });
    markSubmitted(db, reservation.reservationId, submitted.requestId);
    updateJob(db, jobId, { providerRequestId: submitted.requestId });
  }

  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    heartbeat(db, jobId, 'generating');
    const status = await beforeDeadline(provider.poll(submitted), deadline, submitted.requestId);
    if (status.state === 'failed') throw new Error(status.error ?? `provider request ${submitted.requestId} failed`);
    if (status.state === 'completed') break;
    await beforeDeadline(wait(options.pollIntervalMs ?? 1_000), deadline, submitted.requestId);
  }

  heartbeat(db, jobId, 'downloading');
  const result = await beforeDeadline(provider.collect(submitted, { state: 'completed' }), deadline, submitted.requestId) as ResultMeta;
  if (!Number.isSafeInteger(result.actualUsdMicros) || result.actualUsdMicros < 0) throw new Error('provider returned invalid actualUsdMicros');
  if (result.providerRequestId !== submitted.requestId) throw new Error('provider result request id does not match the submitted request');
  saveProviderResult(db, jobId, result);
  settle(db, reservation.reservationId, result.actualUsdMicros, submitted.requestId);
  saveProviderResult(db, jobId, null);
  updateJob(db, jobId, { reservedUsdMicros: reservedTotal(db, jobId) });
  return result;
}
