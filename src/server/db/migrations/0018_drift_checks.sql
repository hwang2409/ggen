-- The model check of one asset against its shot (DriftCheck JSON). Written after insert; assets stay immutable otherwise.
ALTER TABLE assets ADD COLUMN drift_check_json TEXT;
