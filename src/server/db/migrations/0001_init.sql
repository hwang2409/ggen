CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  logline TEXT NOT NULL,
  genre TEXT,
  tropes_json TEXT NOT NULL DEFAULT '[]',
  provider_mode TEXT NOT NULL,
  target_seconds INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  kind TEXT NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL,
  content_json TEXT NOT NULL,
  source_document_id TEXT REFERENCES documents(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, kind, version)
);

CREATE TABLE IF NOT EXISTS characters (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description_json TEXT NOT NULL,
  approved_asset_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS shots (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  ordinal INTEGER NOT NULL,
  duration_seconds REAL NOT NULL,
  content_json TEXT NOT NULL,
  approved_keyframe_asset_id TEXT,
  approved_clip_asset_id TEXT,
  stale_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  character_id TEXT REFERENCES characters(id),
  shot_id TEXT REFERENCES shots(id),
  kind TEXT NOT NULL,
  version INTEGER NOT NULL,
  provider TEXT NOT NULL,
  model TEXT,
  local_path TEXT NOT NULL,
  source_url TEXT,
  mime_type TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  duration_seconds REAL,
  prompt TEXT,
  seed INTEGER,
  cost_usd_micros INTEGER NOT NULL,
  metadata_json TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS assets_version_identity
  ON assets(project_id, kind, coalesce(character_id, ''), coalesce(shot_id, ''), version);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  type TEXT NOT NULL,
  provider TEXT NOT NULL,
  status TEXT NOT NULL,
  progress_current INTEGER NOT NULL DEFAULT 0,
  progress_total INTEGER NOT NULL DEFAULT 0,
  phase TEXT,
  input_json TEXT,
  result_json TEXT,
  error_json TEXT,
  provider_request_id TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  reserved_usd_micros INTEGER NOT NULL DEFAULT 0,
  heartbeat_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS spend_entries (
  id TEXT PRIMARY KEY,
  job_id TEXT REFERENCES jobs(id),
  state TEXT NOT NULL,
  model TEXT,
  operation TEXT NOT NULL,
  estimated_usd_micros INTEGER NOT NULL,
  actual_usd_micros INTEGER,
  provider_request_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  planned_cap_usd_micros INTEGER NOT NULL,
  hard_cap_usd_micros INTEGER NOT NULL,
  default_provider TEXT NOT NULL,
  default_model TEXT
);
INSERT OR IGNORE INTO settings
  (id, planned_cap_usd_micros, hard_cap_usd_micros, default_provider, default_model)
  VALUES (1, 22000000, 25000000, 'mock', NULL);
