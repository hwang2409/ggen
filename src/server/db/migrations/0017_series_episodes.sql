CREATE TABLE episodes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  number INTEGER NOT NULL CHECK (number >= 1),
  memory_digest TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, number)
);

-- every existing project becomes a series with episode 1; a v4 uuid so zod 4 uuid() accepts it
INSERT INTO episodes (id, project_id, number, created_at, updated_at)
SELECT
  lower(
    hex(randomblob(4)) || '-' ||
    hex(randomblob(2)) || '-' ||
    '4' || substr(hex(randomblob(2)), 2) || '-' ||
    substr('89ab', (random() & 3) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' ||
    hex(randomblob(6))
  ),
  p.id, 1, p.created_at, p.updated_at
FROM projects p
WHERE NOT EXISTS (SELECT 1 FROM episodes e WHERE e.project_id = p.id);

ALTER TABLE documents ADD COLUMN episode_id TEXT REFERENCES episodes(id);
UPDATE documents
SET episode_id = (SELECT id FROM episodes e WHERE e.project_id = documents.project_id AND e.number = 1)
WHERE episode_id IS NULL AND kind != 'bible';

ALTER TABLE shots ADD COLUMN episode_id TEXT REFERENCES episodes(id);
UPDATE shots
SET episode_id = (SELECT id FROM episodes e WHERE e.project_id = shots.project_id AND e.number = 1)
WHERE episode_id IS NULL;
CREATE INDEX shots_episode ON shots(episode_id, ordinal);

ALTER TABLE assets ADD COLUMN episode_id TEXT REFERENCES episodes(id);
UPDATE assets
SET episode_id = (SELECT id FROM episodes e WHERE e.project_id = assets.project_id AND e.number = 1)
WHERE episode_id IS NULL AND kind IN ('episode', 'subtitle');

ALTER TABLE jobs ADD COLUMN episode_id TEXT REFERENCES episodes(id);
UPDATE jobs
SET episode_id = (SELECT id FROM episodes e WHERE e.project_id = jobs.project_id AND e.number = 1)
WHERE episode_id IS NULL
  AND (
    type = 'assemble'
    OR (
      type = 'pipeline'
      AND json_valid(input_json)
      AND json_extract(input_json, '$.action') IN ('script', 'shot-list', 'captions', 'keyframes', 'clips')
    )
  );
