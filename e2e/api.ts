import type { Page } from '@playwright/test';
import { falCallUsdMicros, ninetyDays } from '../tests/support/ninetyDays';

/** Serves the /api reads the screens make from the design sample project, so screenshots do not depend on a database. */
export async function mockApi(page: Page, { seed = true }: { seed?: boolean } = {}) {
  const sample = ninetyDays();
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    // one priced fal call per estimate and no running jobs, so the screens show their idle, priced state
    if (path.endsWith('/estimate')) {
      const { kind } = route.request().postDataJSON() as { kind: string };
      return route.fulfill({ json: { kind, provider: 'fal', model: 'fal', calls: 1, perCallUsdMicros: [falCallUsdMicros], maxReservationUsdMicros: falCallUsdMicros,
        spend: { settledUsdMicros: 0, reservedUsdMicros: 0, availableToPlannedUsdMicros: 22_000_000, availableToHardUsdMicros: 25_000_000 }, wouldExceedCap: false } });
    }
    if (path.endsWith('/jobs')) return route.fulfill({ json: [] });
    const body = path === '/api/projects' ? (seed ? [sample.project] : [])
      : path.endsWith('/documents') ? sample.documents
        : path.endsWith('/characters') ? sample.characters
          : path.endsWith('/assets') ? sample.references
            : undefined;
    return body === undefined ? route.fulfill({ status: 404, json: { error: 'not found' } }) : route.fulfill({ json: body });
  });
}
