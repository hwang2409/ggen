// The spend view the meter shows (built from GET /api/spend in production.ts), plus what the client still fixes in
// place: the new-project form's example, trope list, and fal first-pass figure. Everything else comes from /api.
import type { CreateProjectRequest } from '../../shared';

export type NewProjectInput = Required<Pick<CreateProjectRequest, 'logline' | 'tropes' | 'targetSeconds' | 'providerMode'>>;

/** Money is integer USD micros, like the server ledger. */
export type SpendSummary = {
  settledUsdMicros: number;
  reservedUsdMicros: number;
  /** Jobs holding the reservation. */
  runningJobs: number;
  plannedCapUsdMicros: number;
  hardCapUsdMicros: number;
  callsByModel: { model: string; calls: number; usdMicros: number }[];
};

// shortcut: a fixed figure for the fal first pass; replace with the server's estimate endpoint when slice 3 lands.
export const falFirstPassUsdMicros = 5_150_000;

export const exampleLogline =
  'A broke pastry chef signs a 90-day marriage contract with the heir whose family ruined her father — and on the wedding night she finds her father’s ledger in his safe.';

export const tropeOptions = ['contract marriage', 'revenge', 'heir', 'hidden identity', 'second chance', 'enemies to lovers'];
