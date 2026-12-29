-- when the user last cleared the paid pause (settings.paid_disabled); NULL until the first resume
ALTER TABLE settings ADD COLUMN paid_resumed_at TEXT;
