CREATE TABLE concepts (
  id TEXT PRIMARY KEY,
  logline TEXT NOT NULL,
  tropes_json TEXT NOT NULL DEFAULT '[]',
  hook_sentence TEXT,
  cast_count INTEGER,
  location_count INTEGER,
  target_seconds INTEGER NOT NULL DEFAULT 45,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'promoted')),
  promoted_project_id TEXT UNIQUE REFERENCES projects(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (cast_count IS NULL OR cast_count BETWEEN 1 AND 30),
  CHECK (location_count IS NULL OR location_count BETWEEN 1 AND 50),
  CHECK (target_seconds BETWEEN 12 AND 60),
  CHECK ((status = 'promoted') = (promoted_project_id IS NOT NULL))
);
CREATE INDEX concepts_status_updated ON concepts(status, updated_at DESC);
