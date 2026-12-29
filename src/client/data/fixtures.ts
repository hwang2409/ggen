// The spend view the meter shows (built from GET /api/spend in production.ts), plus what the client still fixes in
// place: the example logline, trope list, logline rule, and fal first-pass figure. Everything else comes from /api.
import type { CreateProjectRequest } from '../../shared';

export type NewProjectInput = Required<Pick<CreateProjectRequest, 'logline' | 'tropes' | 'targetSeconds' | 'providerMode'>> & Pick<CreateProjectRequest, 'visualStyle' | 'styleReference'>;

/** Money is integer USD micros, like the server ledger. */
export type SpendSummary = {
  settledUsdMicros: number;
  reservedUsdMicros: number;
  /** Reservation rows with no settled or released row yet. A failed job can still hold one, so this is not a running count. */
  openReservations: number;
  plannedCapUsdMicros: number;
  hardCapUsdMicros: number;
  /** The server's safety pause: a provider charged more than its reservation, so no paid call may start, even under the cap. */
  paidDisabled: boolean;
  /** While paused: the call whose charge passed its reservation. Null when not paused, or when the ledger names no such call. */
  pausedBy: { operation: string; model: string | null; estimatedUsdMicros: number; actualUsdMicros: number; createdAt: string } | null;
  callsByModel: { model: string; calls: number; usdMicros: number }[];
  /** Settled + reserved ledger spend that no project's job owns; the server reports it so the projects add up to the total. */
  unattributedUsdMicros: number;
};

// shortcut: a fixed figure for the fal first pass; replace with the server's estimate endpoint when slice 3 lands.
export const falFirstPassUsdMicros = 5_150_000;

export const exampleLogline =
  'A broke pastry chef signs a 90-day marriage contract with the heir whose family ruined her father — and on the wedding night she finds her father’s ledger in his safe.';

export const tropeOptions = ['contract marriage', 'revenge', 'heir', 'hidden identity', 'second chance', 'enemies to lovers'];

const MIN_WORDS = 12;
export const countWords = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;

/** Returns the field error for a logline, or undefined when it is usable. */
export function loglineError(logline: string): string | undefined {
  const words = countWords(logline);
  if (words === 0) return 'Write a logline first: who wants what, and what stands in the way.';
  if (words < MIN_WORDS) return `Too short to write a hook from. Say who wants what, and what stands in the way (${MIN_WORDS} words or more).`;
  return undefined;
}
