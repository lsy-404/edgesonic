-- Reads of Infrequent Access objects decide promotion.
ALTER TABLE storage_objects ADD COLUMN ia_reads INTEGER NOT NULL DEFAULT 0;
ALTER TABLE storage_objects ADD COLUMN ia_last_read_at INTEGER;
