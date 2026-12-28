import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

const walStartupDeadlineMs = 2_000;
const walProbeTimeoutMs = 250;

export function openDatabase(filename = process.env.GGEN_DB_PATH ?? 'var/ggen.sqlite') {
  if (filename !== ':memory:') fs.mkdirSync(path.dirname(filename), { recursive: true });
  const db = new Database(filename);
  const deadline = Date.now() + walStartupDeadlineMs;
  db.pragma(`busy_timeout = ${walProbeTimeoutMs}`);
  for (;;) {
    try {
      db.pragma('journal_mode = WAL');
      break;
    } catch (error) {
      const remaining = deadline - Date.now();
      if ((error as { code?: string }).code !== 'SQLITE_BUSY' || remaining <= 0) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(50, remaining));
    }
  }
  db.pragma('busy_timeout = 10000');
  db.pragma('foreign_keys = ON');
  return db;
}
