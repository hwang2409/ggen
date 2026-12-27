// What the client still fixes in place until its server routes land: the spend summary (slice 3's ledger) and
// the new-project form's example and trope list. Projects and documents come from /api (api.ts).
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

export const fixtureSpend: SpendSummary = {
  settledUsdMicros: 3_420_000,
  reservedUsdMicros: 500_000,
  runningJobs: 1,
  plannedCapUsdMicros: 22_000_000,
  hardCapUsdMicros: 25_000_000,
  callsByModel: [
    { model: 'openai/gpt-oss-20b', calls: 4, usdMicros: 40_000 },
    { model: 'blackforestlabs/flux-3/klein/text-to-image', calls: 2, usdMicros: 18_000 },
    { model: 'blackforestlabs/flux-3/klein/edit-image', calls: 18, usdMicros: 162_000 },
    { model: 'fal-ai/wan/v2.7/image-to-video', calls: 6, usdMicros: 3_200_000 },
  ],
};

const spendFor = {
  // exactly at the thresholds, with a reservation, so settled alone would read lower
  warn: { ...fixtureSpend, settledUsdMicros: 17_100_000, reservedUsdMicros: 500_000 },
  stop: { ...fixtureSpend, settledUsdMicros: 21_500_000, reservedUsdMicros: 500_000 },
};

/** `?fixture=warn|stop` picks the budget states until the spend route lands. */
export function spendFromUrl(search = window.location.search): SpendSummary {
  const value = new URLSearchParams(search).get('fixture');
  return value === 'warn' || value === 'stop' ? spendFor[value] : fixtureSpend;
}
