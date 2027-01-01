import { z } from 'zod';
import { EpisodeNumber } from './episode.js';
import { SubtitleMode } from '../captions.js';

// Responses of src/server/routes/jobs.ts and POST /projects/:id/assemble (src/server/routes/assemble.ts).
// The job row is src/server/jobs/store.ts `Job`; `input`, `result`, and `error` are stored JSON whose shape depends
// on the job type, so they stay unknown here and each reader narrows what it uses.
const timestamp = z.string().datetime();

export const JobStatus = z.enum(['queued', 'running', 'recovering', 'cancel_requested', 'cancelled', 'complete', 'failed']);
export type JobStatus = z.infer<typeof JobStatus>;
export const JobPhase = z.enum(['queued', 'generating', 'downloading', 'assembling', 'recovering', 'complete', 'failed']);
export type JobPhase = z.infer<typeof JobPhase>;
export const AttemptState = z.enum(['reserved', 'submitting', 'submitted', 'collected', 'settled', 'released', 'ambiguous', 'failed']);
export type AttemptState = z.infer<typeof AttemptState>;

/** The newest generation attempt of one item; `itemKey` is the shot or character id it makes. */
export const JobItem = z.object({
  itemKey: z.string().min(1),
  state: AttemptState,
  providerRequestId: z.string().nullable(),
  error: z.unknown(),
}).strict();
export type JobItem = z.infer<typeof JobItem>;

export const Job = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  episodeId: z.string().min(1).nullable(),
  /** `pipeline` (src/server/pipeline/orchestrator.ts; its stage is `input.action`) or `assemble` (src/server/jobs/assemble.ts). */
  type: z.string().min(1),
  provider: z.string().min(1),
  status: JobStatus,
  phase: JobPhase,
  progressCurrent: z.number().int().nonnegative(),
  progressTotal: z.number().int().nonnegative(),
  reservedUsdMicros: z.number().int().nonnegative(),
  input: z.unknown(),
  result: z.unknown(),
  error: z.unknown(),
  attempt: z.number().int().nonnegative(),
  heartbeatAt: timestamp.nullable(),
  cancelRequestedAt: timestamp.nullable(),
  nextAttemptAt: timestamp.nullable(),
  items: z.array(JobItem),
  createdAt: timestamp,
  updatedAt: timestamp,
}).strict();
export type Job = z.infer<typeof Job>;

export const ListJobsResponse = z.array(Job);
export type ListJobsResponse = z.infer<typeof ListJobsResponse>;
export const GetJobResponse = Job;
export type GetJobResponse = z.infer<typeof GetJobResponse>;
export const CancelJobResponse = z.object({ jobId: z.string().min(1), status: JobStatus }).strict();
export type CancelJobResponse = z.infer<typeof CancelJobResponse>;
export const AssembleRequest = z.object({ episode: EpisodeNumber, subtitleMode: SubtitleMode.optional() }).strict();
export type AssembleRequest = z.infer<typeof AssembleRequest>;
export const AssembleResponse = z.object({ job: Job }).strict();
export type AssembleResponse = z.infer<typeof AssembleResponse>;
