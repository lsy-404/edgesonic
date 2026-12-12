import { splitR2LogicalPath, type R2EntryWithObject } from "./storageResolver";
import {
  ensureR2TrashSchema, R2_HARD_DELETE_KEY_PREFIX, R2_PURGE_KEY_PREFIX, R2_TRASH_SOURCE_ID,
} from "./storageTrashSchema";

type TrashState = "trashed" | "restoring" | "purging";
interface TrashRow {
  id: string;
  original_path: string;
  kind: "file" | "folder";
  file_count: number;
  deleted_at: number;
  state: TrashState;
}

export const TRASH_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const PAGE_SIZE = 50;
const MAX_PURGE_PAGES = 10;
const PURGE_BATCH_SIZE = 100;
const R2_WRITE_PATH_PREFIX = "r2:write-path:";
const R2_WRITE_PATH_SECONDS = 3600;

export interface R2PathWriteLease {
  key: string;
  token: string;
}

export async function acquireR2PathWrite(
  db: D1Database,
  path: string,
  expected: Pick<R2EntryWithObject, "id" | "object_id">,
): Promise<R2PathWriteLease | null> {
  const key = R2_WRITE_PATH_PREFIX + path;
  const token = crypto.randomUUID();
  const result = await db.prepare(
    `INSERT INTO kv_store (key, value, updated_at)
     SELECT ?1, ?2, unixepoch() WHERE EXISTS (
       SELECT 1 FROM storage_entries WHERE source_id = 'r2-local' AND path = ?3 AND id = ?4 AND object_id IS ?5
     ) AND NOT EXISTS (SELECT 1 FROM kv_store WHERE key = '${R2_HARD_DELETE_KEY_PREFIX}' || ?5)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
       WHERE kv_store.updated_at <= unixepoch() - ${R2_WRITE_PATH_SECONDS}`,
  ).bind(key, token, path, expected.id, expected.object_id).run();
  return result.meta.changes === 1 ? { key, token } : null;
}

export async function renewR2PathWrite(db: D1Database, lease: R2PathWriteLease): Promise<boolean> {
  const result = await db.prepare(
    `UPDATE kv_store SET updated_at = unixepoch() WHERE key = ? AND value = ?
       AND updated_at > unixepoch() - ${R2_WRITE_PATH_SECONDS}`,
  ).bind(lease.key, lease.token).run();
  return result.meta.changes === 1;
}

export async function releaseR2PathWrite(db: D1Database, lease: R2PathWriteLease): Promise<void> {
  await db.prepare("DELETE FROM kv_store WHERE key = ? AND value = ?").bind(lease.key, lease.token).run();
}

function present(row: TrashRow) {
  return {
    id: row.id,
    path: row.original_path,
    kind: row.kind,
    fileCount: row.file_count,
    deletedAt: row.deleted_at,
    purging: row.state === "purging",
  };
}

export async function listR2Trash(db: D1Database, cursor?: string) {
  let beforeTime: number | null = null;
  let beforeId = "";
  if (cursor !== undefined) {
    const parts = /^(\d{1,15})\.(.+)$/.exec(cursor);
    if (!parts || !TRASH_ID_PATTERN.test(parts[2])) return null;
    beforeTime = Number(parts[1]);
    beforeId = parts[2];
  }
  await ensureR2TrashSchema(db);
  const { results } = await db.prepare(
    `SELECT id, original_path, kind, file_count, deleted_at, state
       FROM r2_trash_items WHERE ?1 IS NULL OR (deleted_at, id) < (?1, ?2)
       ORDER BY deleted_at DESC, id DESC LIMIT ?3`,
  ).bind(beforeTime, beforeId, PAGE_SIZE + 1).all<TrashRow>();
  const last = results[PAGE_SIZE - 1];
  return {
    items: results.slice(0, PAGE_SIZE).map(present),
    nextCursor: results.length > PAGE_SIZE ? `${last.deleted_at}.${last.id}` : null,
  };
}

export async function moveR2ToTrash(
  db: D1Database,
  path: string,
  expected: { entryId: string; key?: never } | { key: string; entryId?: never },
): Promise<string | null> {
  await ensureR2TrashSchema(db);
  const id = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  // Keep the recursive parent as the outer loop so each step looks up children by parent_id.
  const results = await db.batch([
    db.prepare(
      `INSERT INTO storage_sources (id, type, name, base_url, enabled)
       VALUES ('${R2_TRASH_SOURCE_ID}', 'r2', 'Trash', '', 0) ON CONFLICT(id) DO NOTHING`,
    ),
    db.prepare(
      `WITH RECURSIVE subtree(id, object_id, kind, path) AS (
         SELECT entry.id, entry.object_id, entry.kind, entry.path FROM storage_entries entry
           LEFT JOIN storage_objects object ON object.id = entry.object_id
           WHERE entry.source_id = 'r2-local' AND entry.path = ?2
             AND ((entry.kind = 'folder' AND entry.id = ?3) OR (entry.kind = 'file' AND object.physical_key = ?4))
         UNION ALL
         SELECT child.id, child.object_id, child.kind, child.path FROM subtree parent
           CROSS JOIN storage_entries child WHERE child.parent_id = parent.id AND child.source_id = 'r2-local'
       )
       INSERT INTO r2_trash_items (id, root_entry_id, original_path, kind, file_count, deleted_at)
       SELECT ?1, entry.id, entry.path, entry.kind, (SELECT COUNT(*) FROM subtree WHERE kind = 'file'), ?5
         FROM storage_entries entry WHERE entry.source_id = 'r2-local' AND entry.path = ?2
           AND entry.id IN (SELECT id FROM subtree)
           AND NOT EXISTS (
             SELECT 1 FROM subtree JOIN kv_store lock ON lock.key = '${R2_HARD_DELETE_KEY_PREFIX}' || subtree.object_id
               OR (lock.key = '${R2_WRITE_PATH_PREFIX}' || subtree.path AND lock.updated_at > unixepoch() - ${R2_WRITE_PATH_SECONDS})
           )`,
    ).bind(id, path, expected.entryId ?? null, expected.key ?? null, now),
    db.prepare(
      `WITH RECURSIVE subtree(id, root_entry_id) AS (
         SELECT root_entry_id, root_entry_id FROM r2_trash_items WHERE id = ?1
         UNION ALL
         SELECT child.id, parent.root_entry_id FROM subtree parent
           CROSS JOIN storage_entries child WHERE child.parent_id = parent.id AND child.source_id = 'r2-local'
       )
       UPDATE storage_entries SET source_id = '${R2_TRASH_SOURCE_ID}', path = ?1 || '/' || path,
         parent_id = CASE WHEN id = (SELECT root_entry_id FROM r2_trash_items WHERE id = ?1) THEN NULL ELSE parent_id END,
         display_name = CASE WHEN id = (SELECT root_entry_id FROM r2_trash_items WHERE id = ?1) THEN ?1 ELSE display_name END
       WHERE id IN (SELECT id FROM subtree)`,
    ).bind(id),
  ]);
  return results[1].meta.changes ? id : null;
}

export async function restoreR2Trash(db: D1Database, id: string): Promise<"restored" | "conflict" | "purging" | "missing"> {
  await ensureR2TrashSchema(db);
  const item = await db.prepare("SELECT original_path, state FROM r2_trash_items WHERE id = ?")
    .bind(id).first<Pick<TrashRow, "original_path" | "state">>();
  if (!item) return "missing";
  if (item.state !== "trashed") return "purging";
  const { parentPath, displayName } = splitR2LogicalPath(item.original_path);
  const parents = [];
  let ancestor = "";
  for (const name of parentPath ? parentPath.split("/") : []) {
    const path = ancestor ? `${ancestor}/${name}` : name;
    parents.push({ id: `se-${crypto.randomUUID().replace(/-/g, "")}`, path, name, parent: ancestor });
    ancestor = path;
  }
  const ancestorData = JSON.stringify(parents);
  const prefix = `${id}/`;
  const end = `${id}0`;
  const results = await db.batch([
    db.prepare(
      `UPDATE r2_trash_items SET state = 'restoring' WHERE id = ?1 AND state = 'trashed'
         AND NOT EXISTS (
           SELECT 1 FROM storage_entries trash
             JOIN storage_entries current ON current.source_id = 'r2-local'
               AND current.path = substr(trash.path, length(?2) + 1)
            WHERE trash.source_id = '${R2_TRASH_SOURCE_ID}' AND trash.path >= ?2 AND trash.path < ?3
         )
         AND NOT EXISTS (
           SELECT 1 FROM storage_entries current
            WHERE current.source_id = 'r2-local' AND current.kind != 'folder'
              AND current.path IN (SELECT json_extract(value, '$.path') FROM json_each(?4))
         )`,
    ).bind(id, prefix, end, ancestorData),
    db.prepare(
      `WITH ancestors AS (
         SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.path') AS path,
                json_extract(value, '$.name') AS name, json_extract(value, '$.parent') AS parent
           FROM json_each(?2)
       )
       INSERT INTO storage_entries (id, source_id, parent_id, path, display_name, kind)
       SELECT ancestor.id, 'r2-local', COALESCE(existing_parent.id, new_parent.id), ancestor.path, ancestor.name, 'folder'
         FROM ancestors ancestor
         LEFT JOIN storage_entries existing_parent ON existing_parent.source_id = 'r2-local' AND existing_parent.path = ancestor.parent
         LEFT JOIN ancestors new_parent ON new_parent.path = ancestor.parent
         WHERE EXISTS (SELECT 1 FROM r2_trash_items WHERE id = ?1 AND state = 'restoring')
         ON CONFLICT(source_id, path) DO NOTHING`,
    ).bind(id, ancestorData),
    db.prepare(
      `UPDATE storage_entries SET source_id = 'r2-local', path = substr(path, length(?2) + 1),
         parent_id = CASE WHEN id = (SELECT root_entry_id FROM r2_trash_items WHERE id = ?1)
           THEN (SELECT id FROM storage_entries WHERE source_id = 'r2-local' AND path = ?4) ELSE parent_id END,
         display_name = CASE WHEN id = (SELECT root_entry_id FROM r2_trash_items WHERE id = ?1) THEN ?5 ELSE display_name END
       WHERE source_id = '${R2_TRASH_SOURCE_ID}' AND path >= ?2 AND path < ?3
         AND EXISTS (SELECT 1 FROM r2_trash_items WHERE id = ?1 AND state = 'restoring')`,
    ).bind(id, prefix, end, parentPath, displayName),
    db.prepare("DELETE FROM r2_trash_items WHERE id = ? AND state = 'restoring'").bind(id),
  ]);
  if (results[0].meta.changes) return "restored";
  const current = await db.prepare("SELECT state FROM r2_trash_items WHERE id = ?").bind(id).first<{ state: TrashState }>();
  return current?.state === "purging" ? "purging" : current ? "conflict" : "missing";
}

const RETIRING_ENTRIES = `
  SELECT id, object_id, instance_id FROM storage_entries
    WHERE source_id = '${R2_TRASH_SOURCE_ID}' AND path >= ?2 AND path < ?3
      AND EXISTS (SELECT 1 FROM r2_trash_items WHERE id = ?1 AND state = 'purging')`;

const RETIRING_INSTANCES = `
  WITH RECURSIVE retiring AS (${RETIRING_ENTRIES}),
  retiring_originals AS (
    SELECT DISTINCT retiring.instance_id AS id FROM retiring WHERE retiring.instance_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM storage_entries other WHERE other.instance_id = retiring.instance_id
          AND other.id NOT IN (SELECT id FROM retiring)
      )
  ),
  retiring_instances(id) AS (
    SELECT id FROM retiring_originals
    UNION
    SELECT child.id FROM song_instances child JOIN retiring_instances parent ON child.parent_instance_id = parent.id
      WHERE child.source_type IN ('transcoded', 'cached')
        AND NOT EXISTS (SELECT 1 FROM storage_entries WHERE instance_id = child.id)
        AND NOT EXISTS (
          SELECT 1 FROM song_instances available WHERE available.master_id = child.master_id
            AND available.missing = 0 AND COALESCE(available.source_type, 'original') NOT IN ('transcoded', 'cached')
            AND available.id NOT IN (SELECT id FROM retiring_originals)
        )
  )`;

async function beginPurge(db: D1Database, id: string): Promise<void> {
  const prefix = `${id}/`;
  const end = `${id}0`;
  const albumPrefix = `r2:purge-album:${prefix}`;
  const albumEnd = `r2:purge-album:${end}`;
  const affectedAlbums = "SELECT value FROM kv_store WHERE key >= ?1 AND key < ?2";
  const emptyAlbums = `SELECT id FROM albums WHERE id IN (${affectedAlbums})
    AND NOT EXISTS (SELECT 1 FROM song_masters WHERE album_id = albums.id)`;
  await db.batch([
    db.prepare("UPDATE r2_trash_items SET state = 'purging' WHERE id = ? AND state = 'trashed'").bind(id),
    db.prepare(
      `INSERT INTO r2_trash_objects (physical_key, object_id, trash_id)
       SELECT DISTINCT object.physical_key, object.id, ?1 FROM (${RETIRING_ENTRIES}) entry
         JOIN storage_objects object ON object.id = entry.object_id
       ON CONFLICT(physical_key) DO NOTHING`,
    ).bind(id, prefix, end),
    db.prepare(`${RETIRING_INSTANCES}
      INSERT INTO r2_trash_objects (physical_key, object_id, trash_id)
        SELECT substr(instance.storage_uri, 6), object.id, ?1 FROM song_instances instance
          LEFT JOIN storage_objects object ON object.physical_key = substr(instance.storage_uri, 6)
         WHERE instance.source_type IN ('transcoded', 'cached') AND instance.storage_uri LIKE 'r2://_%'
           AND instance.id IN (SELECT id FROM retiring_instances)
        ON CONFLICT(physical_key) DO NOTHING`,
    ).bind(id, prefix, end),
    db.prepare(`${RETIRING_INSTANCES}
      DELETE FROM transcode_jobs WHERE instance_id IN (SELECT id FROM retiring_instances)`).bind(id, prefix, end),
    db.prepare(`${RETIRING_INSTANCES}
      UPDATE transcode_jobs SET output_instance_id = NULL WHERE output_instance_id IN (SELECT id FROM retiring_instances)`,
    ).bind(id, prefix, end),
    db.prepare(`${RETIRING_INSTANCES}
      UPDATE work_queue SET status = 'canceled', claimed_by = NULL, claimed_at = NULL, heartbeat_at = NULL,
        error_message = 'canceled: file permanently deleted'
      WHERE status IN ('queued', 'claimed') AND json_valid(payload)
        AND json_extract(payload, '$.instanceId') IN (SELECT id FROM retiring_instances)`,
    ).bind(id, prefix, end),
    // Capture the affected albums before deleting their instances in the same transaction.
    db.prepare(`${RETIRING_INSTANCES}
      INSERT INTO kv_store (key, value)
      SELECT DISTINCT ?4 || master.album_id, master.album_id FROM retiring_instances retiring
        JOIN song_instances instance ON instance.id = retiring.id
        JOIN song_masters master ON master.id = instance.master_id`,
    ).bind(id, prefix, end, albumPrefix),
    db.prepare(`${RETIRING_INSTANCES}
      DELETE FROM song_masters WHERE id IN (
        SELECT master_id FROM song_instances WHERE id IN (SELECT id FROM retiring_instances)
      ) AND NOT EXISTS (
        SELECT 1 FROM song_instances WHERE master_id = song_masters.id
          AND id NOT IN (SELECT id FROM retiring_instances)
      )`,
    ).bind(id, prefix, end),
    db.prepare(`${RETIRING_INSTANCES}
      DELETE FROM song_instances WHERE id IN (SELECT id FROM retiring_instances)`).bind(id, prefix, end),
    db.prepare(
      `UPDATE albums SET
         song_count = (SELECT COUNT(*) FROM song_masters WHERE album_id = albums.id),
         duration = (SELECT COALESCE(SUM(duration), 0) FROM song_masters WHERE album_id = albums.id),
         size = (SELECT COALESCE(SUM(instance.size), 0) FROM song_instances instance
                 JOIN song_masters master ON master.id = instance.master_id WHERE master.album_id = albums.id),
         updated_at = unixepoch()
       WHERE id IN (${affectedAlbums})`,
    ).bind(albumPrefix, albumEnd),
    db.prepare(
      `WITH empty AS MATERIALIZED (${emptyAlbums})
       DELETE FROM album_display_groups WHERE id IN (
         SELECT group_id FROM album_display_group_members
         WHERE group_id IN (SELECT group_id FROM album_display_group_members WHERE album_id IN empty)
         GROUP BY group_id HAVING COUNT(*) FILTER (WHERE album_id NOT IN empty) < 2
       )`,
    ).bind(albumPrefix, albumEnd),
    db.prepare(`DELETE FROM album_display_group_members WHERE album_id IN (${emptyAlbums})`).bind(albumPrefix, albumEnd),
    db.prepare(`DELETE FROM albums WHERE id IN (${emptyAlbums})`).bind(albumPrefix, albumEnd),
    db.prepare("DELETE FROM kv_store WHERE key >= ?1 AND key < ?2").bind(albumPrefix, albumEnd),
    db.prepare(`DELETE FROM storage_entries WHERE id IN (SELECT id FROM (${RETIRING_ENTRIES}))`).bind(id, prefix, end),
    db.prepare(
      `DELETE FROM r2_trash_objects WHERE trash_id = ? AND (
         EXISTS (SELECT 1 FROM storage_entries WHERE object_id = r2_trash_objects.object_id)
         OR EXISTS (SELECT 1 FROM song_instances WHERE storage_object_id = r2_trash_objects.object_id)
         OR EXISTS (SELECT 1 FROM song_instances WHERE storage_uri = 'r2://' || r2_trash_objects.physical_key)
         OR EXISTS (
           SELECT 1 FROM storage_objects object JOIN song_instances instance ON instance.storage_uri = 'r2://' || object.legacy_key
            WHERE object.id = r2_trash_objects.object_id
         )
         OR EXISTS (SELECT 1 FROM videos WHERE source_id = 'r2-local' AND storage_uri = 'r2://' || r2_trash_objects.physical_key)
       )`,
    ).bind(id),
    db.prepare(
      `INSERT INTO kv_store (key, value)
       SELECT '${R2_PURGE_KEY_PREFIX}' || physical_key, trash_id FROM r2_trash_objects
        WHERE trash_id = ? ON CONFLICT(key) DO NOTHING`,
    ).bind(id),
  ]);
}

export async function purgeR2Trash(env: Env, id: string): Promise<"done" | "pending" | "missing"> {
  const db = env.DB;
  await ensureR2TrashSchema(db);
  const item = await db.prepare("SELECT state FROM r2_trash_items WHERE id = ?").bind(id).first<{ state: TrashState }>();
  if (!item) return "missing";
  if (item.state === "trashed") await beginPurge(db, id);
  for (let page = 0; page < MAX_PURGE_PAGES; page++) {
    const { results } = await db.prepare(
      `SELECT object_id, physical_key FROM r2_trash_objects
        WHERE trash_id = ? ORDER BY physical_key LIMIT ?`,
    ).bind(id, PURGE_BATCH_SIZE).all<{ object_id: string | null; physical_key: string }>();
    if (!results.length) break;
    const keys = results.map(row => row.physical_key);
    const ids = JSON.stringify(results.flatMap(row => row.object_id ? [row.object_id] : []));
    const keyData = JSON.stringify(keys);
    await env.MUSIC_BUCKET.delete(keys);
    await db.batch([
      db.prepare("DELETE FROM r2_trash_objects WHERE trash_id = ? AND physical_key IN (SELECT value FROM json_each(?))")
        .bind(id, keyData),
      db.prepare("DELETE FROM storage_objects WHERE id IN (SELECT value FROM json_each(?))")
        .bind(ids),
      db.prepare("DELETE FROM kv_store WHERE value = ? AND key IN (SELECT ? || value FROM json_each(?))")
        .bind(id, R2_PURGE_KEY_PREFIX, keyData),
    ]);
  }
  await db.prepare(
    `DELETE FROM r2_trash_items WHERE id = ?1 AND state = 'purging'
      AND NOT EXISTS (SELECT 1 FROM r2_trash_objects WHERE trash_id = ?1)`,
  ).bind(id).run();
  const remaining = await db.prepare("SELECT id FROM r2_trash_items WHERE id = ?").bind(id).first<{ id: string }>();
  return remaining ? "pending" : "done";
}

export async function r2TrashBlocksDirectRead(db: D1Database, physicalKey: string): Promise<boolean> {
  return !!await db.prepare(
    `SELECT 1 AS unavailable WHERE EXISTS (
       SELECT 1 FROM kv_store WHERE key = '${R2_PURGE_KEY_PREFIX}' || ?1
     ) OR EXISTS (
       SELECT 1 FROM storage_objects object WHERE (object.physical_key = ?1 OR object.legacy_key = ?1)
         AND EXISTS (SELECT 1 FROM storage_entries WHERE object_id = object.id AND source_id = '${R2_TRASH_SOURCE_ID}')
         AND NOT EXISTS (SELECT 1 FROM storage_entries WHERE object_id = object.id AND source_id != '${R2_TRASH_SOURCE_ID}')
         AND NOT EXISTS (
           SELECT 1 FROM song_instances WHERE missing = 0
             AND (storage_object_id = object.id OR storage_uri = 'r2://' || ?1)
         )
     ) OR (
       EXISTS (
         WITH RECURSIVE lineage(id) AS (
           SELECT parent_instance_id FROM song_instances
             WHERE storage_uri = 'r2://' || ?1 AND source_type IN ('cached', 'transcoded') AND missing = 1
           UNION
           SELECT i.parent_instance_id FROM song_instances i JOIN lineage ON i.id = lineage.id
             WHERE i.parent_instance_id IS NOT NULL
         )
         SELECT 1 FROM storage_entries entry JOIN lineage ON lineage.id = entry.instance_id
           WHERE entry.source_id = '${R2_TRASH_SOURCE_ID}'
       ) AND NOT EXISTS (SELECT 1 FROM song_instances WHERE storage_uri = 'r2://' || ?1 AND missing = 0)
     )`,
  ).bind(physicalKey).first();
}

export async function lockR2HardDelete(
  db: D1Database, objectId: string, scope: string[] | { instanceId: string } | { masterId: string },
): Promise<boolean> {
  const entryIds = Array.isArray(scope) ? scope.slice().sort() : [];
  const instanceId = "instanceId" in scope ? scope.instanceId : null;
  const masterId = "masterId" in scope ? scope.masterId : null;
  const result = await db.prepare(
    `INSERT INTO kv_store (key, value)
     SELECT '${R2_HARD_DELETE_KEY_PREFIX}' || ?1, COALESCE(?3, ?4, ?2)
       WHERE (?3 IS NOT NULL OR ?4 IS NOT NULL OR EXISTS (
         SELECT 1 FROM storage_entries WHERE object_id = ?1 AND source_id = 'r2-local'
           AND id IN (SELECT value FROM json_each(?2))
       ))
       AND NOT EXISTS (
         SELECT 1 FROM storage_entries entry WHERE object_id = ?1 AND (
           source_id != 'r2-local'
           OR (?3 IS NULL AND ?4 IS NULL AND id NOT IN (SELECT value FROM json_each(?2)))
           OR (?3 IS NOT NULL AND instance_id IS NOT ?3)
           OR (?4 IS NOT NULL AND NOT EXISTS (
                SELECT 1 FROM song_instances WHERE id = entry.instance_id AND master_id = ?4
           ))
           OR EXISTS (SELECT 1 FROM kv_store lock WHERE lock.key = '${R2_WRITE_PATH_PREFIX}' || entry.path
                        AND lock.updated_at > unixepoch() - ${R2_WRITE_PATH_SECONDS})
         )
       )
       AND (?4 IS NULL OR NOT EXISTS (
         SELECT 1 FROM song_instances si JOIN storage_objects object ON object.id = ?1
           WHERE si.master_id != ?4 AND (
             si.storage_object_id = object.id OR si.storage_uri IN ('r2://' || object.physical_key, 'r2://' || object.legacy_key)
           )
       ))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE kv_store.value = excluded.value`,
  ).bind(objectId, JSON.stringify(entryIds), instanceId, masterId).run();
  return result.meta.changes === 1;
}

export async function unlockR2HardDelete(db: D1Database, objectId: string): Promise<void> {
  await db.prepare("DELETE FROM kv_store WHERE key = ?").bind(R2_HARD_DELETE_KEY_PREFIX + objectId).run();
}
