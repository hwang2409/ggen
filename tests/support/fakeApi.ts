// Installs the fake /api server (fakeServer.ts) as `fetch` in jsdom tests.
import { vi } from 'vitest';
import { createFakeServer, type Options } from './fakeServer';

/** The fake server's store, its test controls, and `handle` for seeding through its routes. */
export type FakeApi = ReturnType<typeof createFakeServer>;

export function installFakeApi(options: Options = {}): FakeApi {
  const api = createFakeServer(options);
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    api.requests.push(`${method} ${input}`);
    if (api.takeFailure(`${method} ${input}`)) throw new TypeError('Failed to fetch');
    // a structured copy, like a real network hop: the client never shares objects with the server store
    return api.handle(method, input, init?.body ? JSON.parse(String(init.body)) : undefined);
  });
  return api;
}
