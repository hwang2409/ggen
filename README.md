# microdrama studio

## run locally

```sh
pnpm install && pnpm dev
```

open `http://localhost:5173`. the default provider is `mock`; it uses local deterministic output and costs `$0`.

## provider modes

- **mock (default):** no key or network access. use this for development, tests, and the full acceptance journey.
- **fal (paid):** set `FAL_AI_KEY` in a local `.env`, then choose `fal` for a project. paid work is authorized by the spend ledger: each call is estimated, reserved, submitted, and settled. planned spend stops at `$22`; the hard cap is `$25`.

never commit `.env`. paid calls must not run from CI, tests, or ad-hoc scripts.

## local data

- `var/` — SQLite database and temporary job files
- `assets/` — generated images, clips, and episodes

both directories are ignored by git. to reset local data, stop the server and run:

```sh
rm -rf var assets
```

## checks

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm test:e2e
```

`pnpm test:e2e` runs the Playwright browser tests. the mock journey uses the real Express server, not plain Vite, and blocks non-local network requests.

## troubleshooting

- **ffmpeg or ffprobe missing:** install both tools, then restart the server. macOS: `brew install ffmpeg`. Linux: `sudo apt-get install ffmpeg`.
- **missing fal key in paid mode:** set `FAL_AI_KEY` in `.env`, or switch the project back to mock mode. mock mode does not need a key.
- **port busy:** stop the process using port `5173`, or start with another port: `PORT=5174 pnpm dev`.
- **stale local state:** stop the server, remove `var/` and `assets/`, then run the start command again.

## repository layout

- `src/shared/` — shared schemas and transport types
- `src/client/` — React screens and styles
- `src/server/` — Express server, jobs, providers, media, and spend modules
- `e2e/` — Playwright browser tests
- `tests/` — Vitest unit tests
