# microdrama studio

## run

```sh
pnpm install
pnpm dev
```

`pnpm dev` starts the express server and vite client at `http://localhost:5173`.
The default provider is `mock`. mock mode never calls fal.ai and needs no key.

To enable paid generation, set `GENERATION_PROVIDER=fal` and `FAL_AI_KEY` in `.env`.
The server fails at startup if paid mode has no key. never commit `.env`.

## scripts

- `pnpm dev` — development server with vite hot reload
- `pnpm build` — typecheck and production client build
- `pnpm lint` — eslint
- `pnpm typecheck` — typescript check
- `pnpm test` — vitest unit tests
- `pnpm test:e2e` — playwright shell and journey tests
- `pnpm exec playwright test e2e/journey.spec.ts --project=journey` — mock acceptance journey

The journey test starts a real express server with fresh temporary database and asset directories.
It runs without `.env`, blocks every non-localhost request, and covers project creation through video download.

## layout

- `src/shared/` — shared schemas and transport types
- `src/client/` — react screens and styles
- `src/server/` — express routes, jobs, providers, media, and spend modules
- `tests/` — vitest tests
- `e2e/` — playwright shell and acceptance journeys
- `assets/` — generated media (ignored)
- `var/` — sqlite and temporary files (ignored)

If a development database has stale jobs, delete `var/` and restart the server.
