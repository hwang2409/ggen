// The board's view of shots and jobs: what src/shared/progress derives shot state from, and what the client builds from
// the server's job rows (the client data layer's `jobView`). Types only; the server reads them through progress.
import type { SubtitleMode } from './captions';
import type { GenerationKind, ListedShot, ShotListInput } from './schema';

export type ShotContent = ShotListInput['shots'][number];
export type BoardShot = ListedShot & { content: ShotContent };

export type JobItemStatus = 'queued' | 'generating' | 'downloading' | 'complete' | 'failed' | 'cancelled';

/** What went wrong, in the words the UI shows: plain cause and whether money may be gone. */
export type JobError = {
  title: string;
  cause: string;
  requestId?: string;
  /** Submitted to the provider and not confirmed: its reservation stays held until it is reconciled. */
  mayHaveBeenCharged: boolean;
  contentRejected?: true;
};

/** One item of a job; `shotId` is the server's item key (a character id for references, `episode` for assembly). */
export type JobItem = { shotId: string; status: JobItemStatus; error: JobError | null; rejectedSource?: {
  shot?: ShotContent; keyframe?: { assetId: string }; referenceAssets?: { assetId: string }[];
  /** A clip request's end frame, or an end keyframe request's start frame and end position. */
  end?: { assetId: string } | { start: { assetId: string }; endState: string };
  /** A keyframe fix: the version it edits and the instruction. */
  fix?: { source: { assetId: string }; instruction: string };
} };

export type JobType = GenerationKind | 'assemble';

/** A job as the board shows it, from `GET /api/projects/:id/jobs`. */
export type Job = {
  id: string;
  type: JobType;
  subtitleMode: SubtitleMode;
  provider: string;
  /** Model recorded by this job's spend reservation; null for local assembly or before a reservation exists. */
  model: string | null;
  /** `complete` with failed items is a partial batch. */
  status: 'queued' | 'running' | 'complete' | 'cancelled' | 'failed';
  progressCurrent: number;
  progressTotal: number;
  items: JobItem[];
  attempt: number;
  /** What the ledger holds for this job right now. */
  reservedUsdMicros: number;
  createdAt: string;
  finishedAt: string | null;
  /** The server's error text for a failed job. */
  error: string | null;
};

