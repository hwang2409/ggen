ALTER TABLE projects ADD COLUMN is_sample INTEGER NOT NULL DEFAULT 0 CHECK (is_sample IN (0, 1));
CREATE INDEX projects_sample ON projects(is_sample);
