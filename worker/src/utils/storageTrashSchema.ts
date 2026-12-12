export const R2_TRASH_SOURCE_ID = "r2-trash";
export const R2_HARD_DELETE_KEY_PREFIX = "r2:hard-delete:";
export const R2_PURGE_KEY_PREFIX = "r2:purge:";

const trashedEntryItem = "substr(entry.path, 1, instr(entry.path, '/') - 1)";
const liveAlias = `alias.source_id != '${R2_TRASH_SOURCE_ID}' AND alias.id != OLD.id`;

function hideAudioSql(aliases: string): string {
  const archived = `NOT EXISTS (SELECT 1 FROM storage_entries alias WHERE alias.instance_id = OLD.instance_id AND ${aliases})`;
  const master = "(SELECT master_id FROM song_instances WHERE id = OLD.instance_id)";
  const derived = `id IN (
    WITH RECURSIVE archived_audio(id) AS (
      SELECT original.id FROM song_instances original
        WHERE original.master_id = ${master} AND original.missing = 1
          AND EXISTS (
            SELECT 1 FROM storage_entries
              WHERE instance_id = original.id AND source_id = '${R2_TRASH_SOURCE_ID}'
          )
        AND NOT EXISTS (
          SELECT 1 FROM song_instances available WHERE available.master_id = original.master_id
            AND available.missing = 0 AND COALESCE(available.source_type, 'original') NOT IN ('transcoded', 'cached')
        )
      UNION
      SELECT child.id FROM song_instances child JOIN archived_audio parent ON child.parent_instance_id = parent.id
        WHERE child.source_type IN ('transcoded', 'cached')
    )
    SELECT id FROM archived_audio
  ) AND source_type IN ('transcoded', 'cached')`;
  return `
    INSERT OR IGNORE INTO r2_trash_visible_media(kind, id)
      SELECT 'audio', id FROM song_instances WHERE id = OLD.instance_id AND missing = 0 AND ${archived};
    UPDATE song_instances SET missing = 1 WHERE id = OLD.instance_id AND ${archived};
    INSERT OR IGNORE INTO r2_trash_visible_media(kind, id)
      SELECT 'audio', id FROM song_instances WHERE missing = 0 AND ${archived} AND ${derived};
    UPDATE song_instances SET missing = 1 WHERE missing = 0 AND ${archived} AND ${derived};`;
}

function moveVideoAliasSql(fallback: string, onlyWithAlternate: boolean): string {
  const active = `EXISTS (SELECT 1 FROM storage_entries alias WHERE alias.object_id = OLD.object_id AND ${liveAlias})`;
  const alternate = "EXISTS (SELECT 1 FROM storage_entries alias WHERE alias.object_id = OLD.object_id AND alias.id != OLD.id)";
  const where = `storage_entry_id = OLD.id${onlyWithAlternate ? ` AND ${alternate}` : ""}`;
  return `
    INSERT OR IGNORE INTO r2_trash_visible_media(kind, id)
      SELECT 'video', id FROM videos WHERE ${where} AND missing = 0 AND NOT ${active};
    UPDATE videos SET
        storage_entry_id = COALESCE(
          (SELECT alias.id FROM storage_entries alias WHERE alias.object_id = OLD.object_id AND alias.id != OLD.id
             ORDER BY alias.source_id = '${R2_TRASH_SOURCE_ID}', alias.id LIMIT 1), ${fallback}),
        missing = CASE WHEN ${active} THEN missing ELSE 1 END
      WHERE ${where};`;
}

export const R2_TRASH_TABLES = [
  `CREATE TABLE IF NOT EXISTS r2_trash_items (
    id TEXT PRIMARY KEY,
    root_entry_id TEXT REFERENCES storage_entries(id) ON DELETE SET NULL,
    original_path TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('file', 'folder')),
    file_count INTEGER NOT NULL,
    deleted_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'trashed' CHECK (state IN ('trashed', 'restoring', 'purging'))
  )`,
  "CREATE INDEX IF NOT EXISTS idx_r2_trash_items_deleted ON r2_trash_items (deleted_at DESC, id DESC)",
  "CREATE INDEX IF NOT EXISTS idx_r2_trash_items_root ON r2_trash_items (root_entry_id)",
  `CREATE TABLE IF NOT EXISTS r2_trash_visible_media (
    kind TEXT NOT NULL CHECK (kind IN ('audio', 'video')),
    id TEXT NOT NULL,
    PRIMARY KEY (kind, id)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS r2_trash_objects (
    physical_key TEXT PRIMARY KEY,
    object_id TEXT REFERENCES storage_objects(id) ON DELETE RESTRICT,
    trash_id TEXT NOT NULL REFERENCES r2_trash_items(id) ON DELETE RESTRICT
  )`,
  "CREATE INDEX IF NOT EXISTS idx_r2_trash_objects_item ON r2_trash_objects (trash_id, physical_key)",
  "CREATE INDEX IF NOT EXISTS idx_r2_trash_objects_object ON r2_trash_objects (object_id)",
  "CREATE INDEX IF NOT EXISTS idx_instances_storage_uri ON song_instances (storage_uri)",
  // Cascading deletes otherwise scan these tables once per removed entry, master or instance.
  "CREATE INDEX IF NOT EXISTS idx_storage_entries_companion ON storage_entries(companion_of) WHERE companion_of IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS idx_playlist_songs_master ON playlist_songs(song_master_id)",
  "CREATE INDEX IF NOT EXISTS idx_bookmarks_song ON bookmarks(song_master_id)",
  "CREATE INDEX IF NOT EXISTS idx_transcode_jobs_instance ON transcode_jobs(instance_id)",
  "CREATE INDEX IF NOT EXISTS idx_transcode_jobs_output ON transcode_jobs(output_instance_id) WHERE output_instance_id IS NOT NULL",
];

const restoreDerivedAudio = `SELECT child.id FROM song_instances child JOIN song_instances original
    ON original.id = NEW.instance_id AND original.master_id = child.master_id AND original.missing = 0
   WHERE child.source_type IN ('transcoded', 'cached')`;

const hiddenParent = `
  NOT EXISTS (
    SELECT 1 FROM song_instances live WHERE live.master_id = NEW.master_id AND live.missing = 0
       AND COALESCE(live.source_type, 'original') NOT IN ('transcoded', 'cached')
  ) AND EXISTS (
    WITH RECURSIVE lineage(id) AS (
      SELECT NEW.parent_instance_id
      UNION
      SELECT i.parent_instance_id FROM song_instances i JOIN lineage ON i.id = lineage.id
        WHERE i.parent_instance_id IS NOT NULL
    )
    SELECT 1 FROM storage_entries entry JOIN lineage ON lineage.id = entry.instance_id
      WHERE entry.source_id = '${R2_TRASH_SOURCE_ID}'
  )`;

const triggers = [
  `CREATE TRIGGER IF NOT EXISTS r2_trash_protect_source_update BEFORE UPDATE ON storage_sources
    WHEN OLD.id = '${R2_TRASH_SOURCE_ID}'
    BEGIN SELECT RAISE(ABORT, 'The trash storage source is reserved'); END`,
  `CREATE TRIGGER IF NOT EXISTS r2_trash_protect_source_delete BEFORE DELETE ON storage_sources
    WHEN OLD.id = '${R2_TRASH_SOURCE_ID}'
    BEGIN SELECT RAISE(ABORT, 'The trash storage source is reserved'); END`,
  `CREATE TRIGGER IF NOT EXISTS r2_trash_protect_entry_delete BEFORE DELETE ON storage_entries
    WHEN OLD.source_id = '${R2_TRASH_SOURCE_ID}' AND NOT EXISTS (
      SELECT 1 FROM r2_trash_items WHERE id = substr(OLD.path, 1, instr(OLD.path, '/') - 1) AND state = 'purging'
    )
    BEGIN SELECT RAISE(ABORT, 'The entry is in the trash'); END`,
  `CREATE TRIGGER IF NOT EXISTS r2_trash_protect_entry_update
    BEFORE UPDATE OF parent_id, path, display_name, kind, object_id ON storage_entries
    WHEN OLD.source_id = '${R2_TRASH_SOURCE_ID}' AND NEW.source_id = OLD.source_id AND (
      NEW.parent_id IS NOT OLD.parent_id OR NEW.path IS NOT OLD.path OR NEW.display_name IS NOT OLD.display_name
      OR NEW.kind IS NOT OLD.kind OR NEW.object_id IS NOT OLD.object_id
    )
    BEGIN SELECT RAISE(ABORT, 'The entry is in the trash'); END`,
  `CREATE TRIGGER IF NOT EXISTS r2_trash_hide_media AFTER UPDATE OF source_id ON storage_entries
    WHEN NEW.source_id = '${R2_TRASH_SOURCE_ID}' AND OLD.source_id != NEW.source_id
    BEGIN
      ${hideAudioSql(liveAlias)}
      ${moveVideoAliasSql("NEW.id", false)}
    END`,
  `CREATE TRIGGER IF NOT EXISTS r2_trash_restore_media AFTER UPDATE OF source_id ON storage_entries
    WHEN OLD.source_id = '${R2_TRASH_SOURCE_ID}' AND OLD.source_id != NEW.source_id
    BEGIN
      UPDATE song_instances SET missing = 0 WHERE id = NEW.instance_id
        AND EXISTS (SELECT 1 FROM r2_trash_visible_media WHERE kind = 'audio' AND id = NEW.instance_id);
      DELETE FROM r2_trash_visible_media WHERE kind = 'audio' AND id = NEW.instance_id;
      UPDATE song_instances SET missing = 0 WHERE id IN (${restoreDerivedAudio})
        AND EXISTS (SELECT 1 FROM r2_trash_visible_media WHERE kind = 'audio' AND id = song_instances.id);
      DELETE FROM r2_trash_visible_media WHERE kind = 'audio' AND id IN (${restoreDerivedAudio});
      UPDATE videos SET storage_entry_id = NEW.id,
          missing = CASE WHEN EXISTS (SELECT 1 FROM r2_trash_visible_media WHERE kind = 'video' AND id = videos.id)
                     THEN 0 ELSE missing END
        WHERE storage_entry_id = NEW.id OR storage_entry_id IN (
          SELECT id FROM storage_entries WHERE object_id = NEW.object_id AND source_id = '${R2_TRASH_SOURCE_ID}'
        );
      DELETE FROM r2_trash_visible_media WHERE kind = 'video' AND id IN (
        SELECT id FROM videos WHERE storage_entry_id = NEW.id
      );
    END`,
  `CREATE TRIGGER IF NOT EXISTS r2_trash_hide_deleted_alias BEFORE DELETE ON storage_entries
    WHEN OLD.source_id != '${R2_TRASH_SOURCE_ID}' AND EXISTS (
      SELECT 1 FROM storage_entries WHERE instance_id = OLD.instance_id AND source_id = '${R2_TRASH_SOURCE_ID}'
    )
    BEGIN ${hideAudioSql(liveAlias)} END`,
  `CREATE TRIGGER IF NOT EXISTS r2_trash_keep_deleted_video_alias BEFORE DELETE ON storage_entries
    WHEN EXISTS (SELECT 1 FROM storage_entries WHERE object_id = OLD.object_id AND source_id = '${R2_TRASH_SOURCE_ID}')
    BEGIN ${moveVideoAliasSql("OLD.id", true)} END`,
  `CREATE TRIGGER IF NOT EXISTS r2_trash_protect_audio_delete BEFORE DELETE ON song_instances
    WHEN EXISTS (
      SELECT 1 FROM storage_entries entry WHERE entry.instance_id = OLD.id AND entry.source_id = '${R2_TRASH_SOURCE_ID}'
        AND EXISTS (SELECT 1 FROM r2_trash_items WHERE id = ${trashedEntryItem} AND state != 'purging')
    )
    BEGIN SELECT RAISE(ABORT, 'The audio instance is in the trash'); END`,
  `CREATE TRIGGER IF NOT EXISTS r2_trash_protect_audio_update
    BEFORE UPDATE OF storage_uri, storage_object_id ON song_instances
    WHEN (NEW.storage_uri IS NOT OLD.storage_uri OR NEW.storage_object_id IS NOT OLD.storage_object_id)
      AND EXISTS (SELECT 1 FROM storage_entries WHERE instance_id = OLD.id AND source_id = '${R2_TRASH_SOURCE_ID}')
    BEGIN SELECT RAISE(ABORT, 'The audio instance is in the trash'); END`,
  `CREATE TRIGGER IF NOT EXISTS r2_trash_forget_audio AFTER DELETE ON song_instances
    BEGIN DELETE FROM r2_trash_visible_media WHERE kind = 'audio' AND id = OLD.id; END`,
  `CREATE TRIGGER IF NOT EXISTS r2_trash_forget_video AFTER DELETE ON videos
    BEGIN DELETE FROM r2_trash_visible_media WHERE kind = 'video' AND id = OLD.id; END`,
  ...(["INSERT", "UPDATE OF missing, parent_instance_id"] as const).map(operation =>
    `CREATE TRIGGER IF NOT EXISTS r2_trash_hide_late_derivative_${operation === "INSERT" ? "insert" : "update"}
      AFTER ${operation} ON song_instances
      WHEN NEW.source_type IN ('cached', 'transcoded') AND NEW.missing = 0 AND ${hiddenParent}
      BEGIN
        INSERT OR IGNORE INTO r2_trash_visible_media(kind, id) VALUES ('audio', NEW.id);
        UPDATE song_instances SET missing = 1 WHERE id = NEW.id;
      END`),
  ...(["INSERT", "UPDATE OF object_id"] as const).map(operation =>
    `CREATE TRIGGER IF NOT EXISTS r2_trash_protect_purging_entry_${operation === "INSERT" ? "insert" : "update"}
      BEFORE ${operation} ON storage_entries
      WHEN EXISTS (SELECT 1 FROM r2_trash_objects WHERE object_id = NEW.object_id)
      BEGIN SELECT RAISE(ABORT, 'The storage object is being permanently deleted'); END`),
  ...(["INSERT", "UPDATE OF storage_object_id, storage_uri"] as const).map(operation =>
    `CREATE TRIGGER IF NOT EXISTS r2_trash_protect_purging_audio_${operation === "INSERT" ? "insert" : "update"}
      BEFORE ${operation} ON song_instances
      WHEN EXISTS (
        SELECT 1 FROM r2_trash_objects trash LEFT JOIN storage_objects object ON object.id = trash.object_id
        WHERE trash.object_id = NEW.storage_object_id OR NEW.storage_uri IN ('r2://' || trash.physical_key, 'r2://' || object.legacy_key)
      )
      BEGIN SELECT RAISE(ABORT, 'The storage object is being permanently deleted'); END`),
  `CREATE TRIGGER IF NOT EXISTS r2_trash_protect_purging_object
    BEFORE UPDATE OF physical_key, legacy_key ON storage_objects
    WHEN (NEW.physical_key IS NOT OLD.physical_key OR NEW.legacy_key IS NOT OLD.legacy_key)
      AND (
        EXISTS (SELECT 1 FROM r2_trash_objects WHERE object_id = OLD.id)
        OR (NEW.physical_key IS NOT OLD.physical_key AND EXISTS (
          SELECT 1 FROM storage_entries WHERE source_id = '${R2_TRASH_SOURCE_ID}' AND object_id = OLD.id
        ))
      )
    BEGIN SELECT RAISE(ABORT, 'The storage object is in the trash'); END`,
];

export async function ensureR2TrashSchema(db: D1Database): Promise<void> {
  if (await db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'r2_trash_protect_purging_object'").first()) return;
  await db.batch([...R2_TRASH_TABLES, ...triggers].map(sql => db.prepare(sql)));
}
