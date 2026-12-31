-- An end keyframe is its own asset kind with its own approval pointer; existing shots have none.
ALTER TABLE shots ADD COLUMN approved_end_keyframe_asset_id TEXT;
