import { spawnSync, type SpawnSyncReturns } from 'node:child_process';

export const MEDIA_TOOLS_ERROR = 'install ffmpeg-full: brew install ffmpeg-full';
const HOMEBREW_FULL_BIN = '/opt/homebrew/opt/ffmpeg-full/bin';

export type MediaTools = {
  ffmpeg: string;
  ffprobe: string;
  ready: boolean;
  error: string | null;
};

type Runner = (command: string, args: string[]) => Pick<SpawnSyncReturns<string>, 'error' | 'status' | 'stdout'>;
type ResolveOptions = {
  env?: Partial<Pick<NodeJS.ProcessEnv, 'GGEN_FFMPEG' | 'GGEN_FFPROBE'>>;
  run?: Runner;
  homebrewBin?: string;
};

const defaultRun: Runner = (command, args) => spawnSync(command, args, { encoding: 'utf8' });

function inspect(ffmpeg: string, ffprobe: string, run: Runner): boolean {
  const filters = run(ffmpeg, ['-hide_banner', '-filters']);
  if (filters.error || filters.status !== 0 || !/^\s*[TSC.]{2,3}\s+subtitles\s/m.test(filters.stdout ?? '')) return false;
  const probe = run(ffprobe, ['-version']);
  return !probe.error && probe.status === 0;
}

/** Chooses one ffmpeg/ffprobe pair. Explicit overrides are authoritative; automatic candidates may fall through. */
export function resolveMediaTools({ env = process.env, run = defaultRun, homebrewBin = HOMEBREW_FULL_BIN }: ResolveOptions = {}): MediaTools {
  if (env.GGEN_FFMPEG || env.GGEN_FFPROBE) {
    const ffmpeg = env.GGEN_FFMPEG || 'ffmpeg';
    const ffprobe = env.GGEN_FFPROBE || 'ffprobe';
    const ready = inspect(ffmpeg, ffprobe, run);
    return { ffmpeg, ffprobe, ready, error: ready ? null : MEDIA_TOOLS_ERROR };
  }

  const candidates = [
    { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
    { ffmpeg: `${homebrewBin}/ffmpeg`, ffprobe: `${homebrewBin}/ffprobe` },
  ];
  for (const candidate of candidates) {
    if (inspect(candidate.ffmpeg, candidate.ffprobe, run)) return { ...candidate, ready: true, error: null };
  }
  return { ...candidates[0], ready: false, error: MEDIA_TOOLS_ERROR };
}

let startupTools: MediaTools | undefined;
/** The process-wide startup result. Media calls share it instead of looking commands up again. */
export function getMediaTools(): MediaTools {
  startupTools ??= resolveMediaTools();
  return startupTools;
}

export function requireMediaTools(tools: MediaTools): void {
  if (!tools.ready) throw new Error(tools.error ?? MEDIA_TOOLS_ERROR);
}
