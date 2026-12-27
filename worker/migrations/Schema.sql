-- ============================================================================
-- EdgeSonic Unified Schema v3 (consolidated — single source of truth)
-- ============================================================================
-- Architecture:
--   Auth:   master_password (web login) → sessions (web+Subsonic dual-use)
--           subsonic_credentials (per-user, max 64, for native clients)
--  Storage: D1 logical entries over immutable R2 objects with multi-bitrate versions
--           song_instances tracks source origin + transcoded/cached variants
--  Sources: R2 (primary), WebDAV (external), Subsonic (proxied), URL (direct)
--           R2 acts as transcode cache for WebDAV/Subsonic sources
--
-- This file is the complete, idempotent schema and the single source of
-- truth. All CREATE statements use IF NOT EXISTS and all seeds use
-- INSERT OR IGNORE / INSERT OR REPLACE so re-running on an existing DB is
-- safe. The individual migration files (0001_initial.sql …
-- 0039_clone_id_map.sql) have been removed; their content is folded into
-- this file. Fresh deployments execute this file once; release-specific
-- additive patches, when needed by the in-app updater, live under worker/updates.
-- ============================================================================

-- ============================================================================
-- R2 Storage Convention
-- ============================================================================
-- Native objects use immutable keys under objects/{object_id}.{suffix}.
-- Logical directories, display names and companion relationships live in
-- storage_entries; cache/cover/avatar namespaces remain implementation-owned.
--
-- WebDAV transcode cache:
--  _cache/webdav/{source_hash}/{remote_path_sanitized}/original.{suffix}
--  _cache/webdav/{source_hash}/{remote_path_sanitized}/transcode_{profile}.{suffix}
--
-- Subsonic proxied cache:
--  _cache/subsonic/{source_hash}/{remote_id}/original.{suffix}
--  _cache/subsonic/{source_hash}/{remote_id}/transcode_{profile}.{suffix}
--
-- Uploads (user-uploaded, pending metadata):
--  _uploads/{username}/{timestamp}_{filename}
-- ============================================================================

-- ============================================================================
-- 1. Storage Sources
-- ============================================================================
CREATE TABLE IF NOT EXISTS storage_sources (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('webdav', 'subsonic', 'r2', 'url', 's3')),
  name TEXT NOT NULL DEFAULT '',                     -- human-readable label
  base_url TEXT NOT NULL,
  username TEXT,
  password TEXT,
  password_encrypted TEXT,                           -- AES-256-GCM blob (`v1:<base64url>`) — unused after crypto removal, column kept for compat
  presign_username TEXT,                             -- optional read-only WebDAV account for presign URL (falls back to username if null)
  presign_password TEXT,                             -- paired with presign_username
  root_path TEXT NOT NULL DEFAULT '',                -- path inside the remote; effective URL = base_url + root_path
  region TEXT NOT NULL DEFAULT 'us-east-1',          -- SigV4 region (MinIO: any value; R2: 'auto'; AWS: real region)
  last_sync INTEGER,
  enabled INTEGER DEFAULT 1,
  mode TEXT NOT NULL DEFAULT 'library',              -- 'library' | 'sync_only'
  cache_tier TEXT NOT NULL DEFAULT 'off'             -- R2 hot-cache tier for this source's remote files
    CHECK (cache_tier IN ('off', 'standard', 'extended')),
  created_at INTEGER DEFAULT (unixepoch()),
  updated_at INTEGER DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_sources_enc ON storage_sources (id) WHERE password_encrypted IS NOT NULL;

-- ============================================================================
-- 2. Users (master_password for web login)
-- ============================================================================
CREATE TABLE IF NOT EXISTS users (
  username TEXT PRIMARY KEY,
  master_password TEXT NOT NULL,                     -- SHA-256 hashed, for web login only
  level INTEGER DEFAULT 1 CHECK (level BETWEEN 0 AND 3),
  enabled INTEGER DEFAULT 1,
  avatar_r2_key TEXT,                                -- R2 key for getAvatar (NULL → no avatar)
  nickname TEXT,                                      -- EdgeSonic display name (NULL → fall back to username)
  email TEXT,                                        -- self-service password reset + email registration (NULL → not set)
  email_verified INTEGER NOT NULL DEFAULT 0,          -- informational only, not a login/reset gate
  activation_status TEXT NOT NULL DEFAULT 'permanent', -- 'permanent' | 'active_until' | 'disabled'
  activated_until INTEGER,                           -- unix seconds, meaningful only for 'active_until'
  subsonic_master_password_notice_at INTEGER,       -- one-time web notice after a rejected primary-password client login
  created_at INTEGER DEFAULT (unixepoch()),
  updated_at INTEGER DEFAULT (unixepoch())
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email) WHERE email IS NOT NULL;

CREATE TABLE IF NOT EXISTS offline_owners (
  username TEXT PRIMARY KEY NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  id TEXT NOT NULL UNIQUE
);

-- Invite codes: account activation vouchers redeemable at registration or later.
CREATE TABLE IF NOT EXISTS invite_codes (
  code TEXT PRIMARY KEY,                             -- INV- + 12 base32 chars (ambiguous glyphs excluded)
  kind TEXT NOT NULL CHECK (kind IN ('window', 'duration', 'permanent')),
  window_start INTEGER,                              -- kind=window: fixed activation window start
  window_end INTEGER,                                -- kind=window: fixed activation window end
  duration_days INTEGER,                             -- kind=duration: activation length in days
  max_uses INTEGER NOT NULL DEFAULT 1,
  used_count INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS invite_redemptions (
  code TEXT NOT NULL,
  username TEXT NOT NULL,
  redeemed_at INTEGER NOT NULL,
  PRIMARY KEY (code, username)
);

-- ============================================================================
-- 3. Sessions (web login → temporary session, dual-use as Subsonic password)
-- ============================================================================
-- Created after master_password verification. Session token can also
-- authenticate Subsonic API calls (for in-browser web player streaming).
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,                         -- session token (also valid as Subsonic "password")
  auth_source TEXT NOT NULL DEFAULT 'local' CHECK (auth_source IN ('local', 'sso')),
  user_agent TEXT,                                   -- browser/client info
  ip_address TEXT,                                   -- client IP at creation
  sso_refresh_token TEXT,                             -- encrypted OIDC refresh token
  sso_id_token TEXT,                                  -- encrypted OIDC ID token for RP logout
  sso_token_expires_at INTEGER,
  sso_refresh_expires_at INTEGER,
  sso_issuer TEXT,
  sso_client_id TEXT,
  sso_dpop_key TEXT,                                  -- encrypted DPoP key pair
  expires_at INTEGER NOT NULL,                       -- unix timestamp
  created_at INTEGER DEFAULT (unixepoch()),
  FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token);
CREATE INDEX IF NOT EXISTS idx_sessions_username ON sessions(username);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS oidc_identities (
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  username TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  last_login_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (issuer, subject),
  FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_oidc_identities_username ON oidc_identities(username);


CREATE TABLE IF NOT EXISTS login_rate_limits (
  key TEXT PRIMARY KEY,
  window_started INTEGER NOT NULL,
  failures INTEGER NOT NULL,
  blocked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- ============================================================================
-- 4. Subsonic Credentials (per-user client passwords, max 64)
-- ============================================================================
-- Non-guest users create subsonic passwords for native Subsonic clients.
-- Stored as plaintext (required by Subsonic MD5 token auth protocol).
-- Each user limited to 64 credentials (enforced at application layer).
CREATE TABLE IF NOT EXISTS subsonic_credentials (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  password TEXT NOT NULL,                            -- plaintext (Subsonic protocol requirement)
  label TEXT DEFAULT '',                             -- user label e.g. "My Phone", "Desktop"
  stream_proxy_strategy TEXT NOT NULL DEFAULT 'always', -- 'always'|'never'|'r2_only'|'webdav_only'
  expires_at INTEGER,                                -- activation horizon at issue time; NULL = unbounded
  last_used INTEGER,                                 -- unix timestamp of last auth
  created_at INTEGER DEFAULT (unixepoch()),
  FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_subsonic_cred_user ON subsonic_credentials(username);

-- ==========================================================================
-- 4a. Online User Messages
-- ==========================================================================
CREATE TABLE IF NOT EXISTS user_messages (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('admin', 'system', 'official')),
  kind TEXT NOT NULL CHECK (kind IN ('info', 'notice', 'warning')),
  presentation TEXT NOT NULL CHECK (presentation IN ('inbox', 'modal')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  dedupe_key TEXT,
  translations TEXT,
  read_at INTEGER,
  dismissed_at INTEGER,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_user_messages_user_created ON user_messages(username, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_messages_dedupe ON user_messages(username, dedupe_key) WHERE dedupe_key IS NOT NULL;

-- ============================================================================
-- 5. User Permissions (granular per-level control)
-- ============================================================================
CREATE TABLE IF NOT EXISTS user_permissions (
  level INTEGER NOT NULL CHECK (level BETWEEN 0 AND 3),
  permission TEXT NOT NULL,
  enabled INTEGER DEFAULT 0,
  max_rph INTEGER DEFAULT 0,                         -- max requests per hour (0 = unlimited)
  PRIMARY KEY (level, permission)
);

-- ============================================================================
-- Default permission matrix
-- ----------------------------------------------------------------------------
-- Level 3 (Super Admin): always holds every permission server-side regardless
--   of the rows below (see utils/permissions.ts hasPermission / getEffective
--   Permissions — level 3 short-circuits to true). The rows for level 3 here
--   are kept only for /permissions/list display parity and as a recovery
--   fallback in case the short-circuit is ever removed.
-- Level 2 (Admin): edit-class + baseline read/write. Cannot manage
--   permissions, system settings, Cloudflare integration, or maintenance
--   tooling — those stay super-admin-only.
-- Level 1 (User): playback + download + browse + self annotations + own
--   playlists + sharing + work-pool participation. No edit_tags, no
--   manage_files, no delete, no upload, no user/source management.
-- Level 0 (Guest): web-only playback. stream + browse + search only; no
--   download, no annotations, no playlists, no shares, no credentials, no
--   self-profile edits (avatar/nickname/password blocked server-side).
-- ============================================================================
INSERT OR REPLACE INTO user_permissions (level, permission, enabled, max_rph) VALUES
  -- Level 3 (Super Admin): all permissions (cosmetic — short-circuited at read)
  (3, 'stream',              1, 0),
  (3, 'download',            1, 0),
  (3, 'upload',              1, 0),
  (3, 'delete',              1, 0),
  (3, 'edit_tags',           1, 0),
  (3, 'edit_annotations',    1, 0),
  (3, 'manage_files',        1, 0),
  (3, 'manage_playlists',    1, 0),
  (3, 'manage_radio',        1, 0),
  (3, 'manage_podcasts',     1, 0),
  (3, 'share',               1, 0),
  (3, 'manage_sources',      1, 0),
  (3, 'manage_users',        1, 0),
  (3, 'manage_credentials',  1, 0),
  (3, 'manage_permissions',  1, 0),
  (3, 'manage_settings',     1, 0),
  (3, 'manage_cloudflare',   1, 0),
  (3, 'maintenance_cleanup', 1, 0),
  (3, 'maintenance_reclaim', 1, 0),
  (3, 'maintenance_reset',   1, 0),
  (3, 'participate_work',    1, 0),
  (3, 'dispatch_work',       1, 0),
  (3, 'view_all_users_items',1, 0),
  (3, 'manage_activation',   1, 0),
  (3, 'browse',              1, 0),
  (3, 'search',              1, 0),

  -- Level 2 (Admin): edit-class + baseline read/write
  (2, 'stream',              1, 0),
  (2, 'download',            1, 0),
  (2, 'upload',              1, 0),
  (2, 'delete',              1, 0),
  (2, 'edit_tags',           1, 0),
  (2, 'edit_annotations',    1, 0),
  (2, 'manage_files',        1, 0),
  (2, 'manage_playlists',    1, 0),
  (2, 'manage_radio',        1, 0),
  (2, 'manage_podcasts',     1, 0),
  (2, 'share',               1, 0),
  (2, 'manage_sources',      1, 0),
  (2, 'manage_users',        1, 0),
  (2, 'manage_credentials',  1, 0),
  (2, 'manage_permissions',  0, 0),
  (2, 'manage_settings',     0, 0),
  (2, 'manage_cloudflare',   0, 0),
  (2, 'maintenance_cleanup', 0, 0),
  (2, 'maintenance_reclaim', 0, 0),
  (2, 'maintenance_reset',   0, 0),
  (2, 'participate_work',    1, 0),
  (2, 'dispatch_work',       0, 0),
  (2, 'view_all_users_items',0, 0),
  (2, 'manage_activation',   0, 0),
  (2, 'browse',              1, 0),
  (2, 'search',              1, 0),

  -- Level 1 (User): playback + download + browse + self annotations + own
  -- playlists + sharing
  (1, 'stream',              1, 0),
  (1, 'download',            1, 100),
  (1, 'upload',              0, 0),
  (1, 'delete',              0, 0),
  (1, 'edit_tags',           0, 0),
  (1, 'edit_annotations',    1, 0),
  (1, 'manage_files',        0, 0),
  (1, 'manage_playlists',    1, 0),
  (1, 'manage_radio',        0, 0),
  (1, 'manage_podcasts',     0, 0),
  (1, 'share',               1, 0),
  (1, 'manage_sources',      0, 0),
  (1, 'manage_users',        0, 0),
  (1, 'manage_credentials',  0, 0),
  (1, 'manage_permissions',  0, 0),
  (1, 'manage_settings',     0, 0),
  (1, 'manage_cloudflare',   0, 0),
  (1, 'maintenance_cleanup', 0, 0),
  (1, 'maintenance_reclaim', 0, 0),
  (1, 'maintenance_reset',  0, 0),
  (1, 'participate_work',    0, 0),
  (1, 'dispatch_work',       0, 0),
  (1, 'view_all_users_items',0, 0),
  (1, 'manage_activation',   0, 0),
  (1, 'browse',              1, 0),
  (1, 'search',              1, 0),

  -- Level 0 (Guest): web-only playback
  (0, 'stream',              1, 0),
  (0, 'download',            0, 0),
  (0, 'upload',              0, 0),
  (0, 'delete',              0, 0),
  (0, 'edit_tags',           0, 0),
  (0, 'edit_annotations',    0, 0),
  (0, 'manage_files',        0, 0),
  (0, 'manage_playlists',    0, 0),
  (0, 'manage_radio',        0, 0),
  (0, 'manage_podcasts',     0, 0),
  (0, 'share',               0, 0),
  (0, 'manage_sources',      0, 0),
  (0, 'manage_users',        0, 0),
  (0, 'manage_credentials',  0, 0),
  (0, 'manage_permissions',  0, 0),
  (0, 'manage_settings',     0, 0),
  (0, 'manage_cloudflare',   0, 0),
  (0, 'maintenance_cleanup', 0, 0),
  (0, 'maintenance_reclaim', 0, 0),
  (0, 'maintenance_reset',  0, 0),
  (0, 'participate_work',    0, 0),
  (0, 'dispatch_work',       0, 0),
  (0, 'view_all_users_items',0, 0),
  (0, 'manage_activation',   0, 0),
  (0, 'browse',              1, 0),
  (0, 'search',              1, 0);


-- ============================================================================
-- 6. Guest Tokens (temporary browser access)
-- ============================================================================
CREATE TABLE IF NOT EXISTS guest_tokens (
  token TEXT PRIMARY KEY,
  created_by TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER DEFAULT (unixepoch()),
  FOREIGN KEY (created_by) REFERENCES users(username)
);
CREATE INDEX IF NOT EXISTS idx_guest_tokens_expires ON guest_tokens(expires_at);

-- ============================================================================
-- 7. Artists
-- ============================================================================
CREATE TABLE IF NOT EXISTS artists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sort_name TEXT,
  image_r2_key TEXT,                                 -- R2 key to artist image
  image_url TEXT,                                    -- external image URL (e.g. last.fm / scrape fallback)
  biography TEXT,                                    -- artist biography (last.fm content, or CN scrape fallback)
  biography_source TEXT,                             -- which source filled biography: 'lastfm' | 'netease' | 'qmusic'
  created_at INTEGER DEFAULT (unixepoch()),
  updated_at INTEGER DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_artists_name ON artists(name);
CREATE INDEX IF NOT EXISTS idx_artists_sort_name_id ON artists(sort_name, id);

-- ============================================================================
-- 8. Albums
-- ============================================================================
CREATE TABLE IF NOT EXISTS albums (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sort_name TEXT,
  year INTEGER,
  genre TEXT,
  cover_r2_key TEXT,                                 -- R2 key to cover art
  song_count INTEGER DEFAULT 0,
  duration INTEGER DEFAULT 0,                        -- total duration in seconds
  size INTEGER DEFAULT 0,                            -- total size of all instances in bytes
  compilation INTEGER DEFAULT 0,
  created_at INTEGER DEFAULT (unixepoch()),
  updated_at INTEGER DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_albums_name ON albums(name);
CREATE INDEX IF NOT EXISTS idx_albums_created ON albums(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_albums_sort_name_id ON albums(sort_name, id);
CREATE INDEX IF NOT EXISTS idx_albums_genre_key ON albums(LOWER(TRIM(genre)));

CREATE TABLE IF NOT EXISTS album_display_groups (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  sort_name TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS album_display_group_members (
  group_id TEXT NOT NULL,
  album_id TEXT NOT NULL UNIQUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, album_id),
  FOREIGN KEY (group_id) REFERENCES album_display_groups(id) ON DELETE CASCADE,
  FOREIGN KEY (album_id) REFERENCES albums(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_album_display_group_members_order
  ON album_display_group_members(group_id, sort_order, album_id);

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

-- ============================================================================
-- 9. Song Masters (logical songs — one per unique track)
-- ============================================================================
CREATE TABLE IF NOT EXISTS song_masters (
  id TEXT PRIMARY KEY,
  album_id TEXT NOT NULL,
  cover_r2_key TEXT,                                 -- per-song artwork; NULL falls back to the album's
  artist_id TEXT NOT NULL,
  album_artist_id TEXT,
  title TEXT NOT NULL,
  sort_title TEXT,
  track INTEGER,
  disc INTEGER,
  duration INTEGER,                                  -- canonical duration (from best source)
  genre TEXT,
  compilation INTEGER DEFAULT 0,
  participants TEXT,                                 -- JSON: [{role:"composer",name:"..."}]
  lyrics TEXT,                                       -- full LRC / plain text; getLyrics reads here first
  lyrics_rich TEXT,                                  -- JSON-serialized RichLyrics (cueLine/cue/agents) for songLyrics v2; NULL when only line-level LRC is available
  created_at INTEGER DEFAULT (unixepoch()),
  updated_at INTEGER DEFAULT (unixepoch()),
  FOREIGN KEY (album_id) REFERENCES albums(id),
  FOREIGN KEY (artist_id) REFERENCES artists(id),
  FOREIGN KEY (album_artist_id) REFERENCES artists(id)
);
CREATE INDEX IF NOT EXISTS idx_songmasters_album ON song_masters(album_id);
CREATE INDEX IF NOT EXISTS idx_songmasters_artist ON song_masters(artist_id);
CREATE INDEX IF NOT EXISTS idx_songmasters_album_artist ON song_masters(album_artist_id);
CREATE INDEX IF NOT EXISTS idx_songmasters_title ON song_masters(title);
CREATE INDEX IF NOT EXISTS idx_songmasters_sort_title_id ON song_masters(sort_title, id);
CREATE INDEX IF NOT EXISTS idx_songmasters_created_id ON song_masters(created_at, id);
CREATE INDEX IF NOT EXISTS idx_songmasters_genre_key ON song_masters(LOWER(TRIM(genre)));

CREATE TABLE IF NOT EXISTS lyrics_search_documents (
  song_id TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  FOREIGN KEY (song_id) REFERENCES song_masters(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS lyrics_search_grams (
  gram TEXT NOT NULL,
  song_id TEXT NOT NULL,
  PRIMARY KEY (gram, song_id),
  FOREIGN KEY (song_id) REFERENCES song_masters(id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS lyrics_search_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  initialized INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_lyrics_search_grams_song ON lyrics_search_grams(song_id);
CREATE TABLE IF NOT EXISTS lyrics_search_dirty (
  song_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER IF NOT EXISTS lyrics_search_song_insert AFTER INSERT ON song_masters BEGIN
  INSERT INTO lyrics_search_dirty(song_id, revision) VALUES (NEW.id, 0) ON CONFLICT(song_id) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS lyrics_search_song_update AFTER UPDATE OF lyrics, lyrics_rich ON song_masters
WHEN OLD.lyrics IS NOT NEW.lyrics OR OLD.lyrics_rich IS NOT NEW.lyrics_rich BEGIN
  INSERT INTO lyrics_search_dirty(song_id, revision) VALUES (NEW.id, 0) ON CONFLICT(song_id) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS lyrics_search_song_delete AFTER DELETE ON song_masters BEGIN
  DELETE FROM lyrics_search_grams WHERE song_id = OLD.id;
  DELETE FROM lyrics_search_documents WHERE song_id = OLD.id;
  DELETE FROM lyrics_search_dirty WHERE song_id = OLD.id;
END;

CREATE TABLE IF NOT EXISTS song_artists (
  song_id TEXT NOT NULL,
  artist_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (song_id, artist_id),
  FOREIGN KEY (song_id) REFERENCES song_masters(id) ON DELETE CASCADE,
  FOREIGN KEY (artist_id) REFERENCES artists(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_songartists_artist ON song_artists(artist_id);

-- ============================================================================
-- 10. Song Instances (physical files — one per format/source/bitrate)
-- ============================================================================
-- Each song_master can have multiple instances from different sources.
-- Native R2 objects: objects/{object_id}.{suffix}
-- Logical paths and display names are storage_entries rows; each instance may
-- point to one immutable object through storage_object_id.
-- Deduplication: source_dedup_key groups identical audio across sources.
CREATE TABLE IF NOT EXISTS song_instances (
  id TEXT PRIMARY KEY,
  master_id TEXT NOT NULL,
  source_id TEXT NOT NULL,                           -- FK to storage_sources, or 'r2-local'
  source_type TEXT DEFAULT 'original'
    CHECK (source_type IN ('original', 'transcoded', 'cached', 'external')),
  source_dedup_key TEXT,                             -- content hash for cross-source dedup
  parent_instance_id TEXT,                           -- FK to self: original instance for transcoded
  storage_uri TEXT NOT NULL,                         -- r2://key or webdav://source_id/path etc.
  storage_object_id TEXT REFERENCES storage_objects(id), -- stable native R2 object relation
  transcode_profile TEXT,                            -- e.g. 'mp3_320', 'opus_128' (null if original)
  suffix TEXT NOT NULL,
  content_type TEXT,
  bit_rate INTEGER,                                  -- kbps
  sample_rate INTEGER,                               -- Hz
  bit_depth INTEGER,                                 -- bits per sample
  channels INTEGER,                                  -- 1=mono, 2=stereo
  duration INTEGER,                                  -- seconds
  size INTEGER,                                      -- bytes
  missing INTEGER DEFAULT 0,                         -- 1 if file not found at source
  tag_scanned INTEGER NOT NULL DEFAULT 0,            -- 0=not scanned, 1=tags applied, 2=no usable tags
  source_etag TEXT,                                  -- remote ETag for incremental scan skip
  source_last_modified INTEGER,                      -- remote last_modified (unix seconds)
  expires_at INTEGER,                                -- hard TTL ceiling for source_type='cached' rows, set once at cache-write time, never extended
  last_accessed_at INTEGER,                          -- bumped on each cache hit; LRU key for evictForRoom (NULL sorts first = evicted before any real hit)
  created_at INTEGER DEFAULT (unixepoch()),
  updated_at INTEGER DEFAULT (unixepoch()),
  FOREIGN KEY (master_id) REFERENCES song_masters(id) ON DELETE CASCADE,
  FOREIGN KEY (parent_instance_id) REFERENCES song_instances(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_instances_master ON song_instances(master_id);
CREATE INDEX IF NOT EXISTS idx_instances_playable_master
  ON song_instances(master_id) WHERE missing = 0;
CREATE INDEX IF NOT EXISTS idx_instances_source ON song_instances(source_id);
CREATE INDEX IF NOT EXISTS idx_instances_dedup ON song_instances(source_dedup_key);
CREATE INDEX IF NOT EXISTS idx_instances_parent ON song_instances(parent_instance_id);
CREATE INDEX IF NOT EXISTS idx_instances_storage_object ON song_instances(storage_object_id);
CREATE INDEX IF NOT EXISTS idx_instances_expires ON song_instances(expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_instances_cached_lru ON song_instances(parent_instance_id, last_accessed_at) WHERE source_type = 'cached' AND missing = 0;
CREATE INDEX IF NOT EXISTS idx_si_pending_scan
  ON song_instances (source_id, tag_scanned) WHERE tag_scanned = 0;
CREATE INDEX IF NOT EXISTS idx_si_upload_recovery
  ON song_instances(created_at) WHERE tag_scanned = 0 AND missing = 0 AND source_type = 'original';

-- ============================================================================
-- 10a. Stable R2 objects and logical storage entries
-- ============================================================================
CREATE TABLE IF NOT EXISTS storage_objects (
  id TEXT PRIMARY KEY,
  physical_key TEXT NOT NULL UNIQUE,
  legacy_key TEXT UNIQUE,
  suffix TEXT NOT NULL,
  content_type TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  etag TEXT,
  last_modified INTEGER,
  created_at INTEGER DEFAULT (unixepoch()),
  updated_at INTEGER DEFAULT (unixepoch()),
  storage_class TEXT NOT NULL DEFAULT 'Standard' CHECK (storage_class IN ('Standard', 'InfrequentAccess')),
  class_changed_at INTEGER,
  ia_reads INTEGER NOT NULL DEFAULT 0,
  ia_last_read_at INTEGER
);

CREATE TABLE IF NOT EXISTS storage_entries (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  parent_id TEXT,
  path TEXT NOT NULL,
  display_name TEXT NOT NULL CHECK (length(display_name) > 0 AND instr(display_name, '/') = 0),
  kind TEXT NOT NULL CHECK (kind IN ('folder', 'file')),
  object_id TEXT,
  instance_id TEXT,
  companion_of TEXT,
  created_at INTEGER DEFAULT (unixepoch()),
  updated_at INTEGER DEFAULT (unixepoch()),
  CHECK ((kind = 'folder' AND object_id IS NULL) OR (kind = 'file' AND object_id IS NOT NULL)),
  FOREIGN KEY (source_id) REFERENCES storage_sources(id) ON DELETE CASCADE,
  FOREIGN KEY (parent_id) REFERENCES storage_entries(id) ON DELETE CASCADE,
  FOREIGN KEY (object_id) REFERENCES storage_objects(id) ON DELETE RESTRICT,
  FOREIGN KEY (instance_id) REFERENCES song_instances(id) ON DELETE SET NULL,
  FOREIGN KEY (companion_of) REFERENCES storage_entries(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_storage_entries_parent_name
  ON storage_entries(source_id, COALESCE(parent_id, ''), display_name);
CREATE UNIQUE INDEX IF NOT EXISTS idx_storage_entries_source_path
  ON storage_entries(source_id, path);
CREATE UNIQUE INDEX IF NOT EXISTS idx_storage_objects_legacy_key
  ON storage_objects(legacy_key) WHERE legacy_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_storage_objects_class ON storage_objects(storage_class) WHERE storage_class <> 'Standard';
CREATE INDEX IF NOT EXISTS idx_storage_entries_parent ON storage_entries(parent_id);
CREATE INDEX IF NOT EXISTS idx_storage_entries_object ON storage_entries(object_id);
CREATE INDEX IF NOT EXISTS idx_storage_entries_instance ON storage_entries(instance_id);
CREATE INDEX IF NOT EXISTS idx_storage_entries_companion ON storage_entries(companion_of) WHERE companion_of IS NOT NULL;

CREATE TABLE IF NOT EXISTS videos (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('file', 'youtube', 'bilibili')),
  title TEXT NOT NULL,
  duration INTEGER,
  width INTEGER,
  height INTEGER,
  suffix TEXT,
  content_type TEXT,
  size INTEGER,
  source_id TEXT REFERENCES storage_sources(id) ON DELETE CASCADE,
  storage_entry_id TEXT UNIQUE REFERENCES storage_entries(id) ON DELETE CASCADE,
  storage_uri TEXT,
  external_url TEXT,
  revision TEXT NOT NULL DEFAULT '',
  missing INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK ((provider = 'file' AND source_id IS NOT NULL AND storage_uri IS NOT NULL AND external_url IS NULL)
      OR (provider IN ('youtube', 'bilibili') AND source_id IS NULL AND storage_uri IS NULL AND external_url IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_videos_storage_uri ON videos(source_id, storage_uri) WHERE storage_uri IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_videos_external_url ON videos(provider, external_url) WHERE external_url IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_videos_title ON videos(title);

CREATE TABLE IF NOT EXISTS video_audio_links (
  video_id TEXT NOT NULL,
  audio_id TEXT NOT NULL,
  offset_ms INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (video_id, audio_id),
  FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE CASCADE,
  FOREIGN KEY (audio_id) REFERENCES song_masters(id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_video_audio_links_audio ON video_audio_links(audio_id, video_id);

-- ============================================================================
-- R2 trash
-- ============================================================================
CREATE TABLE IF NOT EXISTS r2_trash_items (
  id TEXT PRIMARY KEY,
  root_entry_id TEXT REFERENCES storage_entries(id) ON DELETE SET NULL,
  original_path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('file', 'folder')),
  file_count INTEGER NOT NULL,
  deleted_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'trashed' CHECK (state IN ('trashed', 'restoring', 'purging'))
);

CREATE INDEX IF NOT EXISTS idx_r2_trash_items_deleted ON r2_trash_items (deleted_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_r2_trash_items_root ON r2_trash_items (root_entry_id);

CREATE TABLE IF NOT EXISTS r2_trash_visible_media (
  kind TEXT NOT NULL CHECK (kind IN ('audio', 'video')),
  id TEXT NOT NULL,
  PRIMARY KEY (kind, id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS r2_trash_objects (
  physical_key TEXT PRIMARY KEY,
  object_id TEXT REFERENCES storage_objects(id) ON DELETE RESTRICT,
  trash_id TEXT NOT NULL REFERENCES r2_trash_items(id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_r2_trash_objects_item ON r2_trash_objects (trash_id, physical_key);

CREATE INDEX IF NOT EXISTS idx_r2_trash_objects_object ON r2_trash_objects (object_id);

CREATE INDEX IF NOT EXISTS idx_instances_storage_uri ON song_instances (storage_uri);

-- ============================================================================
-- 11. Annotations (user-specific: play counts, ratings, stars)
-- ============================================================================
CREATE TABLE IF NOT EXISTS annotations (
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  item_type TEXT NOT NULL CHECK (item_type IN ('song', 'album', 'artist')),
  play_count INTEGER DEFAULT 0,
  play_date INTEGER,                                 -- last played timestamp
  rating INTEGER CHECK (rating BETWEEN 1 AND 5),
  starred INTEGER DEFAULT 0,
  starred_at INTEGER,
  PRIMARY KEY (user_id, item_id, item_type)
);
CREATE INDEX IF NOT EXISTS idx_annotations_user ON annotations(user_id);
CREATE INDEX IF NOT EXISTS idx_annotations_item ON annotations(item_type, item_id);
CREATE INDEX IF NOT EXISTS idx_annotations_starred ON annotations(user_id, item_type, starred);
CREATE INDEX IF NOT EXISTS idx_annotations_rating ON annotations(user_id, item_type, rating);
CREATE INDEX IF NOT EXISTS idx_annotations_played ON annotations(user_id, item_type, play_date);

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
  album TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'unknown',
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_listening_history_user_time ON listening_history_events(username, played_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_listening_history_song ON listening_history_events(song_id);

CREATE INDEX IF NOT EXISTS idx_history_clear ON listening_history_events(username, id);

CREATE TABLE IF NOT EXISTS listening_receipts (
  username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  play_id TEXT NOT NULL,
  received INTEGER NOT NULL,
  PRIMARY KEY (username, play_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_receipts_received ON listening_receipts(received);

CREATE TABLE IF NOT EXISTS listening_summary (
  username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  day INTEGER NOT NULL,
  artist TEXT NOT NULL,
  title TEXT NOT NULL,
  plays INTEGER NOT NULL,
  PRIMARY KEY (username, day, artist, title)
) WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS listening_summary_insert AFTER INSERT ON listening_history_events BEGIN
  INSERT INTO listening_summary (username, day, artist, title, plays)
  VALUES (NEW.username, NEW.played_at / 86400, NEW.artist, NEW.title, 1)
  ON CONFLICT(username, day, artist, title) DO UPDATE SET plays = plays + 1;
END;
CREATE TRIGGER IF NOT EXISTS listening_summary_delete AFTER DELETE ON listening_history_events BEGIN
  UPDATE listening_summary SET plays = plays - 1
  WHERE username = OLD.username AND day = OLD.played_at / 86400 AND artist = OLD.artist AND title = OLD.title;
  DELETE FROM listening_summary
  WHERE username = OLD.username AND day = OLD.played_at / 86400 AND artist = OLD.artist AND title = OLD.title AND plays = 0;
END;

CREATE TABLE IF NOT EXISTS listening_song_summary (
  username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  day INTEGER NOT NULL,
  song_id TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  plays INTEGER NOT NULL,
  PRIMARY KEY (username, day, song_id, snapshot)
) WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS listening_song_insert AFTER INSERT ON listening_history_events BEGIN
  INSERT INTO listening_song_summary (username, day, song_id, snapshot, plays)
  VALUES (NEW.username, NEW.played_at / 86400, COALESCE(NEW.song_id, ''),
    CASE WHEN NEW.song_id IS NULL THEN json_array(NEW.title, NEW.artist, NEW.album) ELSE '' END, 1)
  ON CONFLICT(username, day, song_id, snapshot) DO UPDATE SET plays = plays + 1;
END;
CREATE TRIGGER IF NOT EXISTS listening_song_delete AFTER DELETE ON listening_history_events BEGIN
  UPDATE listening_song_summary SET plays = plays - 1
  WHERE username = OLD.username AND day = OLD.played_at / 86400 AND song_id = COALESCE(OLD.song_id, '')
    AND snapshot = (CASE WHEN OLD.song_id IS NULL THEN json_array(OLD.title, OLD.artist, OLD.album) ELSE '' END);
  DELETE FROM listening_song_summary
  WHERE username = OLD.username AND day = OLD.played_at / 86400 AND song_id = COALESCE(OLD.song_id, '')
    AND snapshot = (CASE WHEN OLD.song_id IS NULL THEN json_array(OLD.title, OLD.artist, OLD.album) ELSE '' END) AND plays = 0;
END;
CREATE TRIGGER IF NOT EXISTS listening_song_relink AFTER UPDATE OF song_id ON listening_history_events
WHEN OLD.song_id IS NOT NEW.song_id BEGIN
  UPDATE listening_song_summary SET plays = plays - 1
  WHERE username = OLD.username AND day = OLD.played_at / 86400 AND song_id = COALESCE(OLD.song_id, '')
    AND snapshot = (CASE WHEN OLD.song_id IS NULL THEN json_array(OLD.title, OLD.artist, OLD.album) ELSE '' END);
  DELETE FROM listening_song_summary
  WHERE username = OLD.username AND day = OLD.played_at / 86400 AND song_id = COALESCE(OLD.song_id, '')
    AND snapshot = (CASE WHEN OLD.song_id IS NULL THEN json_array(OLD.title, OLD.artist, OLD.album) ELSE '' END) AND plays = 0;
  INSERT INTO listening_song_summary (username, day, song_id, snapshot, plays)
  VALUES (NEW.username, NEW.played_at / 86400, COALESCE(NEW.song_id, ''),
    CASE WHEN NEW.song_id IS NULL THEN json_array(NEW.title, NEW.artist, NEW.album) ELSE '' END, 1)
  ON CONFLICT(username, day, song_id, snapshot) DO UPDATE SET plays = plays + 1;
END;

-- Clone identity map: remote Subsonic ids are not always valid local ids.
-- Persist source-scoped mappings so clone audio, playlists and stars all point
-- at the same local entities selected by /edgesonic/clone/upsertMaster.
CREATE TABLE IF NOT EXISTS clone_id_map (
  source_key TEXT NOT NULL,
  item_type TEXT NOT NULL CHECK (item_type IN ('song', 'album', 'artist')),
  remote_id TEXT NOT NULL,
  local_id TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (source_key, item_type, remote_id)
);

-- ============================================================================
-- 12. Playlists
-- ============================================================================
CREATE TABLE IF NOT EXISTS playlists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner TEXT NOT NULL,
  public INTEGER DEFAULT 0,
  song_count INTEGER DEFAULT 0,
  duration INTEGER DEFAULT 0,
  cover_r2_key TEXT,
  comment TEXT,                                      -- free-form description
  created_at INTEGER DEFAULT (unixepoch()),
  updated_at INTEGER DEFAULT (unixepoch()),
  FOREIGN KEY (owner) REFERENCES users(username) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_playlists_owner ON playlists(owner);
CREATE INDEX IF NOT EXISTS idx_playlists_owner_public ON playlists(owner, public);

CREATE TABLE IF NOT EXISTS smart_playlists (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  name TEXT NOT NULL,
  rules TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_smart_playlists_owner ON smart_playlists(owner, updated_at DESC);

CREATE TABLE IF NOT EXISTS playlist_songs (
  playlist_id TEXT NOT NULL,
  song_master_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  added_at INTEGER DEFAULT (unixepoch()),
  PRIMARY KEY (playlist_id, position),
  FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
  FOREIGN KEY (song_master_id) REFERENCES song_masters(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_playlist_songs_master ON playlist_songs(song_master_id);

-- ============================================================================
-- 13. Transcode Queue (async transcode jobs)
-- ============================================================================
CREATE TABLE IF NOT EXISTS transcode_jobs (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,                         -- source instance to transcode
  profile TEXT NOT NULL,                             -- target transcode profile
  status TEXT DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  output_instance_id TEXT,                           -- resulting instance after completion
  engine TEXT,                                       -- which backend ran it (sandbox|external|browser_pool)
  profile_id TEXT,                                   -- catalogue id of the target profile
  error_message TEXT,
  created_at INTEGER DEFAULT (unixepoch()),
  completed_at INTEGER,
  FOREIGN KEY (instance_id) REFERENCES song_instances(id),
  FOREIGN KEY (output_instance_id) REFERENCES song_instances(id)
);
CREATE INDEX IF NOT EXISTS idx_transcode_jobs_status ON transcode_jobs(status);
CREATE INDEX IF NOT EXISTS idx_transcode_jobs_instance ON transcode_jobs(instance_id);
CREATE INDEX IF NOT EXISTS idx_transcode_jobs_output ON transcode_jobs(output_instance_id) WHERE output_instance_id IS NOT NULL;

-- ============================================================================
-- 14. Internet Radio Stations
-- ============================================================================
-- Subsonic standard station directory; clients connect to stream_url directly
-- (no proxy on EdgeSonic). CUD is admin-gated via the `manage_radio` permission.
CREATE TABLE IF NOT EXISTS internet_radio_stations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  stream_url TEXT NOT NULL,
  homepage_url TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (created_by) REFERENCES users(username) ON DELETE SET NULL
);

-- ============================================================================
-- 15. Podcasts
-- ============================================================================
-- Subsonic Podcast API + hourly Cron RSS refresh. Channels subscribe by URL;
-- episodes come from RSS and only land in R2 when an admin opts an episode in
-- via downloadPodcastEpisode (ctx.waitUntil keeps the Worker alive).
CREATE TABLE IF NOT EXISTS podcast_channels (
  id TEXT PRIMARY KEY,
  url TEXT UNIQUE NOT NULL,
  title TEXT,
  description TEXT,
  image_url TEXT,
  language TEXT,
  status TEXT NOT NULL DEFAULT 'new',                -- new / completed / error
  error_message TEXT,
  last_refreshed_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS podcast_episodes (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  guid TEXT NOT NULL,
  title TEXT,
  description TEXT,
  audio_url TEXT,
  published_at INTEGER,
  duration INTEGER,
  size INTEGER,
  bit_rate INTEGER,
  status TEXT NOT NULL DEFAULT 'new',                 -- new / downloading / completed / error
  downloaded_r2_key TEXT,
  error_message TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (channel_id, guid),
  FOREIGN KEY (channel_id) REFERENCES podcast_channels(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_podcast_episodes_channel_pub
  ON podcast_episodes (channel_id, published_at DESC);

-- ============================================================================
-- 16. Shares — public share links targeting one or more song masters
-- ============================================================================
CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  description TEXT,
  expires_at INTEGER,                               -- unix seconds; NULL = never expires
  view_count INTEGER NOT NULL DEFAULT 0,
  last_visited_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (user_id) REFERENCES users(username) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_shares_user ON shares(user_id);
CREATE INDEX IF NOT EXISTS idx_shares_expires ON shares(expires_at);

CREATE TABLE IF NOT EXISTS share_entries (
  share_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  song_master_id TEXT NOT NULL,
  PRIMARY KEY (share_id, position),
  FOREIGN KEY (share_id) REFERENCES shares(id) ON DELETE CASCADE,
  FOREIGN KEY (song_master_id) REFERENCES song_masters(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_share_entries_song ON share_entries(song_master_id);

-- ============================================================================
-- 17. Bookmarks + Play Queues
-- ============================================================================
-- Per-user bookmarks (resume point per song) and a single saved play queue
-- per user (Subsonic getBookmarks / createBookmark / deleteBookmark /
-- getPlayQueue / savePlayQueue). Last-write-wins; no multi-device merge.
CREATE TABLE IF NOT EXISTS bookmarks (
  user_id TEXT NOT NULL,
  song_master_id TEXT NOT NULL,
  position_ms INTEGER NOT NULL,
  comment TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (user_id, song_master_id),
  FOREIGN KEY (user_id) REFERENCES users(username) ON DELETE CASCADE,
  FOREIGN KEY (song_master_id) REFERENCES song_masters(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_bookmarks_user ON bookmarks (user_id);
CREATE INDEX IF NOT EXISTS idx_bookmarks_song ON bookmarks(song_master_id);

CREATE TABLE IF NOT EXISTS play_queues (
  user_id TEXT PRIMARY KEY,
  song_ids TEXT NOT NULL,                            -- JSON array of song_master_ids (preserves order)
  current_id TEXT,                                   -- song_master_id of currently playing entry
  position_ms INTEGER NOT NULL DEFAULT 0,
  changed_by TEXT,                                   -- Subsonic client name / device
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (user_id) REFERENCES users(username) ON DELETE CASCADE
);

-- ============================================================================
-- 18. Scan Jobs (0009) — persisted background scan tracking
-- ============================================================================
-- Each invocation of /rest/startScan inserts one row per source; the scan
-- itself runs in ctx.waitUntil and updates scanned_items as it progresses.
-- getScanStatus aggregates the most recent jobs across all sources.
CREATE TABLE IF NOT EXISTS scan_jobs (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'completed', 'failed')),
  total_items INTEGER NOT NULL DEFAULT 0,
  scanned_items INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  started_at INTEGER NOT NULL DEFAULT (unixepoch()),
  ended_at INTEGER,
  FOREIGN KEY (source_id) REFERENCES storage_sources(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_scan_jobs_source_started ON scan_jobs (source_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_scan_jobs_status ON scan_jobs (status);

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

-- ============================================================================
-- 19. Scrape Jobs — metadata scrape audit table
-- ============================================================================
-- write-only audit log: one row per /rest/scrapeMetadata proxy call
-- (status='fetched'), /rest/submitScrapeResult write (status='applied'),
-- or either above when it errors (status='failed', error_message set).
CREATE TABLE IF NOT EXISTS scrape_jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  song_master_id TEXT,
  source TEXT NOT NULL,                              -- 'netease' / 'qmusic' / 'kugou' ...
  query TEXT,
  remote_song_id TEXT,
  result_json TEXT,                                  -- ScrapeResult JSON (subset of upstream payload)
  status TEXT NOT NULL,                              -- 'fetched' / 'applied' / 'failed'
  mode TEXT,                                         -- 'tags' / 'cover' / 'both' (applied rows only)
  error_message TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (user_id) REFERENCES users(username) ON DELETE CASCADE,
  FOREIGN KEY (song_master_id) REFERENCES song_masters(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_scrape_jobs_user_created ON scrape_jobs (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scrape_jobs_master ON scrape_jobs (song_master_id);

-- ============================================================================
-- 20. Work Queue — browser worker pool task queue
-- ============================================================================
-- Logged-in users (level ≥ 2) can opt in to becoming a worker node: their
-- browser holds a WebSocket on /edgesonic/work/socket, the coordinator claims
-- queued rows and pushes them down it, and the browser runs each task
-- (metadata parse, third-party scrape) inside a Web Worker, then POSTs the
-- result back via /edgesonic/work/submit. The Worker only schedules
-- non-realtime jobs here (user-facing /stream still runs inline).
CREATE TABLE IF NOT EXISTS work_queue (
  id              TEXT PRIMARY KEY,
  task_type       TEXT NOT NULL,                     -- 'metadata' | 'scrape' (transcode removed in 089)
  payload         TEXT NOT NULL,                     -- JSON blob (task-shaped)
  required_caps   TEXT,                              -- JSON array of capability strings; NULL = any
  priority        INTEGER NOT NULL DEFAULT 5,        -- 1..10, lower runs first
  status          TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'claimed', 'completed', 'failed', 'canceled')),
  claimed_by      TEXT,                              -- username of the browser node
  claimed_at      INTEGER,
  heartbeat_at    INTEGER,
  result_json     TEXT,                              -- successful payload (JSON)
  error_message   TEXT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 3,
  created_at      INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at      INTEGER,
  FOREIGN KEY (claimed_by) REFERENCES users(username) ON DELETE SET NULL
);

-- Pickup query: oldest queued row first, priority-respecting.
CREATE INDEX IF NOT EXISTS idx_work_status_type_error_heartbeat
  ON work_queue(status, task_type, error_message, heartbeat_at);
CREATE INDEX IF NOT EXISTS idx_work_pickup
  ON work_queue (priority, created_at) WHERE status = 'queued';

-- Heartbeat sweep: scheduled handler scans claimed rows whose heartbeat aged
-- past worker_claim_ttl_seconds.
CREATE INDEX IF NOT EXISTS idx_work_claimed
  ON work_queue (claimed_by, heartbeat_at) WHERE status = 'claimed';

-- ============================================================================
-- ============================================================================
-- Integer-typed feature flags. String/JSON-valued flags live in feature_strings
-- (section 22 below).
CREATE TABLE IF NOT EXISTS features (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL DEFAULT 0,
  description TEXT,
  updated_at INTEGER DEFAULT (unixepoch())
);

INSERT OR IGNORE INTO features (key, value, description) VALUES
  ('allow_being_proxied',     1, '允许本服务器被其他 EdgeSonic 作为上游二次代理'),
  ('enable_subsonic_upstream', 1, '本服务器是否启用 Subsonic 类型存储源（出站代理）'),
  ('guest_browse',            0, '允许 guest 级别浏览音乐库'),
  ('mcp_enabled',             0, 'Enable authenticated MCP library management'),
  ('open_registration',       0, '开放用户自助注册'),
  ('allow_email_password_reset', 0, '允许通过邮箱自助重置密码（独立于自助注册开关）'),
  ('enable_activation',       0, '账户激活体系总开关（关闭时所有账号视为永久激活）');

-- scrape_enabled master switch
INSERT OR IGNORE INTO features (key, value, description, updated_at) VALUES
  ('scrape_enabled', 1, '元数据刮削总开关', unixepoch());
-- Back-fill the Chinese description on databases seeded with the old English
-- text (guarded so a user-edited description is never overwritten).
UPDATE features SET description = '元数据刮削总开关'
  WHERE key = 'scrape_enabled' AND description = 'Master switch for metadata scraping';

-- ============================================================================
-- ============================================================================
-- String/JSON-valued feature flags.
CREATE TABLE IF NOT EXISTS feature_strings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL DEFAULT '',
  description TEXT,
  updated_at  INTEGER DEFAULT (unixepoch())
);

-- transcode engine defaults
INSERT OR IGNORE INTO feature_strings (key, value, description) VALUES
  ('transcode_engine',           'disabled', '转码引擎 (sandbox|external|disabled)'),
  ('external_transcoder_url',    '',          '外部转码器 URL（仅在 engine=external 时生效）'),
  ('sandbox_idle_timeout_seconds', '150',     'Sandbox 容器空闲休眠秒数 (15|150|300)'),
  ('media_container_budget_hours', '0', 'Media container runtime budget per billing cycle (hours, 0 disables)'),
  ('media_container_billing_day', '1', 'Media container billing cycle start day (UTC, 1–28)');

-- transcode_mode / default_transcode_profiles were never read by any
-- runtime code (pre-bake decisions now happen per-upload instead of via a
-- global setting) — drop any row a prior deploy already seeded.
DELETE FROM feature_strings WHERE key IN ('transcode_mode', 'default_transcode_profiles');

-- scrape source priority
INSERT OR IGNORE INTO feature_strings (key, value, description, updated_at) VALUES
  ('scrape_enabled_sources', '["lrc","netease","qmusic","kugou"]', 'Enabled scrape sources in priority order (JSON array)', unixepoch());

-- lastfm api key (empty = off)
INSERT OR IGNORE INTO feature_strings (key, value, description) VALUES
  ('lastfm_api_key', '', 'Last.fm API key for metadata proxy (empty = disabled)');

-- full artist bio/cover source priority list. Tried in
-- array order, first enabled hit wins last.fm is no longer hardcoded first —
-- CN sources default ahead of it since they cover CN artists far better.
-- A source not present in the array is disabled (self-healing: pre-260
-- deployments whose stored value is '["netease","qmusic"]' keep last.fm off
-- until an admin explicitly re-adds it — this seed only affects fresh installs).
INSERT OR IGNORE INTO feature_strings (key, value, description) VALUES
  ('lastfm_fallback_sources', '["netease","qmusic","lastfm"]', 'Artist bio/cover source priority list (netease/qmusic/lastfm), tried in array order; JSON array, empty = all disabled');

-- cadence (hours) for the cron-driven batch backfill that scans artists
-- missing biography / cover and tries netease/qmusic. Default 24h; 0=disabled.
INSERT OR IGNORE INTO feature_strings (key, value, description) VALUES
  ('artist_scrape_interval_hours', '24', 'Hours between automatic artist bio/cover backfill scans (0=disabled)');

-- declarative S2S relay policy advertised via getOpenSubsonicExtensions
-- Empty → derived from allow_being_proxied (allow/deny);
-- set explicitly to allow|deny|no-cache to override.
INSERT OR IGNORE INTO feature_strings (key, value, description) VALUES
  ('server_relay_policy', '', 'S2S 中继策略 (allow|deny|no-cache；空=依 allow_being_proxied 推导)');

-- incremental scan tunables
INSERT OR IGNORE INTO feature_strings (key, value, description, updated_at) VALUES
  ('scan_interval_hours', '6', 'WebDAV auto-scan interval in hours; 0 = disabled', unixepoch()),
  ('scan_etag_check',     '1', '0|1 — use ETag/lastModified/size triple to skip unchanged files', unixepoch()),
  ('scan_rescan_strategy','auto', 'auto|worker|browser — who re-reads tags on change', unixepoch()),
  ('scan_browser_auto',   '1', '0|1 — Files.vue auto-drains pending metadata queue', unixepoch());

-- work pool tunables
INSERT OR IGNORE INTO feature_strings (key, value, description, updated_at) VALUES
  ('worker_pool_enabled',          '1',   'Whether the browser work pool is active (0|1)', unixepoch()),
  ('worker_claim_ttl_seconds',     '60',  'Heartbeat timeout before stale claim is re-queued', unixepoch());

-- cross-origin isolation (default ON)
INSERT OR IGNORE INTO feature_strings (key, value, description, updated_at) VALUES
  ('enable_cross_origin_isolation',
   '1',
   'COOP/COEP response headers — required for SharedArrayBuffer + ffmpeg.wasm multi-thread. 0|1.',
   unixepoch());

-- concurrent workers (1..8, default 3)
INSERT OR IGNORE INTO feature_strings (key, value, description, updated_at) VALUES
  ('worker_max_concurrent', '3', 'Concurrent Web Workers per browser (1-8)', unixepoch());

-- R2 presign (default OFF — needs R2 S3 secrets; see SECRETS.md §3)
INSERT OR IGNORE INTO feature_strings (key, value, description, updated_at) VALUES
  ('enable_r2_presign', '0', 'R2 presigned URL direct stream (0=off, 1=on; needs R2 S3 secrets)', unixepoch());

-- WebDAV presign — default OFF. The userinfo redirect
-- (user:pass@host) is rejected by browsers/ExoPlayer/AVFoundation and leaks
-- WebDAV credentials to streaming clients; in-Worker proxy is the default.
INSERT OR IGNORE INTO feature_strings (key, value, description, updated_at) VALUES
  ('enable_webdav_presign', '0', 'WebDAV presigned URL direct stream (0=off, 1=on; leaks creds to clients)', unixepoch());

-- R2 cost estimation — free-tier allocation setting
INSERT OR IGNORE INTO feature_strings (key, value, description, updated_at) VALUES
  ('r2_free_allocation_gb', '10',
   'GB of R2 free tier (10 GB total) allocated to EdgeSonic for monthly cost estimation',
   unixepoch());

-- replaces the old single global enable_webdav_hotcache boolean with a
-- per-source cache_tier (storage_sources.cache_tier). These two rows hold the
-- tunable budget/per-file-cap/TTL for the 'standard' and 'extended' presets;
-- 'off' needs no config. JSON: {"budgetMb":N,"maxFileMb":N,"ttlDays":N}.
INSERT OR IGNORE INTO feature_strings (key, value, description, updated_at) VALUES
  ('cache_tier_standard', '{"budgetMb":2048,"maxFileMb":300,"ttlDays":30}',
   'Standard cache tier: total budget / per-file cap / TTL for sources set to cache_tier=standard',
   unixepoch()),
  ('cache_tier_extended', '{"budgetMb":10240,"maxFileMb":1024,"ttlDays":5}',
   'Extended cache tier: larger budget and per-file cap but a short TTL, for sources set to cache_tier=extended',
   unixepoch());

-- R2 release: moves idle R2 originals to a cold S3/WebDAV source.
-- JSON: {"enabled":bool,"targetSourceId":"","idleDays":N,"minAgeDays":N,"dailyLimitMb":N}.
INSERT OR IGNORE INTO feature_strings (key, value, description, updated_at) VALUES
  ('r2_release', '{"enabled":false,"targetSourceId":"","idleDays":90,"minAgeDays":30,"dailyLimitMb":2048}',
   'R2 release: move idle R2 originals to a cold S3/WebDAV source',
   unixepoch());

-- periodic browser-pool metadata re-check (unsupported formats +
-- lyrics/disc backfill). Default 24h; 0 disables.
INSERT OR IGNORE INTO feature_strings (key, value, description, updated_at) VALUES
  ('metadata_recheck_interval_hours', '24',
   'Hours between automatic browser-pool metadata re-checks for unsupported-format or lyrics/disc-incomplete songs (0=disabled)',
   unixepoch());

-- periodic batch LRC sidecar backfill for the pre-existing library.
-- Default 24h; 0 disables.
INSERT OR IGNORE INTO feature_strings (key, value, description, updated_at) VALUES
  ('lrc_backfill_interval_hours', '24',
   'Hours between automatic batch scans for sibling .lrc sidecar files on songs still missing lyrics (0=disabled)',
   unixepoch());

-- Security — allow level 1+ users to generate their own API credentials
-- Default ON (1). When enabled, users can create/manage Subsonic credentials
-- for third-party clients. When disabled (0), only admins (level 2+) can
-- manage credentials.
INSERT OR IGNORE INTO feature_strings (key, value, description, updated_at) VALUES
  ('allow_user_credentials', '1',
   'Allow level 1+ users to generate their own API credentials (0=disabled, 1=enabled)',
   unixepoch());

-- Resend email integration (from-address parts; the API key itself is a
-- secret and lives in external_secrets below, not here). open_registration
-- (features table, seeded above with the default flag set) is the master
-- switch for self-service email signup.
INSERT OR IGNORE INTO feature_strings (key, value, description, updated_at) VALUES
  ('resend_from_email', '', 'Resend verified "from" email address (empty = email sending disabled)', unixepoch()),
  ('resend_from_name',  'EdgeSonic', 'Resend "from" display name', unixepoch()),
  ('login_notice_text', '', 'Optional line of text shown on the login page (empty = none, or demo hint in DEMO_MODE)', unixepoch()),
  ('login_background_url', '', 'Optional login page background image URL (empty = default grid background)', unixepoch());

-- Registration gate mode: how enabled signup requirements combine.
-- 'all' = every enabled option must be satisfied (email verification +
-- invite code); 'any' = satisfying one is enough.
INSERT OR IGNORE INTO feature_strings (key, value, description, updated_at) VALUES
  ('registration_gate_mode', 'all', '注册创建选项模式：all=需满足全部已启用选项，any=任一即可', unixepoch());

-- Editable email templates (super-admin only, enforced in
-- features.ts /features/updateString — not just manage_settings). Plain
-- text with a {{link}} placeholder; the server escapes + wraps it into a
-- simple HTML/text pair at send time (see utils/email.ts renderTemplate).
INSERT OR IGNORE INTO feature_strings (key, value, description, updated_at) VALUES
  ('email_tpl_verify_subject', 'Verify your EdgeSonic email / 验证你的 EdgeSonic 邮箱',
   'Email verification subject (super-admin only)', unixepoch()),
  ('email_tpl_verify_body', 'Confirm your email address by visiting the link below:

{{link}}

请访问以下链接验证邮箱：

{{link}}

This link expires in 24 hours / 链接 24 小时后失效。',
   'Email verification body — plain text, {{link}} is replaced with the verification URL (super-admin only)', unixepoch()),
  ('email_tpl_reset_subject', 'Reset your EdgeSonic password / 重置你的 EdgeSonic 密码',
   'Password reset email subject (super-admin only)', unixepoch()),
  ('email_tpl_reset_body', 'Reset your password by visiting the link below:

{{link}}

请访问以下链接重置密码：

{{link}}

If you did not request this, ignore this email. This link expires in 1 hour / 若非本人操作请忽略，链接 1 小时后失效。',
   'Password reset email body — plain text, {{link}} is replaced with the reset URL (super-admin only)', unixepoch()),
  ('email_tpl_change_subject', 'Confirm your new EdgeSonic email / 确认你的新 EdgeSonic 邮箱',
   'Email-change confirmation subject (super-admin only)', unixepoch()),
  ('email_tpl_change_body', 'Confirm your new email address by visiting the link below:

{{link}}

请访问以下链接确认新邮箱：

{{link}}

This link expires in 24 hours / 链接 24 小时后失效。',
   'Email-change confirmation body — plain text, {{link}} is replaced with the confirmation URL (super-admin only)', unixepoch());

-- ============================================================================
-- ============================================================================
-- Stored as plain TEXT for now; admin-gated endpoints read/write only.
CREATE TABLE IF NOT EXISTS external_secrets (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL DEFAULT '',
  updated_at  INTEGER DEFAULT (unixepoch())
);

-- A single empty placeholder so admin UI can GET it without 404.
INSERT OR IGNORE INTO external_secrets (key, value) VALUES
  ('external_transcoder_key', ''),
  ('resend_api_key', '');

-- ============================================================================
-- 24. KV→D1 migration (090, migration 0027)
-- ============================================================================
-- api_keys — API key authentication (formerly KV `apikey:{key}`)
CREATE TABLE IF NOT EXISTS api_keys (
  api_key TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
);

-- rate_limits — Per-user per-permission RPH counter (formerly KV `rph:user:perm`)
CREATE TABLE IF NOT EXISTS rate_limits (
  username TEXT NOT NULL,
  permission TEXT NOT NULL,
  window_start INTEGER NOT NULL DEFAULT 0,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (username, permission)
);

-- clone_proxy_rate_limits — fixed one-minute request window for the
-- authenticated upstream clone relay.
CREATE TABLE IF NOT EXISTS clone_proxy_rate_limits (
  username TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (username, window_start)
);

-- kv_store — Generic KV (currently: cron:last_scan_ts)
CREATE TABLE IF NOT EXISTS kv_store (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Auto-update control state and idempotent database patch receipts. Existing
-- deployments create these tables lazily when the update endpoint is called.
CREATE TABLE IF NOT EXISTS autoupdate_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status TEXT NOT NULL,
  operation_id TEXT,
  target_tag TEXT,
  target_version TEXT,
  version_id TEXT,
  error TEXT,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS autoupdate_patches (
  patch_id TEXT PRIMARY KEY,
  release_version TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);

-- Single-use email tokens (verify / reset / change_email).
-- Existing deployments create this table lazily on first use, self-healing
-- across the change_email shape change (new_email column + change_email purpose) by
-- detecting and rebuilding the old shape — see ensureEmailTokensTable in
-- utils/email.ts. Tokens are short-lived (1-24h) and purely transactional,
-- so a one-time drop-and-recreate on upgrade is cheaper and safer than an
-- in-place CHECK-constraint rewrite (SQLite can't ALTER a CHECK constraint).
CREATE TABLE IF NOT EXISTS email_tokens (
  token TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('verify', 'reset', 'change_email')),
  new_email TEXT,                                    -- pending address for purpose='change_email' only
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_email_tokens_username ON email_tokens(username, purpose);

-- now_playing — Active stream registry (formerly KV `now_playing:{username}`, 300s TTL)
CREATE TABLE IF NOT EXISTS now_playing (
  username TEXT PRIMARY KEY,
  song_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  client_id TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- lastfm_cache — Last.fm 24h response cache (formerly KV `lastfm:{method}:{params}`)
CREATE TABLE IF NOT EXISTS lastfm_cache (
  cache_key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lastfm_cache_expires ON lastfm_cache(expires_at);

-- ============================================================================
-- 25. User Settings (0037)
-- ============================================================================
-- Per-user settings (e.g. a personal Last.fm API key that takes precedence
-- over the system-level feature_strings.lastfm_api_key fallback). General
-- key/value store for future per-user configuration.
CREATE TABLE IF NOT EXISTS user_settings (
  username  TEXT NOT NULL,
  key       TEXT NOT NULL,
  value     TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (username, key)
);

-- ============================================================================
-- Auth Flow Summary
-- ============================================================================
-- Web Login:
--  1. POST /rest/loginWeb { username, master_password }
--  2. Server: SHA-256(input) == users.master_password?
--  3. Create session → store in sessions table + KV cache
--  4. Return { session_token, username, level }
--
-- Subsonic API Auth (all clients):
--  1. Client sends u, t, s where t = md5(credential + s)
--  2. Server looks up credential matching username:
--    a. Check subsonic_credentials.password (native client passwords)
--    b. Check sessions.token (web session tokens)
--    c. Legacy: check users.master_password (backward compat)
--  3. Compute expected = md5(found_credential + s)
--  4. Compare expected == t
--
-- Session as Subsonic Password:
--  Web player uses session_token as the Subsonic "password":
--  t = md5(session_token + s)
--  → Server finds session by token → verifies → streams audio in browser
-- ============================================================================

-- ============================================================================
-- KTV Mode (per-user settings + per-song PV binding)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ktv_settings (
  user_id           TEXT PRIMARY KEY,
  enabled           INTEGER NOT NULL DEFAULT 0,
  default_audio_mode TEXT NOT NULL DEFAULT 'mute',
  default_pv_volume INTEGER NOT NULL DEFAULT 20,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ktv_pv_bindings (
  song_id        TEXT PRIMARY KEY,
  provider        TEXT NOT NULL,
  external_ref    TEXT NOT NULL,
  align_offset_ms INTEGER NOT NULL DEFAULT 0,
  updated_at      INTEGER NOT NULL
);
-- ============================================================================

-- ============================================================================
-- — artist biography / image_url columns for CN scrape fallback.
-- Idempotent ALTERs; SQLite rejects ADD COLUMN if the column already exists,
-- so we guard with a PRAGMA-based check via the application's schema_patch
-- helper (see utils/schema_patch.ts). These statements are safe to re-run
-- only through that helper; direct `wrangler d1 execute --file` will fail
-- on the second run because the column already exists.
-- ============================================================================
-- ALTER TABLE artists ADD COLUMN image_url TEXT;
-- ALTER TABLE artists ADD COLUMN biography TEXT;
-- ALTER TABLE artists ADD COLUMN biography_source TEXT;

-- ============================================================================
-- Cached library totals
-- ============================================================================
CREATE TABLE IF NOT EXISTS library_stats_cache (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  artists INTEGER NOT NULL DEFAULT 0,
  albums INTEGER NOT NULL DEFAULT 0,
  songs INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER,
  dirty INTEGER NOT NULL DEFAULT 1 CHECK (dirty IN (0, 1))
);
INSERT OR IGNORE INTO library_stats_cache (id, artists, albums, songs, updated_at, dirty)
VALUES (1, 0, 0, 0, NULL, 1);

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
CREATE TABLE IF NOT EXISTS access_authority (
  subject TEXT PRIMARY KEY,
  allowed INTEGER NOT NULL,
  service_identity TEXT,
  expires_at INTEGER,
  event_ts INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS identity_event_jti (
  jti TEXT PRIMARY KEY,
  seen_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_identity_event_jti_seen ON identity_event_jti(seen_at);
