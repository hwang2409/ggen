# microdrama studio

## run

```sh
# macOS: the full build supplies the subtitles filter used during assembly
brew install ffmpeg-full
pnpm install
pnpm dev
```

On Linux, install an `ffmpeg` package that includes the `subtitles` filter. `GGEN_FFMPEG` and `GGEN_FFPROBE` can select custom binaries; explicit overrides are authoritative and must be usable.

`pnpm dev` starts the express server and vite client at `http://localhost:5173`.
The default project provider is `mock`. choose `mock` or `fal` in the provider mode control when creating a project; `providerMode` on that project selects the adapter. mock mode never calls fal.ai and needs no key.

`GENERATION_PROVIDER=fal` only enables the startup check for a fal key. it does not select the provider for existing or new projects. set `FAL_AI_KEY` in `.env` for that check, then select `fal` in the ui. never commit `.env`.
Every paid call goes through the spend ledger. the planned cap is `$22`; the hard cap is `$25`.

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

If a development database has stale jobs, delete `var/` and restart the server. use `GGEN_DB_PATH=/path/to/microdrama.sqlite` and `GGEN_ASSETS_ROOT=/path/to/assets` to select other storage locations.

## troubleshooting

- media health says `install ffmpeg-full: brew install ffmpeg-full`: install `ffmpeg-full` on macOS, then restart the server. On Linux, install `ffmpeg` with the `subtitles` filter. Use `GGEN_FFMPEG=/path/to/ffmpeg GGEN_FFPROBE=/path/to/ffprobe pnpm dev` only to select another capable pair.
- port busy: start on another port with `PORT=5174 pnpm dev`.
- stale jobs: remove the development `var/` directory and restart the server.
