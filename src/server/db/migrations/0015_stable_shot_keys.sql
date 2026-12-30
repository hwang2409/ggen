ALTER TABLE shots ADD COLUMN shot_key TEXT;
UPDATE shots SET shot_key = id WHERE shot_key IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS shots_project_shot_key ON shots(project_id, shot_key);
