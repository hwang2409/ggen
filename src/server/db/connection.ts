import Database from 'better-sqlite3';
import fs from 'node:fs'; import path from 'node:path';
export function openDatabase(filename=process.env.GGEN_DB_PATH ?? 'var/ggen.sqlite') { if(filename!==':memory:') fs.mkdirSync(path.dirname(filename),{recursive:true}); const db=new Database(filename); db.pragma('journal_mode = WAL'); db.pragma('foreign_keys = ON'); return db; }
