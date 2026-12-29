-- a character or prop whose slug left the approved bible; stale_at alone means "in the bible, needs regeneration"
ALTER TABLE characters ADD COLUMN retired_at TEXT;
UPDATE characters SET retired_at = coalesce(stale_at, updated_at)
WHERE EXISTS (SELECT 1 FROM documents d WHERE d.project_id = characters.project_id AND d.kind = 'bible' AND d.status = 'approved')
  AND NOT EXISTS (
    SELECT 1 FROM documents d, json_each(d.content_json, '$.characters') j
    WHERE d.project_id = characters.project_id AND d.kind = 'bible' AND d.status = 'approved'
      AND json_extract(j.value, '$.slug') = characters.slug
  )
  AND NOT EXISTS (
    SELECT 1 FROM documents d, json_each(d.content_json, '$.props') j
    WHERE d.project_id = characters.project_id AND d.kind = 'bible' AND d.status = 'approved'
      AND json_extract(j.value, '$.slug') = characters.slug
  );
