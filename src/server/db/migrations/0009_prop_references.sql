ALTER TABLE characters ADD COLUMN kind TEXT NOT NULL DEFAULT 'character'
  CHECK (kind IN ('character', 'prop'));
