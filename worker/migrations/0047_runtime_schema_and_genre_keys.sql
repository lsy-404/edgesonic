-- Object scan state, listening history and the genre lookup keys used by similar-song candidates.
CREATE TABLE IF NOT EXISTS storage_scan_runs (
  source_id TEXT PRIMARY KEY REFERENCES storage_sources(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL UNIQUE REFERENCES scan_jobs(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL CHECK (source_type IN ('r2', 's3')),
  source_config TEXT NOT NULL,
  etag_check INTEGER NOT NULL DEFAULT 1,
  dispatch_metadata INTEGER NOT NULL DEFAULT 0,
  phase TEXT NOT NULL DEFAULT 'listing'
    CHECK (phase IN ('listing', 'audio', 'videos', 'cleanup')),
  cursor TEXT,
  initial_audio_rowid INTEGER NOT NULL DEFAULT 0,
  initial_video_rowid INTEGER,
  listing_had_items INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  available_at INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  error_message TEXT
);
CREATE INDEX IF NOT EXISTS idx_storage_scan_ready ON storage_scan_runs(available_at, job_id);
CREATE TABLE IF NOT EXISTS storage_scan_seen (
  job_id TEXT NOT NULL REFERENCES storage_scan_runs(job_id) ON DELETE CASCADE,
  storage_uri TEXT NOT NULL,
  PRIMARY KEY (job_id, storage_uri)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_instances_scan_uri ON song_instances(source_id, storage_uri);

CREATE TABLE IF NOT EXISTS listening_history_settings (
  username TEXT PRIMARY KEY REFERENCES users(username) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS listening_history_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  song_id TEXT REFERENCES song_masters(id) ON DELETE SET NULL,
  played_at INTEGER NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  album TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_listening_history_user_time ON listening_history_events(username, played_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_listening_history_song ON listening_history_events(song_id);

CREATE INDEX IF NOT EXISTS idx_songmasters_genre_key ON song_masters(LOWER(TRIM(genre)));
CREATE INDEX IF NOT EXISTS idx_albums_genre_key ON albums(LOWER(TRIM(genre)));
