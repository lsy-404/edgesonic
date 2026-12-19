-- Additive upgrade from v1.4.4. The updater runs this once as a single D1 batch.

-- New tables
CREATE TABLE IF NOT EXISTS offline_owners ( username TEXT PRIMARY KEY NOT NULL REFERENCES users(username) ON DELETE CASCADE, id TEXT NOT NULL UNIQUE );
CREATE TABLE IF NOT EXISTS oidc_identities ( issuer TEXT NOT NULL, subject TEXT NOT NULL, username TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()), last_login_at INTEGER NOT NULL DEFAULT (unixepoch()), PRIMARY KEY (issuer, subject), FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE );
CREATE TABLE IF NOT EXISTS album_display_groups ( id TEXT PRIMARY KEY, display_name TEXT NOT NULL, sort_name TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()) );
CREATE TABLE IF NOT EXISTS album_display_group_members ( group_id TEXT NOT NULL, album_id TEXT NOT NULL UNIQUE, sort_order INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (group_id, album_id), FOREIGN KEY (group_id) REFERENCES album_display_groups(id) ON DELETE CASCADE, FOREIGN KEY (album_id) REFERENCES albums(id) ON DELETE CASCADE );
CREATE TABLE IF NOT EXISTS storage_objects ( id TEXT PRIMARY KEY, physical_key TEXT NOT NULL UNIQUE, legacy_key TEXT UNIQUE, suffix TEXT NOT NULL, content_type TEXT, size INTEGER NOT NULL DEFAULT 0, etag TEXT, last_modified INTEGER, created_at INTEGER DEFAULT (unixepoch()), updated_at INTEGER DEFAULT (unixepoch()) );
CREATE TABLE IF NOT EXISTS storage_entries ( id TEXT PRIMARY KEY, source_id TEXT NOT NULL, parent_id TEXT, path TEXT NOT NULL, display_name TEXT NOT NULL CHECK (length(display_name) > 0 AND instr(display_name, '/') = 0), kind TEXT NOT NULL CHECK (kind IN ('folder', 'file')), object_id TEXT, instance_id TEXT, companion_of TEXT, created_at INTEGER DEFAULT (unixepoch()), updated_at INTEGER DEFAULT (unixepoch()), CHECK ((kind = 'folder' AND object_id IS NULL) OR (kind = 'file' AND object_id IS NOT NULL)), FOREIGN KEY (source_id) REFERENCES storage_sources(id) ON DELETE CASCADE, FOREIGN KEY (parent_id) REFERENCES storage_entries(id) ON DELETE CASCADE, FOREIGN KEY (object_id) REFERENCES storage_objects(id) ON DELETE RESTRICT, FOREIGN KEY (instance_id) REFERENCES song_instances(id) ON DELETE SET NULL, FOREIGN KEY (companion_of) REFERENCES storage_entries(id) ON DELETE SET NULL );
CREATE TABLE IF NOT EXISTS videos ( id TEXT PRIMARY KEY, provider TEXT NOT NULL CHECK (provider IN ('file', 'youtube', 'bilibili')), title TEXT NOT NULL, duration INTEGER, width INTEGER, height INTEGER, suffix TEXT, content_type TEXT, size INTEGER, source_id TEXT REFERENCES storage_sources(id) ON DELETE CASCADE, storage_entry_id TEXT UNIQUE REFERENCES storage_entries(id) ON DELETE CASCADE, storage_uri TEXT, external_url TEXT, revision TEXT NOT NULL DEFAULT '', missing INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()), CHECK ((provider = 'file' AND source_id IS NOT NULL AND storage_uri IS NOT NULL AND external_url IS NULL) OR (provider IN ('youtube', 'bilibili') AND source_id IS NULL AND storage_uri IS NULL AND external_url IS NOT NULL)) );
CREATE TABLE IF NOT EXISTS video_audio_links ( video_id TEXT NOT NULL, audio_id TEXT NOT NULL, offset_ms INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()), PRIMARY KEY (video_id, audio_id), FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE CASCADE, FOREIGN KEY (audio_id) REFERENCES song_masters(id) ON DELETE CASCADE ) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS r2_trash_items ( id TEXT PRIMARY KEY, root_entry_id TEXT REFERENCES storage_entries(id) ON DELETE SET NULL, original_path TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('file', 'folder')), file_count INTEGER NOT NULL, deleted_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'trashed' CHECK (state IN ('trashed', 'restoring', 'purging')) );
CREATE TABLE IF NOT EXISTS r2_trash_visible_media ( kind TEXT NOT NULL CHECK (kind IN ('audio', 'video')), id TEXT NOT NULL, PRIMARY KEY (kind, id) ) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS r2_trash_objects ( physical_key TEXT PRIMARY KEY, object_id TEXT REFERENCES storage_objects(id) ON DELETE RESTRICT, trash_id TEXT NOT NULL REFERENCES r2_trash_items(id) ON DELETE RESTRICT );
CREATE TABLE IF NOT EXISTS listening_history_settings ( username TEXT PRIMARY KEY REFERENCES users(username) ON DELETE CASCADE, enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)), revision INTEGER NOT NULL DEFAULT 0 );
CREATE TABLE IF NOT EXISTS listening_history_events ( id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE, song_id TEXT REFERENCES song_masters(id) ON DELETE SET NULL, played_at INTEGER NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL, album TEXT NOT NULL );
CREATE TABLE IF NOT EXISTS smart_playlists ( id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE, name TEXT NOT NULL, rules TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()) );
CREATE TABLE IF NOT EXISTS storage_scan_runs ( source_id TEXT PRIMARY KEY REFERENCES storage_sources(id) ON DELETE CASCADE, job_id TEXT NOT NULL UNIQUE REFERENCES scan_jobs(id) ON DELETE CASCADE, source_type TEXT NOT NULL CHECK (source_type IN ('r2', 's3')), source_config TEXT NOT NULL, etag_check INTEGER NOT NULL DEFAULT 1, dispatch_metadata INTEGER NOT NULL DEFAULT 0, phase TEXT NOT NULL DEFAULT 'listing' CHECK (phase IN ('listing', 'audio', 'videos', 'cleanup')), cursor TEXT, initial_audio_rowid INTEGER NOT NULL DEFAULT 0, initial_video_rowid INTEGER, listing_had_items INTEGER NOT NULL DEFAULT 0, lease_token TEXT, lease_until INTEGER NOT NULL DEFAULT 0, available_at INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, error_message TEXT );
CREATE TABLE IF NOT EXISTS storage_scan_seen ( job_id TEXT NOT NULL REFERENCES storage_scan_runs(job_id) ON DELETE CASCADE, storage_uri TEXT NOT NULL, PRIMARY KEY (job_id, storage_uri) ) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS library_stats_cache ( id INTEGER PRIMARY KEY CHECK (id = 1), artists INTEGER NOT NULL DEFAULT 0, albums INTEGER NOT NULL DEFAULT 0, songs INTEGER NOT NULL DEFAULT 0, updated_at INTEGER, dirty INTEGER NOT NULL DEFAULT 1 CHECK (dirty IN (0, 1)) );

-- Columns read before any runtime self-heal runs (sessions on every authenticated request)
ALTER TABLE sessions ADD COLUMN auth_source TEXT NOT NULL DEFAULT 'local' CHECK (auth_source IN ('local', 'sso'));
ALTER TABLE sessions ADD COLUMN sso_refresh_token TEXT;
ALTER TABLE sessions ADD COLUMN sso_id_token TEXT;
ALTER TABLE sessions ADD COLUMN sso_token_expires_at INTEGER;
ALTER TABLE sessions ADD COLUMN sso_refresh_expires_at INTEGER;
ALTER TABLE sessions ADD COLUMN sso_issuer TEXT;
ALTER TABLE sessions ADD COLUMN sso_client_id TEXT;
ALTER TABLE sessions ADD COLUMN sso_dpop_key TEXT;
ALTER TABLE song_instances ADD COLUMN storage_object_id TEXT REFERENCES storage_objects(id);

-- New indexes (after the columns they reference)
CREATE INDEX IF NOT EXISTS idx_oidc_identities_username ON oidc_identities(username);
CREATE INDEX IF NOT EXISTS idx_artists_sort_name_id ON artists(sort_name, id);
CREATE INDEX IF NOT EXISTS idx_albums_created ON albums(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_albums_sort_name_id ON albums(sort_name, id);
CREATE INDEX IF NOT EXISTS idx_album_display_group_members_order ON album_display_group_members(group_id, sort_order, album_id);
CREATE INDEX IF NOT EXISTS idx_songmasters_album_artist ON song_masters(album_artist_id);
CREATE INDEX IF NOT EXISTS idx_songmasters_sort_title_id ON song_masters(sort_title, id);
CREATE INDEX IF NOT EXISTS idx_songmasters_created_id ON song_masters(created_at, id);
CREATE INDEX IF NOT EXISTS idx_instances_playable_master ON song_instances(master_id) WHERE missing = 0;
CREATE INDEX IF NOT EXISTS idx_instances_storage_object ON song_instances(storage_object_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_storage_entries_parent_name ON storage_entries(source_id, COALESCE(parent_id, ''), display_name);
CREATE UNIQUE INDEX IF NOT EXISTS idx_storage_entries_source_path ON storage_entries(source_id, path);
CREATE UNIQUE INDEX IF NOT EXISTS idx_storage_objects_legacy_key ON storage_objects(legacy_key) WHERE legacy_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_storage_entries_parent ON storage_entries(parent_id);
CREATE INDEX IF NOT EXISTS idx_storage_entries_object ON storage_entries(object_id);
CREATE INDEX IF NOT EXISTS idx_storage_entries_instance ON storage_entries(instance_id);
CREATE INDEX IF NOT EXISTS idx_storage_entries_companion ON storage_entries(companion_of) WHERE companion_of IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_videos_storage_uri ON videos(source_id, storage_uri) WHERE storage_uri IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_videos_external_url ON videos(provider, external_url) WHERE external_url IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_videos_title ON videos(title);
CREATE INDEX IF NOT EXISTS idx_video_audio_links_audio ON video_audio_links(audio_id, video_id);
CREATE INDEX IF NOT EXISTS idx_r2_trash_items_deleted ON r2_trash_items (deleted_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_r2_trash_items_root ON r2_trash_items (root_entry_id);
CREATE INDEX IF NOT EXISTS idx_r2_trash_objects_item ON r2_trash_objects (trash_id, physical_key);
CREATE INDEX IF NOT EXISTS idx_r2_trash_objects_object ON r2_trash_objects (object_id);
CREATE INDEX IF NOT EXISTS idx_instances_storage_uri ON song_instances (storage_uri);
CREATE INDEX IF NOT EXISTS idx_annotations_item ON annotations(item_type, item_id);
CREATE INDEX IF NOT EXISTS idx_listening_history_user_time ON listening_history_events(username, played_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_listening_history_song ON listening_history_events(song_id);
CREATE INDEX IF NOT EXISTS idx_smart_playlists_owner ON smart_playlists(owner, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_playlist_songs_master ON playlist_songs(song_master_id);
CREATE INDEX IF NOT EXISTS idx_transcode_jobs_instance ON transcode_jobs(instance_id);
CREATE INDEX IF NOT EXISTS idx_transcode_jobs_output ON transcode_jobs(output_instance_id) WHERE output_instance_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bookmarks_song ON bookmarks(song_master_id);
CREATE INDEX IF NOT EXISTS idx_storage_scan_ready ON storage_scan_runs(available_at, job_id);
CREATE INDEX IF NOT EXISTS idx_instances_scan_uri ON song_instances(source_id, storage_uri);
CREATE INDEX IF NOT EXISTS idx_work_status_type_error_heartbeat ON work_queue(status, task_type, error_message, heartbeat_at);

-- Seed rows
INSERT OR IGNORE INTO features (key, value, description) VALUES ('mcp_enabled', 0, 'Enable authenticated MCP library management');
INSERT OR IGNORE INTO feature_strings (key, value, description) VALUES ('media_container_budget_hours', '0', 'Media container runtime budget per billing cycle (hours, 0 disables)');
INSERT OR IGNORE INTO feature_strings (key, value, description) VALUES ('media_container_billing_day', '1', 'Media container billing cycle start day (UTC, 1–28)');
INSERT OR IGNORE INTO library_stats_cache (id, artists, albums, songs, updated_at, dirty) VALUES (1, 0, 0, 0, NULL, 1);

-- Identity authority cache, upload recovery and genre lookups
CREATE TABLE IF NOT EXISTS access_authority ( subject TEXT PRIMARY KEY, allowed INTEGER NOT NULL, service_identity TEXT, expires_at INTEGER, event_ts INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL );
CREATE TABLE IF NOT EXISTS identity_event_jti ( jti TEXT PRIMARY KEY, seen_at INTEGER NOT NULL );
CREATE INDEX IF NOT EXISTS idx_identity_event_jti_seen ON identity_event_jti(seen_at);
CREATE INDEX IF NOT EXISTS idx_si_upload_recovery ON song_instances(created_at) WHERE tag_scanned = 0 AND missing = 0 AND source_type = 'original';
CREATE INDEX IF NOT EXISTS idx_songmasters_genre_key ON song_masters(LOWER(TRIM(genre)));
CREATE INDEX IF NOT EXISTS idx_albums_genre_key ON albums(LOWER(TRIM(genre)));

-- Triggers
CREATE TRIGGER IF NOT EXISTS trg_album_delete_invalidates_display_group
BEFORE DELETE ON albums
WHEN EXISTS (
  SELECT 1 FROM album_display_group_members WHERE album_id = OLD.id
)
BEGIN
  DELETE FROM album_display_group_members
  WHERE group_id IN (
    SELECT group_id FROM album_display_group_members WHERE album_id = OLD.id
  ) AND album_id != OLD.id;
  DELETE FROM album_display_groups
  WHERE id IN (
    SELECT group_id FROM album_display_group_members WHERE album_id = OLD.id
  );
  DELETE FROM album_display_group_members WHERE album_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS library_stats_dirty_song_master_insert
AFTER INSERT ON song_masters BEGIN
  UPDATE library_stats_cache SET dirty = 1 WHERE id = 1 AND dirty = 0;
END;
CREATE TRIGGER IF NOT EXISTS library_stats_dirty_song_master_delete
AFTER DELETE ON song_masters BEGIN
  UPDATE library_stats_cache SET dirty = 1 WHERE id = 1 AND dirty = 0;
END;
CREATE TRIGGER IF NOT EXISTS library_stats_dirty_song_master_links
AFTER UPDATE OF id, artist_id, album_artist_id, album_id ON song_masters
WHEN OLD.id IS NOT NEW.id OR OLD.artist_id IS NOT NEW.artist_id
  OR OLD.album_artist_id IS NOT NEW.album_artist_id OR OLD.album_id IS NOT NEW.album_id BEGIN
  UPDATE library_stats_cache SET dirty = 1 WHERE id = 1 AND dirty = 0;
END;
CREATE TRIGGER IF NOT EXISTS library_stats_dirty_instance_insert
AFTER INSERT ON song_instances WHEN NEW.missing = 0 BEGIN
  UPDATE library_stats_cache SET dirty = 1 WHERE id = 1 AND dirty = 0;
END;
CREATE TRIGGER IF NOT EXISTS library_stats_dirty_instance_delete
AFTER DELETE ON song_instances WHEN OLD.missing = 0 BEGIN
  UPDATE library_stats_cache SET dirty = 1 WHERE id = 1 AND dirty = 0;
END;
CREATE TRIGGER IF NOT EXISTS library_stats_dirty_instance_links
AFTER UPDATE OF master_id, missing ON song_instances
WHEN OLD.master_id IS NOT NEW.master_id OR OLD.missing IS NOT NEW.missing BEGIN
  UPDATE library_stats_cache SET dirty = 1 WHERE id = 1 AND dirty = 0
    AND (OLD.missing = 0 OR NEW.missing = 0);
END;
CREATE TRIGGER IF NOT EXISTS library_stats_dirty_song_artist_insert
AFTER INSERT ON song_artists BEGIN
  UPDATE library_stats_cache SET dirty = 1 WHERE id = 1 AND dirty = 0;
END;
CREATE TRIGGER IF NOT EXISTS library_stats_dirty_song_artist_delete
AFTER DELETE ON song_artists BEGIN
  UPDATE library_stats_cache SET dirty = 1 WHERE id = 1 AND dirty = 0;
END;
CREATE TRIGGER IF NOT EXISTS library_stats_dirty_song_artist_links
AFTER UPDATE OF song_id, artist_id ON song_artists
WHEN OLD.song_id IS NOT NEW.song_id OR OLD.artist_id IS NOT NEW.artist_id BEGIN
  UPDATE library_stats_cache SET dirty = 1 WHERE id = 1 AND dirty = 0;
END;
CREATE TRIGGER IF NOT EXISTS library_stats_dirty_artist_insert
AFTER INSERT ON artists BEGIN
  UPDATE library_stats_cache SET dirty = 1 WHERE id = 1 AND dirty = 0;
END;
CREATE TRIGGER IF NOT EXISTS library_stats_dirty_artist_delete
AFTER DELETE ON artists BEGIN
  UPDATE library_stats_cache SET dirty = 1 WHERE id = 1 AND dirty = 0;
END;
CREATE TRIGGER IF NOT EXISTS library_stats_dirty_artist_id
AFTER UPDATE OF id ON artists WHEN OLD.id IS NOT NEW.id BEGIN
  UPDATE library_stats_cache SET dirty = 1 WHERE id = 1 AND dirty = 0;
END;
CREATE TRIGGER IF NOT EXISTS library_stats_dirty_album_insert
AFTER INSERT ON albums BEGIN
  UPDATE library_stats_cache SET dirty = 1 WHERE id = 1 AND dirty = 0;
END;
CREATE TRIGGER IF NOT EXISTS library_stats_dirty_album_delete
AFTER DELETE ON albums BEGIN
  UPDATE library_stats_cache SET dirty = 1 WHERE id = 1 AND dirty = 0;
END;
CREATE TRIGGER IF NOT EXISTS library_stats_dirty_album_id
AFTER UPDATE OF id ON albums WHEN OLD.id IS NOT NEW.id BEGIN
  UPDATE library_stats_cache SET dirty = 1 WHERE id = 1 AND dirty = 0;
END;
