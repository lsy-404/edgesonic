CREATE INDEX IF NOT EXISTS idx_si_upload_recovery
  ON song_instances(created_at)
  WHERE tag_scanned = 0 AND missing = 0 AND source_type = 'original';
