-- a shot whose ordinal left the approved shot list; stale_at alone means "in the list, needs regeneration"
ALTER TABLE shots ADD COLUMN retired_at TEXT;
UPDATE shots SET retired_at = coalesce(stale_at, updated_at)
WHERE EXISTS (SELECT 1 FROM documents d WHERE d.project_id = shots.project_id AND d.kind = 'shot_list' AND d.status = 'approved')
  AND NOT EXISTS (
    SELECT 1 FROM documents d, json_each(d.content_json, '$.shots') j
    WHERE d.project_id = shots.project_id AND d.kind = 'shot_list' AND d.status = 'approved'
      AND json_extract(j.value, '$.ordinal') = shots.ordinal
  );
