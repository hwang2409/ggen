// The one fixture module. Slices 6/7 replace `createFixtureStudio` with API hooks behind the same `Studio` shape.
// shortcut: `Project` mirrors the slice 1 schema (PR #2, src/shared/schema) until it lands on dev; then import it from src/shared and delete this copy.

import firedMondayPoster from './posters/fired-monday.svg';
import nightNursePoster from './posters/night-nurse.svg';
import ninetyDaysPoster from './posters/ninety-days.svg';
import swappedPoster from './posters/swapped.svg';

export type ProviderMode = 'mock' | 'fal';

export type Project = {
  id: string;
  title: string;
  logline: string;
  genre?: string;
  tropes: string[];
  providerMode: ProviderMode;
  targetSeconds: number;
  status: string;
  createdAt: string;
  updatedAt: string;
};

export type NewProjectInput = Pick<Project, 'logline' | 'tropes' | 'targetSeconds' | 'providerMode'>;

/** Where a project stands, for the start screen row. `tone` picks the status marker. */
export type ProjectProgress = { tone: 'draft' | 'generating' | 'complete' | 'stale' | 'failed'; label: string };

/** `posterUrl` is the latest approved keyframe, when one exists. */
export type ProjectRow = Project & { progress: ProjectProgress; spentUsdMicros: number; posterUrl?: string };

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

// shortcut: a fixed figure for the fal first pass; replace with the server's estimate endpoint when slice 4 lands.
export const falFirstPassUsdMicros = 5_150_000;

export type Studio = {
  listProjects(): Promise<ProjectRow[]>;
  createProject(input: NewProjectInput): Promise<Project>;
  spend: SpendSummary;
};

export const exampleLogline =
  'A broke pastry chef signs a 90-day marriage contract with the heir whose family ruined her father — and on the wedding night she finds her father’s ledger in his safe.';

export const tropeOptions = ['contract marriage', 'revenge', 'heir', 'hidden identity', 'second chance', 'enemies to lovers'];

// Rows show times relative to the clock; tests and screenshots pin the clock to 2026-12-28T09:00Z.
const row = (p: Partial<ProjectRow> & Pick<ProjectRow, 'id' | 'title' | 'logline' | 'progress'>): ProjectRow => ({
  tropes: [],
  providerMode: 'mock',
  targetSeconds: 45,
  status: 'active',
  createdAt: '2026-12-20T21:00:00.000Z',
  updatedAt: '2026-12-20T21:00:00.000Z',
  spentUsdMicros: 0,
  ...p,
});

export const fixtureProjects: ProjectRow[] = [
  row({ id: 'ninety-days', posterUrl: ninetyDaysPoster, title: 'Ninety Days a Wife', logline: exampleLogline, providerMode: 'fal', tropes: ['contract marriage', 'revenge', 'heir'], updatedAt: '2026-12-28T08:54:00.000Z', spentUsdMicros: 3_420_000, progress: { tone: 'generating', label: 'production · 5 of 10 clips' } }),
  row({ id: 'night-nurse', posterUrl: nightNursePoster, title: 'The Night Nurse Is My Ex-Wife', logline: 'A disgraced surgeon wakes up after a crash to find the night nurse assigned to him is the wife he abandoned.', updatedAt: '2026-12-27T19:10:00.000Z', progress: { tone: 'complete', label: 'review · episode 0:47' } }),
  row({ id: 'swapped', posterUrl: swappedPoster, title: 'Swapped at the Altar', logline: 'Twin sisters trade places on the wedding day; only the groom’s bodyguard notices.', updatedAt: '2026-12-24T16:00:00.000Z', progress: { tone: 'draft', label: 'cast · 1 of 2 references' } }),
  row({ id: 'fired-monday', posterUrl: firedMondayPoster, title: 'Fired on Monday, CEO by Friday', logline: 'An intern fired for exposing fraud returns as the majority shareholder.', updatedAt: '2026-12-21T11:00:00.000Z', progress: { tone: 'stale', label: 'story · shot list source changed' } }),
];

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

const fixtureVariants = ['projects', 'empty', 'error', 'warn', 'stop'] as const;
export type FixtureVariant = (typeof fixtureVariants)[number];

/** `?fixture=empty|error|warn|stop` in the URL picks the empty, load-error, and budget states until the API lands. */
export function fixtureVariantFromUrl(search = window.location.search): FixtureVariant {
  const value = new URLSearchParams(search).get('fixture');
  return fixtureVariants.find((variant) => variant === value) ?? 'projects';
}

const spendFor: Record<FixtureVariant, SpendSummary> = {
  projects: fixtureSpend,
  empty: { ...fixtureSpend, settledUsdMicros: 0, reservedUsdMicros: 0, runningJobs: 0, callsByModel: [] },
  error: { ...fixtureSpend, settledUsdMicros: 0, reservedUsdMicros: 0, runningJobs: 0, callsByModel: [] },
  // exactly at the thresholds, with a reservation, so settled alone would read lower
  warn: { ...fixtureSpend, settledUsdMicros: 17_100_000, reservedUsdMicros: 500_000 },
  stop: { ...fixtureSpend, settledUsdMicros: 21_500_000, reservedUsdMicros: 500_000 },
};

/** In-memory studio for the UI before the API lands. */
export function createFixtureStudio(variant: FixtureVariant = 'projects'): Studio {
  let projects = variant === 'empty' || variant === 'error' ? [] : [...fixtureProjects];
  let failNextLoad = variant === 'error';
  return {
    spend: spendFor[variant],
    async listProjects() {
      if (failNextLoad) {
        failNextLoad = false; // the recovery action ("try again") succeeds, as a restarted server would
        throw new Error('The local server did not answer');
      }
      return projects;
    },
    async createProject(input) {
      const at = new Date().toISOString();
      const project: Project = { id: `p-${projects.length + 1}-${Date.now().toString(36)}`, title: titleFrom(input.logline), status: 'active', createdAt: at, updatedAt: at, ...input };
      projects = [{ ...project, progress: { tone: 'draft', label: 'story · bible not written yet' }, spentUsdMicros: 0 }, ...projects];
      return project;
    },
  };
}

function titleFrom(logline: string): string {
  const words = logline.split(/\s+/).slice(0, 6).join(' ');
  return words.length < logline.length ? `${words}…` : words;
}
