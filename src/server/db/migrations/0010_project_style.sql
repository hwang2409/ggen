ALTER TABLE projects ADD COLUMN style_mode TEXT NOT NULL DEFAULT 'photoreal' CHECK (style_mode IN ('anime', 'photoreal'));
ALTER TABLE projects ADD COLUMN style_reference TEXT NULL;
