-- Additive upgrade from v2.1.0. The updater runs this once as a single D1 batch.
-- Upgraded databases keep the unused storage_objects.class_play_snapshot column because patches cannot remove columns.

ALTER TABLE storage_objects ADD COLUMN ia_reads INTEGER NOT NULL DEFAULT 0;
ALTER TABLE storage_objects ADD COLUMN ia_last_read_at INTEGER;
