import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Episode, ScriptInput, SeriesMemory, SeriesMemoryEpisode } from '../../shared/schema';

export const MAX_MEMORY_HAPPENED_EPISODES = 8;

const truncate = (value: string, max: number): string => {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max).trimEnd();
};

export const emptySeriesMemory = (): SeriesMemory => ({
  episodes: [],
  openThreads: [],
  characterState: {},
  previousCliffhanger: null,
});

function fallbackHappened(script: ScriptInput): string[] {
  const resolution = script.payoff?.text ?? script.beats.at(-1)?.visual;
  return [script.hook.text, resolution]
    .filter((line): line is string => typeof line === 'string' && line.trim().length > 0)
    .slice(0, 3)
    .map((line) => truncate(line, 200));
}

/** Deterministic fold over approved scripts of episodes 1..N-1. Does not filter characterState by bible slugs. */
export function foldSeriesMemory(entries: ReadonlyArray<{ number: number; script: ScriptInput }>): SeriesMemory {
  if (entries.length === 0) return emptySeriesMemory();
  const ordered = [...entries].sort((a, b) => a.number - b.number);
  const happenedStart = Math.max(0, ordered.length - MAX_MEMORY_HAPPENED_EPISODES);
  const state = new Map<string, string>();

  const episodes: SeriesMemoryEpisode[] = ordered.map(({ number, script }, index) => {
    const title = truncate(script.title, 200);
    for (const change of script.memory?.stateChanges ?? []) {
      const slug = truncate(change.slug, 100);
      const next = truncate(change.state, 200);
      if (slug && next) state.set(slug, next);
    }
    if (index < happenedStart) return { number, title };
    const fromMemory = script.memory?.happened
      .slice(0, 3)
      .map((line) => truncate(line, 200))
      .filter(Boolean);
    const happened = fromMemory?.length ? fromMemory : fallbackHappened(script);
    return happened.length ? { number, title, happened } : { number, title };
  });

  const last = ordered.at(-1)!.script;
  const openThreads = last.memory
    ? last.memory.openThreads.slice(0, 6).map((line) => truncate(line, 200)).filter(Boolean)
    : [truncate(last.cliffhanger.text, 200)].filter(Boolean);
  const characterState = Object.fromEntries(
    [...state.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  const previousCliffhanger = truncate(last.cliffhanger.text, 2_000) || null;

  return { episodes, openThreads, characterState, previousCliffhanger };
}

export function seriesMemory(db: Database.Database, projectId: string, number: number): SeriesMemory {
  if (number <= 1) return emptySeriesMemory();
  const rows = db.prepare(`SELECT e.number, d.content_json
    FROM episodes e
    JOIN documents d ON d.episode_id = e.id
      AND d.project_id = e.project_id
      AND d.kind = 'script'
      AND d.status = 'approved'
    WHERE e.project_id = ? AND e.number < ?
    ORDER BY e.number ASC, d.version DESC`)
    .all(projectId, number) as Array<{ number: number; content_json: string }>;

  const seen = new Set<number>();
  const entries: Array<{ number: number; script: ScriptInput }> = [];
  for (const row of rows) {
    if (seen.has(row.number)) continue;
    seen.add(row.number);
    entries.push({ number: row.number, script: JSON.parse(row.content_json) as ScriptInput });
  }
  return foldSeriesMemory(entries);
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => (entry === undefined ? 'null' : canonicalJson(entry))).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const pairs: string[] = [];
  for (const key of keys) {
    if (record[key] === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  }
  return `{${pairs.join(',')}}`;
}

export function memoryDigest(memory: SeriesMemory): string {
  return createHash('sha256').update(canonicalJson(memory)).digest('hex');
}

export function continuityChanged(
  db: Database.Database,
  episode: Pick<Episode, 'id' | 'projectId' | 'number' | 'memoryDigest'>,
  hasApprovedScript?: boolean,
): boolean {
  if (episode.number <= 1) return false;
  const approved = hasApprovedScript ?? Boolean(
    db.prepare("SELECT 1 FROM documents WHERE project_id = ? AND episode_id = ? AND kind = 'script' AND status = 'approved' LIMIT 1")
      .get(episode.projectId, episode.id),
  );
  if (!approved) return false;
  return episode.memoryDigest !== memoryDigest(seriesMemory(db, episode.projectId, episode.number));
}
