-- The end frame version the user chose not to use: it stops waiting for review, and a newer version waits again.
ALTER TABLE shots ADD COLUMN dismissed_end_keyframe_asset_id TEXT;
