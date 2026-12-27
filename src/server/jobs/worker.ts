import type Database from 'better-sqlite3';
import type { GenerationProvider, GenerationRequest } from '../providers/types.js';
import { claimNextJob, getJob, recoverStaleJobs, updateJob, type Job, type JobPhase } from './store.js';
import { runGeneration } from './generation.js';

export type JobContext = {
  db: Database.Database;
  heartbeat(phase?: JobPhase): void;
  saveItemResult(itemId: string, result: unknown): void;
  completedItemIds(): Set<string>;
  isCancellationRequested(): boolean;
};

export type JobHandler = (job: Job, context: JobContext) => Promise<unknown>;

export class JobRegistry {
  private readonly handlers = new Map<string, JobHandler>();

  register(type: string, handler: JobHandler): void {
    if (this.handlers.has(type)) throw new Error(`job handler ${type} is already registered`);
    this.handlers.set(type, handler);
  }

  get(type: string): JobHandler | undefined {
    return this.handlers.get(type);
  }
}

type ItemResults = { items: Record<string, unknown> };

function itemResults(job: Job): ItemResults {
  const value = job.result;
  if (value && typeof value === 'object' && 'items' in value) return value as ItemResults;
  return { items: {} };
}

function createContext(db: Database.Database, job: Job): JobContext {
  return {
    db,
    heartbeat: (phase) => {
      const timestamp = new Date().toISOString();
      db.prepare('UPDATE jobs SET heartbeat_at = ?, updated_at = ?, phase = COALESCE(?, phase) WHERE id = ?').run(timestamp, timestamp, phase ?? null, job.id);
    },
    saveItemResult: (itemId, result) => {
      const current = getJob(db, job.id);
      if (!current) throw new Error(`job ${job.id} not found`);
      const stored = itemResults(current);
      stored.items[itemId] = result;
      updateJob(db, job.id, { result: stored, progressCurrent: Object.keys(stored.items).length });
    },
    completedItemIds: () => new Set(Object.keys(itemResults(getJob(db, job.id) ?? job).items)),
    isCancellationRequested: () => getJob(db, job.id)?.cancelRequestedAt !== null,
  };
}

function finalizeSuccess(db: Database.Database, jobId: string, result: unknown): void {
  const current = getJob(db, jobId);
  if (!current) throw new Error(`job ${jobId} not found`);
  updateJob(db, jobId, current.cancelRequestedAt
    ? { status: 'cancelled', phase: 'failed', result, error: { code: 'cancelled', message: 'job cancelled after submitted work completed' } }
    : { status: 'complete', phase: 'complete', result, error: null, progressCurrent: current.progressTotal, reservedUsdMicros: 0 });
}

function finalizeFailure(db: Database.Database, jobId: string, error: unknown): void {
  const current = getJob(db, jobId);
  if (!current || current.status === 'cancelled') return;
  const preserved = current.error && typeof current.error === 'object' && 'code' in current.error ? current.error : undefined;
  updateJob(db, jobId, current.cancelRequestedAt && !preserved
    ? { status: 'cancelled', phase: 'failed', error: { code: 'cancelled', message: 'job cancelled' } }
    : {
        status: 'failed',
        phase: 'failed',
        error: preserved ?? { name: error instanceof Error ? error.name : 'Error', message: error instanceof Error ? error.message : String(error) },
      });
}

async function executeJob(db: Database.Database, job: Job, handler: JobHandler): Promise<void> {
  try {
    finalizeSuccess(db, job.id, await handler(getJob(db, job.id)!, createContext(db, job)));
  } catch (error) {
    finalizeFailure(db, job.id, error);
  }
}

export class JobWorker {
  private timer: NodeJS.Timeout | undefined;
  private active: Promise<boolean> | undefined;
  private stopped = true;

  constructor(
    private readonly db: Database.Database,
    private readonly registry: JobRegistry,
    private readonly options: { intervalMs?: number; staleAfterMs?: number } = {},
  ) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    recoverStaleJobs(this.db, new Date(Date.now() - (this.options.staleAfterMs ?? 30_000)));
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.active;
  }

  async runOnce(): Promise<boolean> {
    const job = claimNextJob(this.db);
    if (!job) return false;
    const handler = this.registry.get(job.type);
    if (!handler) {
      updateJob(this.db, job.id, { status: 'failed', phase: 'failed', error: { message: `no handler registered for ${job.type}` } });
      return true;
    }
    await executeJob(this.db, job, handler);
    return true;
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.active = this.runOnce();
      void this.active
        .catch((error) => console.error('job worker iteration failed', error))
        .finally(() => this.schedule(this.options.intervalMs ?? 250));
    }, delay);
  }
}

export function registerGenerationHandler(registry: JobRegistry, type: string, provider: GenerationProvider, options: { timeoutMs?: number } = {}): void {
  registry.register(type, async (job, context) => {
    await runGeneration(context.db, job.id, provider, job.input as GenerationRequest, options);
  });
}
