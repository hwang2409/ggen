# microdrama studio

## run

```sh
pnpm install && pnpm dev
```

`pnpm dev` starts the Express server and Vite client at `http://localhost:5173`.

## scripts

- `pnpm dev` — development server with Vite hot reload
- `pnpm build` — typecheck and production client build
- `pnpm lint` — ESLint
- `pnpm typecheck` — TypeScript check
- `pnpm test` — Vitest unit tests
- `pnpm test:e2e` — Playwright tests (added with the user journey)

## layout

- `src/shared/` — shared schemas and transport types
- `src/client/` — React screens and styles
- `src/server/` — Express server and later routes, jobs, providers, media, and spend modules
- `tests/` — Vitest tests
- `assets/` — generated media (ignored)
- `var/` — SQLite and temporary files (ignored)

The app starts in mock mode in later slices, with fal as an explicit paid provider. This bootstrap only checks whether a fal key is present; it never calls fal. Never commit `.env`.

A development database with old `generate:*` jobs is reset by deleting `var/`.
