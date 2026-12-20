// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

import { listS3Objects, parseS3RootPath, type S3Object } from "../adapters/s3";
import { prepareWork } from "../endpoints/edgesonic/work";
import { isVideoSuffix, prepareObjectVideoScan, type ObjectScannedVideo } from "../media/videos";
import { md5 } from "./md5";
import type { ObjectScanRun, ObjectScanSource } from "./objectScanState";
import { AUDIO_EXT, extOf, guessFromPath } from "./scanMetadata";
import { R2_TRASH_SOURCE_ID } from "./storageTrashSchema";

const PAGE_SIZE = 96;

interface R2Entry {
  id: string;
  source_id: string;
  path: string;
  object_id: string;
  physical_key: string;
  legacy_key: string | null;
  instance_id: string | null;
}

interface AudioFile extends S3Object {
  uri: string;
  suffix: string;
  entry: R2Entry | undefined;
}

interface PriorAudio {
  id: string;
  storage_uri: string;
  source_etag: string | null;
  source_last_modified: number | null;
  size: number | null;
  tag_scanned: number | null;
  missing: number | null;
}

async function listObjectPage(env: Env, source: ObjectScanSource, cursor: string | null) {
  if (source.type === "s3") {
    const { bucket, prefix } = parseS3RootPath(source.root_path ?? "");
    const { objects, nextToken } = await listS3Objects({
      endpoint: source.base_url,
      bucket,
      prefix,
      region: source.region || "us-east-1",
      accessKeyId: source.username ?? "",
      secretAccessKey: source.password ?? "",
    }, cursor ?? undefined, PAGE_SIZE, AbortSignal.timeout(12_000));
    const pathPrefix = prefix ? prefix.replace(/^\/?/, "").replace(/\/?$/, "/") : "";
    return { objects, nextCursor: nextToken, pathPrefix };
  }
  const listing = await env.MUSIC_BUCKET.list({ prefix: "objects/", cursor: cursor ?? undefined, limit: PAGE_SIZE });
  if (listing.truncated && !listing.cursor) throw new Error("R2 returned a truncated page without a cursor");
  return {
    objects: listing.objects.map((object): S3Object => ({
      key: object.key,
      etag: object.etag || null,
      lastModified: object.uploaded ? Math.floor(object.uploaded.getTime() / 1000) : null,
      size: object.size,
    })),
    nextCursor: listing.truncated ? listing.cursor! : null,
    pathPrefix: "",
  };
}

async function findR2Entries(
  db: D1Database, sourceId: string, objects: S3Object[],
): Promise<Map<string, { active: R2Entry[]; inTrash: boolean }>> {
  const byKey = new Map<string, { active: R2Entry[]; inTrash: boolean }>();
  if (objects.length === 0) return byKey;
  const keys = JSON.stringify(objects.map((object) => object.key));
  const matches = await db.prepare(
    `WITH o AS MATERIALIZED (
       SELECT id, physical_key, legacy_key FROM storage_objects WHERE physical_key IN (SELECT value FROM json_each(?))
       UNION
       SELECT id, physical_key, legacy_key FROM storage_objects WHERE legacy_key IN (SELECT value FROM json_each(?)))
     SELECT e.id, e.source_id, e.path, e.object_id, e.instance_id, o.physical_key, o.legacy_key
       FROM o CROSS JOIN storage_entries e ON e.object_id = o.id
      WHERE e.kind = 'file' AND e.source_id IN (?, ?)
      ORDER BY e.id`,
  ).bind(keys, keys, sourceId, R2_TRASH_SOURCE_ID).all<R2Entry>();
  for (const entry of matches.results) {
    for (const key of new Set([entry.physical_key, entry.legacy_key])) {
      if (!key) continue;
      const aliases = byKey.get(key) ?? { active: [], inTrash: false };
      if (entry.source_id === sourceId) aliases.active.push(entry);
      else aliases.inTrash = true;
      byKey.set(key, aliases);
    }
  }
  return byKey;
}

function guardR2Entry(entry: R2Entry, sourceId: string) {
  return {
    sql: `EXISTS (SELECT 1 FROM storage_entries e JOIN storage_objects o ON o.id = e.object_id
                   WHERE e.id = ? AND e.source_id = ? AND e.kind = 'file' AND e.instance_id IS NULL
                     AND e.path = ? AND o.id = ? AND o.physical_key = ?)`,
    bindings: [entry.id, sourceId, entry.path, entry.object_id, entry.physical_key],
  };
}

function writeNewAudio(
  db: D1Database,
  source: ObjectScanSource,
  file: AudioFile,
  logicalPath: string,
  albumIds: Set<string>,
  now: number,
  statements: D1PreparedStatement[],
): string {
  const meta = guessFromPath(logicalPath);
  const artistId = "ar-" + md5(meta.artist).substring(0, 10);
  const albumId = "al-" + md5(meta.artist + " " + meta.album).substring(0, 10);
  const uriDigest = md5(file.uri).substring(0, 10);
  const masterId = "sm-" + uriDigest;
  const instanceId = "si-" + uriDigest;
  albumIds.add(albumId);
  const entry = file.entry;
  const guard = entry ? guardR2Entry(entry, source.id) : null;
  const absent = "NOT EXISTS (SELECT 1 FROM song_instances WHERE source_id = ? AND storage_uri = ?)";
  const where = `WHERE ${absent}${guard ? ` AND ${guard.sql}` : ""}`;
  const binds = [source.id, file.uri, ...(guard?.bindings ?? [])];
  statements.push(
    db.prepare(
      `INSERT OR IGNORE INTO artists (id, name, sort_name, created_at, updated_at)
       SELECT ?, ?, ?, ?, ? ${where}`,
    ).bind(artistId, meta.artist, meta.artist.toLowerCase(), now, now, ...binds),
    db.prepare(
      `INSERT OR IGNORE INTO albums (id, name, sort_name, created_at, updated_at)
       SELECT ?, ?, ?, ?, ? ${where}`,
    ).bind(albumId, meta.album, meta.album.toLowerCase(), now, now, ...binds),
    db.prepare(
      `INSERT OR IGNORE INTO song_masters (id, album_id, artist_id, title, sort_title, track, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ? ${where}`,
    ).bind(masterId, albumId, artistId, meta.title, meta.title.toLowerCase(), meta.track, now, now, ...binds),
    db.prepare(
      `INSERT OR IGNORE INTO song_instances
         (id, master_id, source_id, storage_uri, suffix, size, source_etag, source_last_modified,
          created_at, updated_at${entry ? ", storage_object_id" : ""})
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${entry ? ", ?" : ""} ${where}`,
    ).bind(instanceId, masterId, source.id, file.uri, file.suffix, file.size, file.etag, file.lastModified,
      now, now, ...(entry ? [entry.object_id] : []), ...binds),
  );
  if (entry && guard) {
    statements.push(
      db.prepare(
        `UPDATE storage_objects SET size = ?, etag = COALESCE(?, etag),
                                    last_modified = COALESCE(?, last_modified), updated_at = ?
          WHERE id = ? AND ${guard.sql}`,
      ).bind(file.size, file.etag, file.lastModified, now, entry.object_id, ...guard.bindings),
      db.prepare(
        `UPDATE storage_entries SET instance_id = ?, updated_at = ?
          WHERE id = ? AND ${guard.sql}
            AND EXISTS (SELECT 1 FROM song_instances
                         WHERE id = ? AND source_id = ? AND storage_uri = ? AND storage_object_id = ?)`,
      ).bind(instanceId, now, entry.id, ...guard.bindings, instanceId, source.id, file.uri, entry.object_id),
    );
  }
  return instanceId;
}

const ACTIVE_R2_INSTANCE = `(NOT EXISTS (
    SELECT 1 FROM storage_entries WHERE instance_id = song_instances.id AND source_id = ?
  ) OR EXISTS (
    SELECT 1 FROM storage_entries WHERE instance_id = song_instances.id AND source_id = song_instances.source_id
  ))`;

function prepareAudio(
  db: D1Database,
  run: ObjectScanRun,
  source: ObjectScanSource,
  files: AudioFile[],
  priorByUri: Map<string, PriorAudio>,
  pathPrefix: string,
  now: number,
): { statements: D1PreparedStatement[]; hasWork: boolean } {
  const statements: D1PreparedStatement[] = [];
  const albums = new Set<string>();
  let hasWork = false;

  for (const file of files) {
    const prior = priorByUri.get(file.uri);
    let target: string | undefined;
    if (prior) {
      const tagScanned = prior.tag_scanned ?? 0;
      const isMissing = (prior.missing ?? 0) !== 0;
      const unchanged = run.etag_check && !isMissing && file.etag !== null
        && file.etag === prior.source_etag && file.lastModified !== null
        && file.lastModified === prior.source_last_modified && file.size === prior.size;
      if (unchanged) {
        if (tagScanned === 0) target = prior.id;
      } else {
        const backfillOnly = source.type === "r2" && run.etag_check && !isMissing
          && prior.source_etag === null && prior.source_last_modified === null && prior.size === file.size;
        const guard = source.type === "r2" ? `AND ${ACTIVE_R2_INSTANCE}` : "";
        const binds = source.type === "r2" ? [R2_TRASH_SOURCE_ID] : [];
        statements.push(db.prepare(
          `UPDATE song_instances SET source_etag = ?, source_last_modified = ?, size = ?,
                 suffix = ?, tag_scanned = ?, missing = 0, updated_at = ?
            WHERE id = ? AND source_id = ? AND storage_uri = ?
              AND tag_scanned IS ? AND missing IS ? AND source_etag IS ? AND source_last_modified IS ? AND size IS ?
              ${guard}`,
        ).bind(file.etag, file.lastModified, file.size, file.suffix, backfillOnly ? tagScanned : 0,
          now, prior.id, source.id, file.uri, prior.tag_scanned, prior.missing, prior.source_etag,
          prior.source_last_modified, prior.size, ...binds));
        if (!backfillOnly || tagScanned === 0) target = prior.id;
      }
    } else if (source.mode !== "sync_only") {
      const r2Path = file.entry?.path;
      const s3Path = pathPrefix && file.key.startsWith(pathPrefix) ? file.key.slice(pathPrefix.length) : file.key;
      const logicalPath = source.type === "r2" ? r2Path : s3Path;
      if (logicalPath) target = writeNewAudio(db, source, file, logicalPath, albums, now, statements);
    }
    if (run.dispatch_metadata && target) {
      const dispatch = prepareWork(db, {
        taskType: "metadata",
        payload: { instanceId: target, sourceUri: file.uri, suffix: file.suffix, size: file.size },
        requiredCaps: ["music-metadata"],
        priority: 5,
        dedupKey: target,
        upsert: !run.etag_check,
      }, {
        sql: `EXISTS (SELECT 1 FROM song_instances
                        WHERE id = ? AND source_id = ? AND storage_uri = ? AND missing = 0)`,
        bindings: [target, source.id, file.uri],
      });
      statements.push(dispatch.statement);
      hasWork = true;
    }
  }
  if (albums.size > 0) {
    statements.push(db.prepare(
      `UPDATE albums SET
         song_count = (SELECT COUNT(*) FROM song_masters WHERE album_id = albums.id),
         size = (SELECT COALESCE(SUM(si.size), 0) FROM song_instances si
                 JOIN song_masters sm ON sm.id = si.master_id WHERE sm.album_id = albums.id),
         updated_at = ?
       WHERE id IN (SELECT value FROM json_each(?))`,
    ).bind(now, JSON.stringify([...albums])));
  }
  return { statements, hasWork };
}

export async function prepareObjectPage(
  env: Env, db: D1Database, run: ObjectScanRun, source: ObjectScanSource,
) {
  const { objects, nextCursor, pathPrefix } = await listObjectPage(env, source, run.cursor);
  if (nextCursor !== null && nextCursor === run.cursor) throw new Error("Object storage repeated the scan cursor");
  if (objects.length > PAGE_SIZE) throw new Error("Object storage exceeded the requested page size");
  const entries = source.type === "r2" ? await findR2Entries(db, source.id, objects) : null;
  const audio: AudioFile[] = [];
  const videos: ObjectScannedVideo[] = [];
  const archivedUris: string[] = [];
  let archivedAudioCount = 0;
  let listingHadItems = false;

  for (const file of objects) {
    const aliases = entries?.get(file.key);
    listingHadItems = true;
    const suffix = extOf(file.key);
    const uri = source.type === "r2" ? `r2://${file.key}` : `s3://${source.id}/${file.key}`;
    if (aliases?.inTrash && aliases.active.length === 0) {
      if (AUDIO_EXT.has(suffix)) {
        archivedAudioCount++;
        archivedUris.push(uri);
      } else if (isVideoSuffix(suffix)) {
        archivedUris.push(uri);
      }
      continue;
    }
    if (AUDIO_EXT.has(suffix)) {
      const objectId = /^objects\/(obj_[0-9a-f]{16})\.[^./]+$/i.exec(file.key)?.[1];
      const entry = aliases?.active.find((candidate) => candidate.instance_id === null
        && candidate.object_id === objectId && candidate.physical_key === file.key);
      audio.push({ ...file, suffix, uri, entry });
    } else if (isVideoSuffix(suffix)) {
      const entry = aliases?.active[0];
      if (source.type === "r2" && !entry) continue;
      videos.push({
        path: entry?.path ?? file.key,
        uri: entry ? `r2://${entry.physical_key}` : uri,
        suffix, size: file.size, etag: file.etag, lastModified: file.lastModified,
        entry: entry ? { id: entry.id, objectId: entry.object_id, physicalKey: entry.physical_key } : undefined,
      });
    }
  }
  const now = Math.floor(Date.now() / 1000);
  const [previousAudio, videoStatements] = await Promise.all([
    audio.length > 0 ? db.prepare(
      `SELECT id, storage_uri, source_etag, source_last_modified, size, tag_scanned, missing
        FROM song_instances WHERE source_id = ? AND storage_uri IN (SELECT value FROM json_each(?))
        ORDER BY id`,
    ).bind(source.id, JSON.stringify(audio.map((file) => file.uri))).all<PriorAudio>() : null,
    prepareObjectVideoScan(db, source.id, videos, now, source.mode),
  ]);
  const priorByUri = new Map(previousAudio?.results.map((prior) => [prior.storage_uri, prior]) ?? []);
  const { statements, hasWork } = prepareAudio(db, run, source, audio, priorByUri, pathPrefix, now);
  statements.push(...videoStatements);
  return {
    statements, hasWork, audioCount: audio.length + archivedAudioCount, objectCount: objects.length, listingHadItems, nextCursor,
    seenUris: [...audio.map((file) => file.uri), ...videos.map((file) => file.uri), ...archivedUris],
  };
}
