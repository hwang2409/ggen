-- Checks judged before "partly" stopped being a finding hold a `review` verdict whose one finding is that partly action.
-- Under the current judge that output is `matches` with no findings. A stored `review` means no other finding and no
-- `not_shown` (both judge `differs`), so its one action finding came from `partly` unless it is the unchanged `unclear` text.
UPDATE assets
SET drift_check_json = json_set(drift_check_json, '$.verdict', 'matches', '$.findings', json('[]'))
WHERE json_valid(drift_check_json)
  AND json_extract(drift_check_json, '$.state') = 'done'
  AND json_extract(drift_check_json, '$.verdict') = 'review'
  AND json_array_length(drift_check_json, '$.findings') = 1
  AND json_extract(drift_check_json, '$.findings[0].kind') = 'action'
  AND json_extract(drift_check_json, '$.findings[0].text') NOT IN ('The action is not clear in these frames.', 'The setup for the action is not clear in the keyframe.');
