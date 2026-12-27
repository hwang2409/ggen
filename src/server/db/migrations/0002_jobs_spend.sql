ALTER TABLE spend_entries ADD COLUMN reservation_id TEXT;
ALTER TABLE spend_entries ADD COLUMN reason TEXT;
ALTER TABLE settings ADD COLUMN paid_disabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN provider_result_json TEXT;

CREATE INDEX IF NOT EXISTS spend_entries_reservation_idx ON spend_entries(reservation_id, state);
CREATE INDEX IF NOT EXISTS spend_entries_job_idx ON spend_entries(job_id, created_at);
CREATE INDEX IF NOT EXISTS jobs_queue_idx ON jobs(status, created_at);
