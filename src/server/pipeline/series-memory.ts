import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ScriptInput, SeriesMemory, SeriesMemoryEpisode, StalenessImpact } from '../../shared/schema';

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

/** Guide staleness does not unwrite a script's story. Keep its last approved content in the fold until replaced. */
export function memoryScripts(db: Database.Database, projectId: string, before = Infinity) {
  const rows = db.prepare(`SELECT e.number, d.status, d.content_json
    FROM episodes e
    JOIN documents d ON d.id = (
      SELECT id FROM documents
      WHERE project_id = e.project_id AND episode_id = e.id AND kind = 'script'
        AND (status = 'approved' OR approved_at IS NOT NULL)
      ORDER BY status = 'approved' DESC, approved_at DESC, version DESC LIMIT 1
    )
    WHERE e.project_id = ? AND e.number < ?
    ORDER BY e.number`)
    .all(projectId, before) as Array<{ number: number; status: string; content_json: string }>;
  return rows.filter(({ status }) => status === 'approved' || status === 'stale').map(({ number, status, content_json }) => ({
    number, approved: status === 'approved', script: JSON.parse(content_json) as ScriptInput,
  }));
}

export function seriesMemory(db: Database.Database, projectId: string, number: number): SeriesMemory {
  return number <= 1 ? emptySeriesMemory() : foldSeriesMemory(memoryScripts(db, projectId, number));
}

function memoryLines(memory: SeriesMemory): Set<string> {
  return new Set([
    ...memory.episodes.flatMap(({ number, happened }) => (happened ?? []).map((line) => `Episode ${number} — ${line}`)),
    ...memory.openThreads.map((line) => `Open thread — ${line}`),
    ...Object.entries(memory.characterState).map(([slug, state]) => `Character state (${slug}) — ${state}`),
  ]);
}

function memoryChanges(before: SeriesMemory, after: SeriesMemory): string[] {
  const oldLines = memoryLines(before);
  const newLines = memoryLines(after);
  const removed = [...oldLines].filter((line) => !newLines.has(line));
  const added = [...newLines].filter((line) => !oldLines.has(line));
  // Leave room for both sides of an edit, even when many memory lines change.
  const changes: string[] = [];
  for (let i = 0; changes.length < 4 && (i < removed.length || i < added.length); i++) {
    if (removed[i]) changes.push(`Removed: ${removed[i]}`);
    if (added[i] && changes.length < 4) changes.push(`Added: ${added[i]}`);
  }
  return changes;
}

/** Compare the current and candidate memory inputs, not the digest a later episode accepted. */
export function continuityImpact(db: Database.Database, candidate: { projectId: string; episodeId: string; content: ScriptInput }): StalenessImpact['continuity'] {
  const impact: StalenessImpact['continuity'] = { episodes: [], changes: [] };
  const episode = db.prepare('SELECT number FROM episodes WHERE project_id = ? AND id = ?').get(candidate.projectId, candidate.episodeId) as { number: number } | undefined;
  if (!episode) return impact;
  const entries = memoryScripts(db, candidate.projectId);
  const replacement = { number: episode.number, script: candidate.content };
  for (const { number, approved } of entries) {
    if (!approved || number <= episode.number) continue;
    const prior = entries.filter((entry) => entry.number < number);
    const before = foldSeriesMemory(prior);
    const after = foldSeriesMemory([...prior.filter((entry) => entry.number !== episode.number), replacement]);
    if (memoryDigest(before) === memoryDigest(after)) continue;
    if (impact.episodes.length === 0) impact.changes = memoryChanges(before, after);
    impact.episodes.push(number);
  }
  return impact;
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
