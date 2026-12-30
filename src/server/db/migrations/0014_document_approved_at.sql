-- when a version was last approved; it stays after a newer version replaces it, so history reads "approved, replaced by v2"
ALTER TABLE documents ADD COLUMN approved_at TEXT;
UPDATE documents SET approved_at = updated_at WHERE status = 'approved';
