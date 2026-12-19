-- Additive upgrade from v2.0.0. The updater runs this once as a single D1 batch.

ALTER TABLE storage_objects ADD COLUMN storage_class TEXT NOT NULL DEFAULT 'Standard' CHECK (storage_class IN ('Standard', 'InfrequentAccess'));
ALTER TABLE storage_objects ADD COLUMN class_changed_at INTEGER;
ALTER TABLE storage_objects ADD COLUMN class_play_snapshot INTEGER;
CREATE INDEX IF NOT EXISTS idx_storage_objects_class ON storage_objects(storage_class) WHERE storage_class <> 'Standard';
