import type { Page } from '@playwright/test';
import { ninetyDays } from '../tests/support/ninetyDays';

/** Serves the /api reads the screens make from the design sample project, so screenshots do not depend on a database. */
export async function mockApi(page: Page, { seed = true }: { seed?: boolean } = {}) {
  const sample = ninetyDays();
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const body = path === '/api/projects' ? (seed ? [sample.project] : [])
      : path.endsWith('/documents') ? sample.documents
        : path.endsWith('/characters') ? sample.characters
          : path.endsWith('/assets') ? sample.references
            : undefined;
    return body === undefined ? route.fulfill({ status: 404, json: { error: 'not found' } }) : route.fulfill({ json: body });
  });
}
