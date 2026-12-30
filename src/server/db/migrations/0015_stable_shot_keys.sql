-- a shot's identity is its key, not its ordinal; the ordinal becomes its position, 1..N without gaps
ALTER TABLE shots ADD COLUMN shot_key TEXT;
UPDATE shots SET shot_key = id WHERE shot_key IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS shots_project_shot_key ON shots(project_id, shot_key);

-- the approved shot list names each listed row by its key, at its position (rows matched it by ordinal until now)
UPDATE documents SET content_json = json_set(content_json, '$.shots', json((
  SELECT json_group_array(json(shot) ORDER BY position) FROM (
    SELECT j.key AS position, CASE WHEN s.shot_key IS NULL THEN json_set(j.value, '$.ordinal', j.key + 1)
      ELSE json_set(j.value, '$.shotKey', s.shot_key, '$.ordinal', j.key + 1) END AS shot
    FROM json_each(documents.content_json, '$.shots') j
    LEFT JOIN shots s ON s.project_id = documents.project_id AND s.retired_at IS NULL AND s.ordinal = json_extract(j.value, '$.ordinal')
  )
)))
WHERE kind = 'shot_list' AND status = 'approved' AND json_valid(content_json);

WITH ranked AS MATERIALIZED (
  SELECT id, row_number() OVER (PARTITION BY project_id ORDER BY ordinal) AS position FROM shots WHERE retired_at IS NULL
)
UPDATE shots SET ordinal = (SELECT position FROM ranked WHERE ranked.id = shots.id),
  content_json = CASE WHEN json_valid(content_json) AND json_type(content_json, '$.ordinal') IS NOT NULL
    THEN json_set(content_json, '$.ordinal', (SELECT position FROM ranked WHERE ranked.id = shots.id), '$.shotKey', shot_key) ELSE content_json END
WHERE retired_at IS NULL;

-- the frames' fingerprints counted the ordinal, which is now only a position; approval staleness already covers every
-- content change since they were made, so a current frame stays current
UPDATE assets SET metadata_json = json_remove(metadata_json, '$.shotFingerprint')
WHERE kind IN ('keyframe', 'clip') AND json_valid(metadata_json) AND json_extract(metadata_json, '$.shotFingerprint') IS NOT NULL;
