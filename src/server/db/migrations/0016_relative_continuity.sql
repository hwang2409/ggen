-- "Add after" wrote "Continues from shot NN." as text, so a renumber pointed it at the wrong shot (even at itself).
-- it always meant the shot before; say that, in every shot row and every shot-list version, so the prompt names the right shot.

-- the frames were made from the same intent; their fingerprints would count the reworded note, so drop them (as 0015 did)
UPDATE assets SET metadata_json = json_remove(metadata_json, '$.shotFingerprint')
WHERE kind IN ('keyframe', 'clip') AND json_valid(metadata_json) AND json_extract(metadata_json, '$.shotFingerprint') IS NOT NULL
  AND shot_id IN (SELECT id FROM shots WHERE json_valid(content_json) AND (json_extract(content_json, '$.continuityNotes') GLOB 'Continues from shot [0-9][0-9].'
    OR json_extract(content_json, '$.continuityNotes') GLOB 'Continues from shot [0-9][0-9][0-9].'));

UPDATE shots SET content_json = json_set(content_json, '$.continuityNotes', 'Continues from the previous shot.')
WHERE json_valid(content_json) AND (json_extract(content_json, '$.continuityNotes') GLOB 'Continues from shot [0-9][0-9].'
  OR json_extract(content_json, '$.continuityNotes') GLOB 'Continues from shot [0-9][0-9][0-9].');

UPDATE documents SET content_json = json_set(content_json, '$.shots', json((
  SELECT json_group_array(json(CASE WHEN json_extract(j.value, '$.continuityNotes') GLOB 'Continues from shot [0-9][0-9].'
      OR json_extract(j.value, '$.continuityNotes') GLOB 'Continues from shot [0-9][0-9][0-9].'
    THEN json_set(j.value, '$.continuityNotes', 'Continues from the previous shot.') ELSE j.value END) ORDER BY j.key)
  FROM json_each(documents.content_json, '$.shots') j
)))
WHERE kind = 'shot_list' AND json_valid(content_json) AND json_type(content_json, '$.shots') = 'array'
  AND EXISTS (SELECT 1 FROM json_each(documents.content_json, '$.shots') j
    WHERE json_extract(j.value, '$.continuityNotes') GLOB 'Continues from shot [0-9][0-9].' OR json_extract(j.value, '$.continuityNotes') GLOB 'Continues from shot [0-9][0-9][0-9].');
