ALTER TABLE generation_attempts ADD COLUMN submitted_json TEXT;
ALTER TABLE spend_entries ADD COLUMN kind TEXT;
ALTER TABLE spend_entries ADD COLUMN repair INTEGER NOT NULL DEFAULT 0;
