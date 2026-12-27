ALTER TABLE spend_entries ADD COLUMN reservation_id TEXT;
ALTER TABLE spend_entries ADD COLUMN reason TEXT;
ALTER TABLE jobs ADD COLUMN cancel_requested_at TEXT;
ALTER TABLE settings ADD COLUMN paid_disabled INTEGER NOT NULL DEFAULT 0;

CREATE TABLE generation_attempts (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  item_key TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  reservation_id TEXT NOT NULL UNIQUE REFERENCES spend_entries(id),
  state TEXT NOT NULL CHECK(state IN ('reserved','submitting','submitted','collected','settled','released','ambiguous','failed')),
  provider TEXT NOT NULL,
  provider_request_id TEXT,
  result_json TEXT,
  error_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(job_id, item_key, attempt)
);

CREATE INDEX spend_entries_reservation_idx ON spend_entries(reservation_id, state);
CREATE INDEX spend_entries_job_idx ON spend_entries(job_id, created_at);
CREATE INDEX jobs_queue_idx ON jobs(status, created_at);
CREATE INDEX generation_attempts_job_state_idx ON generation_attempts(job_id, state, item_key);
CREATE UNIQUE INDEX generation_attempts_provider_request_idx ON generation_attempts(provider, provider_request_id) WHERE provider_request_id IS NOT NULL;
