import { mcpPrincipal } from "../../mcp/context";
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <https://www.gnu.org/licenses/>.

import { Hono, type MiddlewareHandler } from "hono";
import { permissionMiddleware } from "../../auth";
import { hasPermission } from "../../utils/permissions";
import { createR2Adapter } from "../../adapters/r2";
import { createWebDAVAdapter } from "../../adapters/webdav";
import { urlAdapter } from "../../adapters/url";
import { createSubsonicAdapter } from "../../adapters/subsonic";
import { encodePath } from "./scan";
import { srcBaseUrl, type SourceRow } from "../../utils/slices";
import { PayloadTooLargeError, limitReadableStream } from "../../utils/streamLimit";
import { copyR2Object } from "../../utils/r2ObjectCopy";
import { isVideoSuffix, registerUploadedVideo, videoContentType } from "../../media/videos";
import type { User } from "../../types/entities";

type FilesContext = { Bindings: Env; Variables: { user: User; r2PathWrite?: R2PathWriteLease } };
export const filesRoutes = new Hono<FilesContext>();
const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;

// ── Global Files API Security Guard ──────────────────────────────────────
// All /storage/files/* operations require admin privileges (level 2+).
// This prevents level 0/1 users from accessing file management entirely.
filesRoutes.use("*", async (c, next) => {
  const user = c.get("user");
  if (user.level < 2) {
    return c.json({
      ok: false,
      error: "File operations require admin privileges (level 2+)",
    }, 403);
  }
  return next();
});

// ── Upload (raw body stream — studio-style) ──────────────────────────────
// POST /rest/files/upload?name=file.mp3&source=r2|webdav&path=Album&conflict=error|overwrite|rename
//
// Upload uses the requested root-relative logical path on R2 (no more _uploads/
// placeholder album). We create a placeholder song instance. Browser uploads
// parse locally and submit with a short-lived capability; API uploads and
// failed direct parses use the durable worker queue.
import { isDemoMode, demoMaxUploadBytes, r2MaxStorageBytes, demoR2TotalBytes, allowAllFileTypes, isAudioSuffix, isCompanionSuffix } from "../../utils/demoMode";
import { getProfile } from "../../transcode/profiles";
import { preBakeProfile } from "../../transcode/preBake";
import {
  R2_SOURCE_ID,
  ensureR2Folder,
  findR2EntryByKey,
  findR2EntryByPath,
  prepareR2FileEntry,
  registerR2Object,
  stableR2Uri,
} from "../../utils/storageResolver";
import { createStableObjectId, createStableObjectKey, splitEntryPath } from "../../utils/storageObjects";
import { issueUploadMetadataCapability, verifyUploadMetadataCapability } from "../../utils/uploadMetadataCapability";
import { acquireUploadPathLease, enqueueUploadMetadata, markUploadMetadataPending, releaseUploadMetadataLease, type UploadMetadataLease } from "../../utils/uploadMetadataQueue";
import {
  acquireR2PathWrite, listR2Trash, lockR2HardDelete, moveR2ToTrash, purgeR2Trash, r2TrashBlocksDirectRead,
  releaseR2PathWrite, renewR2PathWrite, restoreR2Trash, TRASH_ID_PATTERN, unlockR2HardDelete, type R2PathWriteLease,
} from "../../utils/storageTrash";
import { R2_TRASH_SOURCE_ID } from "../../utils/storageTrashSchema";

const releaseR2Path: MiddlewareHandler<FilesContext> = async (c, next) => {
  try {
    await next();
  } finally {
    const lease = c.get("r2PathWrite");
    if (lease) await releaseR2PathWrite(c.env.DB, lease).catch(error => console.error("[files] could not release R2 path", error));
  }
};

filesRoutes.post("/files/upload", permissionMiddleware("upload"), releaseR2Path, async (c) => {
  const env = c.env as Env;
  const name = c.req.query("name");
  const source = c.req.query("source") || "r2";
  const path = c.req.query("path") || "";

  const rawBody = c.req.raw.body;
  const cleanPath = normalizeUploadPath(path);
  if (!rawBody || !name || !isSafeUploadName(name) || cleanPath === null || (source !== "r2" && source !== "webdav")) {
    return c.json({ ok: false, error: "Missing file body or name" }, 400);
  }

  const contentLength = c.req.header("Content-Length");
  let sizeHeader = parseInt(contentLength || "0", 10);
  if (source === "r2") {
    if (contentLength === undefined) {
      return c.json({ ok: false, error: "Content-Length is required" }, 411);
    }
    if (!/^\d+$/.test(contentLength)) {
      return c.json({ ok: false, error: "Invalid Content-Length" }, 400);
    }
    sizeHeader = Number(contentLength);
    if (!Number.isSafeInteger(sizeHeader)) {
      return c.json({ ok: false, error: "Invalid Content-Length" }, 400);
    }
  }

  const suffix = name.split(".").pop() || "bin";
  const declaredContentType = (c.req.header("Content-Type") || "")
    .split(";", 1)[0].trim().toLowerCase();
  // MP4 is shared by audio and video; only an explicit audio MIME opts into
  // the audio pipeline. Generic MP4 uploads remain in the video catalog.
  const audioMp4 = suffix.toLowerCase() === "mp4" && declaredContentType.startsWith("audio/");
  const isVideo = isVideoSuffix(suffix) && !audioMp4;
  const contentType = isVideo
    ? videoContentType(suffix)
    : normalizeUploadContentType(c.req.header("Content-Type"), suffix);
  // Lyric sidecars, text and images ride along with the music they belong to;
  // everything else about this request (D1 rows, tag parsing, transcodes) is
  // audio-only.
  const isAudio = isAudioSuffix(suffix) && (!isVideo || audioMp4);
  // D1 owns the logical path. R2 receives a fresh immutable object key.
  const requestedPath = (cleanPath ? cleanPath + "/" : "") + name;

  const db = env.DB;
  const now = Math.floor(Date.now() / 1000);
  const cap = isDemoMode(env) ? demoMaxUploadBytes(env) : MAX_UPLOAD_BYTES;
  if (sizeHeader > cap) return c.json({ ok: false, error: "Payload too large" }, 413);

  // File-type gate. Audio plus the companion types (lyrics / text / images)
  // are always accepted. Operators can flip allow_all_file_types to "1" to
  // accept anything else too; demo mode locks that row so a visitor can't.
  const allowAll = await allowAllFileTypes(env);
  if (!allowAll && !isAudio && !isVideo && !isCompanionSuffix(suffix)) {
    return c.json({ ok: false, error: `File type .${suffix} not allowed` }, 415);
  }

  // Demo mode: per-upload cap. The cumulative R2 storage cap below applies
  // in both normal and demo modes.
  if (isDemoMode(env)) {
    if (sizeHeader && sizeHeader > cap) {
      return c.json({ ok: false, error: `Demo upload cap is ${cap} bytes` }, 413);
    }
  }

  const webdav = source === "webdav" ? await uploadWebdavSource(db, c.req.query("sourceId")) : null;
  if (source === "webdav" && !webdav) return c.json({ ok: false, error: "WebDAV source not found" }, 400);
  const target = webdav
    ? await resolveWebdavUploadTarget(webdav, requestedPath, c.req.query("conflict"))
    : await resolveR2UploadTarget(db, requestedPath, suffix, c.req.query("conflict"));
  if ("error" in target) return c.json(target.error.body, target.error.status);
  const r2Key = target.key;
  const uploader = c.get("user");
  const canEditTags = isAudio && await hasPermission(env, uploader, "edit_tags");
  if (isAudio && target.policy === "overwrite" && target.existed && !canEditTags) {
    return c.json({ ok: false, error: "Editing tags on an existing upload requires edit_tags permission" }, 403);
  }

  // Cumulative R2 storage guard. An overwrite replaces its old bytes, so its
  // projection subtracts the object being replaced instead of charging both.
  if (source !== "webdav") {
    const totalCap = await r2MaxStorageBytes(env);
    if (totalCap > 0) {
      const used = await demoR2TotalBytes(env.MUSIC_BUCKET);
      const previous = (target as R2UploadTarget).previousEntry;
      const retained = previous?.physical_key && await db.prepare(
        `SELECT 1 AS retained WHERE EXISTS (
          SELECT 1 FROM storage_entries WHERE object_id = ?1 AND id != ?2
        ) OR EXISTS (
          SELECT 1 FROM song_instances WHERE (storage_object_id = ?1 OR storage_uri = ?3) AND id IS NOT ?4
        )`,
      ).bind(previous.object_id, previous.id, `r2://${previous.physical_key}`, isAudio ? previous.instance_id : null).first();
      const oldSize = previous?.physical_key && !retained
        ? (await env.MUSIC_BUCKET.head(previous.physical_key))?.size || 0
        : 0;
      const projected = Math.max(0, used - oldSize) + (sizeHeader || 0);
      if (projected > totalCap) {
        return c.json({
          ok: false,
          error: `R2 storage limit reached: ${used}/${totalCap} bytes already used`,
        }, 413);
      }
    }
  }

  const sourceId = webdav?.id ?? "r2-local";
  const storageUri = source === "webdav" ? `webdav://${sourceId}/${r2Key}` : stableR2Uri((target as R2UploadTarget).objectId, suffix);
  const r2Target = source === "r2" ? target as R2UploadTarget : null;
  const previousEntry = r2Target?.previousEntry ?? null;
  let r2PathWrite: R2PathWriteLease | null = null;
  if (r2Target && previousEntry) {
    r2PathWrite = await acquireR2PathWrite(db, r2Target.logicalPath, previousEntry);
    if (!r2PathWrite) return c.json(uploadConflict("r2", r2Target.logicalPath), 409);
    c.set("r2PathWrite", r2PathWrite);
  }
  if (previousEntry?.instance_id && await db.prepare(
    "SELECT id FROM storage_entries WHERE source_id = ? AND instance_id = ? LIMIT 1",
  ).bind(R2_TRASH_SOURCE_ID, previousEntry.instance_id).first()) {
    return c.json({ ok: false, error: "This audio instance is also referenced by the trash" }, 409);
  }
  const existingAudio = isAudio
    ? previousEntry?.instance_id
      ? await db.prepare("SELECT id, master_id, storage_uri FROM song_instances WHERE id = ? AND source_type = 'original' LIMIT 1")
        .bind(previousEntry.instance_id).first<{ id: string; master_id: string; storage_uri: string }>()
      : await db.prepare("SELECT id, master_id, storage_uri FROM song_instances WHERE storage_uri = ? AND source_type = 'original' LIMIT 1")
        .bind(storageUri).first<{ id: string; master_id: string; storage_uri: string }>()
    : null;
  const uploadNonce = isAudio ? crypto.randomUUID() : undefined;
  let pendingMarkerWritten = false;
  let uploadLease: UploadMetadataLease | null = null;
  let orphanPathLease: UploadMetadataLease | null = null;
  const releaseUploadLock = async (completed: boolean): Promise<boolean> => {
    const lease = uploadLease || orphanPathLease;
    if (!lease) return true;
    const released = await releaseUploadMetadataLease(db, lease, completed);
    uploadLease = null;
    orphanPathLease = null;
    return released;
  };
  if (existingAudio && uploadNonce) {
    try {
      uploadLease = await markUploadMetadataPending(db, existingAudio.id, storageUri, uploadNonce);
      if (!uploadLease) return c.json({ ok: false, error: "Audio metadata is being applied or another overwrite is active" }, 409);
      pendingMarkerWritten = true;
      const reset = await db.prepare(
        "UPDATE song_instances SET tag_scanned = 0, missing = 0, updated_at = ? WHERE id = ? AND storage_uri = ? AND source_type = 'original'",
      ).bind(now, existingAudio.id, existingAudio.storage_uri).run();
      if (reset.meta?.changes !== 1) {
        await releaseUploadLock(false);
        return c.json({ ok: false, error: "Audio instance changed during overwrite preparation" }, 409);
      }
    } catch (error) {
      if (uploadLease) await releaseUploadLock(false);
      console.error(`[upload] could not establish upload generation for ${existingAudio.id}:`, error);
      return c.json({ ok: false, error: "Could not safely prepare audio overwrite" }, 503);
    }
  }
  if (!existingAudio && isAudio && target.existed && uploadNonce) {
    const markerId = `wm-upload-path-${createStableObjectId(`${source}:${sourceId}:${requestedPath}`)}`;
    try {
      orphanPathLease = await acquireUploadPathLease(db, markerId, storageUri, uploadNonce);
      if (!orphanPathLease) return c.json({ ok: false, error: "Another overwrite is active for this path" }, 409);
      if (source === "r2") {
        const latestEntry = await findR2EntryByPath(db, (target as R2UploadTarget).logicalPath);
        const previousEntry = (target as R2UploadTarget).previousEntry;
        if (!previousEntry || !latestEntry || latestEntry.id !== previousEntry.id ||
            latestEntry.object_id !== previousEntry.object_id ||
            latestEntry.physical_key !== previousEntry.physical_key ||
            latestEntry.instance_id !== previousEntry.instance_id) {
          await releaseUploadLock(false);
          return c.json({ ok: false, error: "Audio path changed during overwrite preparation" }, 409);
        }
        if (latestEntry?.instance_id) {
          const linked = await db.prepare("SELECT id FROM song_instances WHERE id = ? AND source_type = 'original'")
            .bind(latestEntry.instance_id).first<{ id: string }>();
          if (linked) {
            await releaseUploadLock(false);
            return c.json({ ok: false, error: "Audio instance changed during overwrite preparation" }, 409);
          }
        }
      } else {
        const registered = await db.prepare("SELECT id FROM song_instances WHERE storage_uri = ? AND source_type = 'original'")
          .bind(storageUri).first<{ id: string }>();
        if (registered) {
          await releaseUploadLock(false);
          return c.json({ ok: false, error: "Audio instance changed during overwrite preparation" }, 409);
        }
      }
    } catch (error) {
      if (orphanPathLease) await releaseUploadLock(false);
      console.error(`[upload] could not establish path overwrite lock for ${requestedPath}:`, error);
      return c.json({ ok: false, error: "Could not safely prepare audio overwrite" }, 503);
    }
  }

  if (webdav) {
    const creds = webdav;
    const fullUrl = `${creds.baseUrl.replace(/\/$/, "")}/${r2Key.split("/").map(encodeURIComponent).join("/")}`;
    let overflowed = false;
    let resp: Response;
    try {
      resp = await fetch(fullUrl, {
        method: "PUT",
        headers: {
          Authorization: `Basic ${btoa(`${creds.username}:${creds.password}`)}`,
          "Content-Type": contentType,
          ...(target.policy === "overwrite" ? {} : { "If-None-Match": "*" }),
        },
        body: limitReadableStream(rawBody, cap, undefined, () => { overflowed = true; }),
      });
    } catch (error) {
      if (overflowed || error instanceof PayloadTooLargeError) {
        try { await fetch(fullUrl, { method: "DELETE", headers: { Authorization: `Basic ${btoa(`${creds.username}:${creds.password}`)}` } }); } catch { /* remote cleanup best effort */ }
        if (uploadLease || orphanPathLease) await releaseUploadLock(false);
        return c.json({ ok: false, error: "Payload too large" }, 413);
      }
      if (uploadLease || orphanPathLease) await releaseUploadLock(false);
      throw error;
    }
    if (overflowed) {
      try { await fetch(fullUrl, { method: "DELETE", headers: { Authorization: `Basic ${btoa(`${creds.username}:${creds.password}`)}` } }); } catch { /* remote cleanup best effort */ }
      if (uploadLease || orphanPathLease) await releaseUploadLock(false);
      return c.json({ ok: false, error: "Payload too large" }, 413);
    }
    if (resp.status === 412) {
      if (uploadLease || orphanPathLease) await releaseUploadLock(false);
      return c.json(uploadConflict(source, r2Key, sourceId), 409);
    }
    if (!resp.ok) {
      if (uploadLease || orphanPathLease) await releaseUploadLock(false);
      return c.json({ ok: false, error: `WebDAV upload failed: ${resp.status}` }, 500);
    }
    const verified = await verifyWebDavUpload(fullUrl, creds, cap);
    if (!verified.ok) {
      if (uploadLease || orphanPathLease) await releaseUploadLock(false);
      return c.json({ ok: false, error: verified.error }, verified.status);
    }
  } else {
    let overflowed = false;
    let written;
    try {
      const body = limitReadableStream(rawBody, cap, undefined, () => { overflowed = true; })
        .pipeThrough(new FixedLengthStream(sizeHeader));
      written = await env.MUSIC_BUCKET.put(r2Key, body, {
        httpMetadata: { contentType },
        ...(target.policy === "overwrite" ? {} : { onlyIf: new Headers({ "If-None-Match": "*" }) }),
      });
    } catch (error) {
      if (overflowed || error instanceof PayloadTooLargeError) {
        if (uploadLease || orphanPathLease) await releaseUploadLock(false);
        return c.json({ ok: false, error: "Payload too large" }, 413);
      }
      if (isContentLengthMismatch(error)) {
        if (uploadLease || orphanPathLease) await releaseUploadLock(false);
        return c.json({ ok: false, error: "Content-Length does not match request body" }, 400);
      }
      if (uploadLease || orphanPathLease) await releaseUploadLock(false);
      throw error;
    }
    if (written === null) {
      if (uploadLease || orphanPathLease) await releaseUploadLock(false);
      return c.json(uploadConflict(source, r2Key), 409);
    }
    if (overflowed || (written?.size ?? 0) > cap) {
      if (uploadLease || orphanPathLease) await releaseUploadLock(false);
      return c.json({ ok: false, error: "Payload too large" }, 413);
    }
  }

  if (r2Target && r2PathWrite && !await renewR2PathWrite(db, r2PathWrite)) {
    await env.MUSIC_BUCKET.delete(r2Key).catch(() => {});
    if (uploadLease || orphanPathLease) await releaseUploadLock(false);
    return c.json(uploadConflict("r2", r2Target.logicalPath), 409);
  }

  // Non-audio uploads never enter the metadata or transcode queue.
  if (!isAudio) {
    let storageEntryId: string | null = null;
    if (r2Target) {
      try {
        const registered = await registerR2Object(db, {
          objectId: r2Target.objectId,
          physicalKey: r2Key,
          legacyKey: null,
          logicalPath: r2Target.logicalPath,
          suffix,
          contentType,
          size: sizeHeader || 0,
          createOnly: !previousEntry,
        });
        storageEntryId = registered.entryId;
      } catch (error) {
        if (await cleanupStorageObject(db, r2Target.objectId)) await env.MUSIC_BUCKET.delete(r2Key).catch(() => {});
        if (!previousEntry && await findR2EntryByPath(db, r2Target.logicalPath)) {
          return c.json(uploadConflict("r2", r2Target.logicalPath), 409);
        }
        throw error;
      }
      await releaseOverwrittenR2Object(env, r2Target);
    }
    if (isVideo) {
      try {
        await registerUploadedVideo(env, {
          sourceId,
          storageUri,
          storageEntryId,
          title: name.replace(/\.[^.]+$/, ""),
          suffix: suffix.toLowerCase(),
          contentType,
          size: sizeHeader || 0,
        });
      } catch (error) {
        return c.json({ ok: false, error: `Video catalog registration failed: ${error instanceof Error ? error.message : String(error)}` }, 500);
      }
    }
    return c.json(uploadSuccess({ key: r2Key, source, target }));
  }

  // A placeholder master satisfies song_instances' foreign key until metadata is parsed.
  const title = name.replace(/\.[^.]+$/, "");

  try {
    const existing = existingAudio;
    if (existing) {
      if (source === "r2") {
        await prepareR2ObjectUpsert(db, target as R2UploadTarget, r2Key, suffix, contentType, sizeHeader || 0, now).run();
      }
      await db.prepare(
        "UPDATE song_instances SET source_id = ?, storage_uri = ?, storage_object_id = ?, suffix = ?, content_type = ?, size = ?, tag_scanned = 0, missing = 0, updated_at = ? WHERE id = ?",
      ).bind(sourceId, storageUri, source === "r2" ? (target as R2UploadTarget).objectId : null, suffix, contentType, sizeHeader || 0, now, existing.id).run();
      if (source === "r2") {
        await registerR2Object(db, {
          objectId: (target as R2UploadTarget).objectId,
          physicalKey: r2Key,
          logicalPath: (target as R2UploadTarget).logicalPath,
          suffix,
          contentType,
          size: sizeHeader || 0,
          instanceId: existing.id,
        });
        if (r2Target) await releaseOverwrittenR2Object(env, r2Target);
      }
      if (uploadLease || orphanPathLease) {
        const released = await releaseUploadLock(!uploadLease);
        if (!released) return c.json({ ok: false, error: "Upload generation changed during overwrite" }, 409);
      }
      return finishAudioUpload(c, env, r2Key, storageUri, existing.id, source, target, false, canEditTags, uploadNonce, pendingMarkerWritten);
    }

    const instanceId = `si-upload-${crypto.randomUUID().substring(0, 12)}`;
    const masterId = `sm-upload-${crypto.randomUUID().substring(0, 12)}`;
    const newR2Entry = r2Target && !previousEntry ? await prepareR2FileEntry(db, {
      objectId: r2Target.objectId, logicalPath: r2Target.logicalPath, instanceId, createOnly: true, now,
    }) : null;
    await db.batch([
      db.prepare(
        `INSERT INTO storage_sources (id, type, name, base_url, root_path, region, mode, enabled)
         VALUES ('r2-local', 'r2', 'R2', '', '', 'auto', 'library', 1)
         ON CONFLICT(id) DO NOTHING`,
      ),
      db.prepare("INSERT OR IGNORE INTO artists (id, name, sort_name) VALUES ('unknown-artist', 'Unknown Artist', 'unknown artist')"),
      db.prepare("INSERT OR IGNORE INTO albums (id, name, sort_name) VALUES ('pending-uploads', 'Pending Uploads', 'pending uploads')"),
      db.prepare("INSERT INTO song_masters (id, album_id, artist_id, title, created_at, updated_at) VALUES (?, 'pending-uploads', 'unknown-artist', ?, ?, ?)")
        .bind(masterId, title, now, now),
      ...(source === "r2" ? [prepareR2ObjectUpsert(db, target as R2UploadTarget, r2Key, suffix, contentType, sizeHeader || 0, now)] : []),
      db.prepare("INSERT INTO song_instances (id, master_id, source_id, source_type, storage_uri, storage_object_id, suffix, content_type, size, tag_scanned, created_at, updated_at) VALUES (?, ?, ?, 'original', ?, ?, ?, ?, ?, 0, ?, ?)")
        .bind(instanceId, masterId, sourceId, storageUri, source === "r2" ? (target as R2UploadTarget).objectId : null, suffix, contentType, sizeHeader || 0, now, now),
      ...(newR2Entry ? [newR2Entry.statement] : []),
    ]);
    if (source === "r2" && !newR2Entry) {
      await registerR2Object(db, {
        objectId: (target as R2UploadTarget).objectId,
        physicalKey: r2Key,
        logicalPath: (target as R2UploadTarget).logicalPath,
        suffix,
        contentType,
        size: sizeHeader || 0,
        instanceId,
      });
      if (r2Target) await releaseOverwrittenR2Object(env, r2Target);
    }
    if (uploadLease || orphanPathLease) {
      const released = await releaseUploadLock(!uploadLease);
      if (!released) return c.json({ ok: false, error: "Upload generation changed during overwrite" }, 409);
    }
    return finishAudioUpload(c, env, r2Key, storageUri, instanceId, source, target, true, canEditTags, uploadNonce, pendingMarkerWritten);
  } catch (e) {
    if (source === "r2") {
      const objectId = (target as R2UploadTarget).objectId;
      try {
        const refs = await db.prepare(
          `SELECT (SELECT COUNT(*) FROM song_instances WHERE storage_object_id = ?) AS instance_refs,
                  (SELECT COUNT(*) FROM storage_entries WHERE object_id = ?) AS entry_refs`,
        ).bind(objectId, objectId).first<{ instance_refs: number; entry_refs: number }>();
        if (refs && refs.instance_refs === 0 && refs.entry_refs === 0) {
          await env.MUSIC_BUCKET.delete(r2Key);
          await cleanupStorageObject(db, objectId);
        }
      } catch (cleanupError) {
        console.error(`[upload] could not clean up unreferenced candidate ${r2Key}:`, cleanupError);
      }
    }
    if (uploadLease || orphanPathLease) await releaseUploadLock(false);
    if (r2Target && !previousEntry && await findR2EntryByPath(db, r2Target.logicalPath)) {
      return c.json(uploadConflict("r2", r2Target.logicalPath), 409);
    }
    return c.json({ ok: false, error: `DB insert failed: ${e instanceof Error ? e.message : String(e)}` }, 500);
  }
});

// POST /storage/files/upload-conflicts { source, files: [{ name, path }] }
// Lets the client ask about a batch before it starts sending file bytes.
filesRoutes.post("/files/upload-conflicts", permissionMiddleware("upload"), async (c) => {
  const env = c.env as Env;
  const body = await c.req.json<{ source?: string; sourceId?: string; files?: Array<{ name?: string; path?: string }> }>();
  const source = body.source || "r2";
  if (!Array.isArray(body.files) || body.files.length === 0) {
    return c.json({ ok: false, error: "files must contain at least one item" }, 400);
  }
  if (body.files.some((file) => !file.name)) {
    return c.json({ ok: false, error: "Every file needs a name" }, 400);
  }
  try {
    const webdav = source === "webdav" ? await uploadWebdavSource(env.DB, body.sourceId) : null;
    if (source !== "r2" && !webdav) return c.json({ ok: false, error: "Upload source not found" }, 400);
    const items = await Promise.all(body.files.map(async (file) => {
      const path = normalizeUploadPath(file.path || "");
      if (path === null || !isSafeUploadName(file.name!)) throw new Error("Invalid upload path or name");
      const key = `${path ? `${path}/` : ""}${file.name}`;
      const exists = webdav ? await webdavTargetExists(webdav, key) : !!await findR2EntryByPath(env.DB, key);
      return {
        name: file.name,
        key,
        storageUri: webdav ? `webdav://${webdav.id}/${key}` : `r2://${key}`,
        conflict: exists,
      };
    }));
    return c.json({ ok: true, source, items, conflicts: items.filter((item) => item.conflict) });
  } catch (error) {
    return c.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 502);
  }
});

filesRoutes.post("/files/upload-metadata-fallback", permissionMiddleware("upload"), async (c) => {
  const env = c.env as Env;
  const body = await c.req.json<{ instanceId?: string; token?: string; coverRetry?: boolean }>().catch(() => null);
  if (!body?.instanceId || !body.token) return c.json({ ok: false, error: "Missing upload metadata capability" }, 400);
  const user = c.get("user");
  const instance = await env.DB.prepare(
    `SELECT si.id, si.master_id, si.storage_uri, si.suffix, si.size, si.tag_scanned, si.missing,
            a.cover_r2_key
       FROM song_instances si
       JOIN song_masters sm ON sm.id = si.master_id
       JOIN albums a ON a.id = sm.album_id
      WHERE si.id = ? AND si.source_type = 'original'`,
  ).bind(body.instanceId).first<{
    id: string; master_id: string; storage_uri: string; suffix: string; size: number; tag_scanned: number; missing: number; cover_r2_key: string | null;
  }>();
  if (!instance || instance.missing !== 0) return c.json({ ok: false, error: "Uploaded instance not found" }, 404);
  const pendingMarker = await env.DB.prepare(
    "SELECT payload FROM work_queue WHERE id = ? AND task_type = 'manual_upload_pending' AND status = 'canceled'",
  ).bind(`wm-upload-pending-${instance.id}`).first<{ payload: string }>();
  let uploadNonce = "";
  try {
    const markerPayload = JSON.parse(pendingMarker?.payload || "null") as { storageUri?: unknown; uploadNonce?: unknown } | null;
    if (markerPayload?.storageUri === instance.storage_uri && typeof markerPayload.uploadNonce === "string") {
      uploadNonce = markerPayload.uploadNonce;
    }
  } catch { /* invalid marker fails capability validation */ }
  if (!uploadNonce || !(await verifyUploadMetadataCapability(env, user.username, body.instanceId, instance.storage_uri, uploadNonce, body.token))) {
    return c.json({ ok: false, error: "Invalid or expired upload metadata capability" }, 403);
  }
  const coverRetry = body.coverRetry === true;
  if (instance.tag_scanned !== 0 && !(coverRetry && !instance.cover_r2_key)) {
    return c.json({ ok: true, queued: false, alreadyScanned: true });
  }

  try {
    const task = await enqueueUploadMetadata(env.DB, env, { ...instance, uploadNonce });
    if (task.status === "stale_claimed") {
      return c.json({ ok: false, error: "A metadata worker is still processing a previous upload; retry after it finishes" }, 409);
    }
    return c.json({ ok: true, queued: task.status === "queued", claimed: task.status === "claimed", taskId: task.taskId });
  } catch (error) {
    console.error(`[upload] fallback metadata dispatch failed for ${instance.id}:`, error);
    return c.json({ ok: false, error: "Could not queue metadata fallback" }, 503);
  }
});

async function finishAudioUpload(
  c: import("hono").Context,
  env: Env,
  r2Key: string,
  storageUri: string,
  instanceId: string,
  source: string,
  target: UploadTarget,
  createdInstance: boolean,
  canEditTags: boolean,
  uploadNonce?: string,
  markerAlreadyWritten = false,
): Promise<Response> {
  const db = env.DB;
  const suffix = r2Key.split(".").pop() || "bin";
  const sizeHeader = parseInt(c.req.header("Content-Length") || "0", 10);

  const uploader = c.get("user");
  const directMetadata = c.req.query("metadata") === "direct";
  const mayApplyMetadata = createdInstance || canEditTags;
  const mcpDirect = directMetadata && !!mcpPrincipal(env) && mayApplyMetadata;
  let metadataToken = directMetadata && mayApplyMetadata && !mcpDirect
    ? uploadNonce ? await issueUploadMetadataCapability(env, uploader.username, instanceId, storageUri, uploadNonce) : null
    : null;
  let pendingMarkerWritten = markerAlreadyWritten;
  if ((metadataToken || mcpDirect) && !pendingMarkerWritten && uploadNonce) {
    try {
      const lease = await markUploadMetadataPending(db, instanceId, storageUri, uploadNonce);
      pendingMarkerWritten = !!lease && await releaseUploadMetadataLease(db, lease, false);
      if (!pendingMarkerWritten) metadataToken = null;
    } catch (error) {
      console.error(`[upload] pending metadata marker failed for ${instanceId}:`, error);
      metadataToken = null;
    }
  }
  const shouldQueueMetadata = mayApplyMetadata && (!directMetadata || !(metadataToken || mcpDirect) || !pendingMarkerWritten);
  let metadataStatus: "direct" | "queued" | "queue_failed" | "protected" = "direct";

  if (!mayApplyMetadata) {
    metadataStatus = "protected";
  } else if (shouldQueueMetadata) {
    metadataStatus = "queued";
    try {
      await enqueueUploadMetadata(db, env, {
        id: instanceId, storage_uri: storageUri, suffix, size: sizeHeader || 0,
        ...(pendingMarkerWritten && uploadNonce ? { uploadNonce } : {}),
      });
    } catch (e) {
      metadataStatus = "queue_failed";
      console.error(`[upload] dispatchWork failed for ${instanceId}:`, e);
    }
  }

  // Optional pre-transcode: the upload UI's expandable "pre-transcode
  // options" panel lets the uploader pick which profiles to pre-bake for
  // this file, replacing the old (never-wired) global transcode_mode /
  // default_transcode_profiles settings. Comma-separated profile ids;
  // unknown ids are silently dropped. Best-effort, same as the metadata
  // dispatch above — a failure here never fails the upload itself.
  const profilesParam = c.req.query("profiles") || "";
  if (profilesParam) {
    const reqUrl = new URL(c.req.url);
    const origin = `${reqUrl.protocol}//${reqUrl.host}`;
    const requested = profilesParam.split(",").map((p) => p.trim()).filter(Boolean);
    for (const profileId of requested) {
      if (!getProfile(profileId)) continue;
      c.executionCtx.waitUntil(preBakeProfile(env, origin, instanceId, profileId));
    }
  }

  return c.json(uploadSuccess({ key: r2Key, id: instanceId, storageUri, source, target, metadataToken: metadataToken || undefined, metadataStatus, ...(mcpDirect && pendingMarkerWritten ? { uploadNonce } : {}) }));
}

function isContentLengthMismatch(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /^Attempt to (?:write too many bytes through|close a) (?:a )?FixedLengthStream/i.test(message)
    || /^FixedLengthStream length mismatch:/i.test(message);
}

function isSafeUploadName(name: string): boolean {
  return !!name && !/[\\/\x00-\x1F\x7F]/.test(name) && name !== "." && name !== "..";
}

function normalizeUploadPath(raw: string): string | null {
  const path = raw;
  if (!path) return "";
  if (/[\\\x00-\x1F\x7F]/.test(path)) return null;
  const segments = path.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return null;
  return path;
}

async function verifyWebDavUpload(url: string, creds: { username: string; password: string }, cap: number): Promise<{ ok: true } | { ok: false; status: 413 | 502; error: string }> {
  const auth = { Authorization: `Basic ${btoa(`${creds.username}:${creds.password}`)}` };
  const head = await fetch(url, { method: "HEAD", headers: auth });
  const size = parseInt(head.headers.get("Content-Length") || "", 10);
  if (head.ok && Number.isFinite(size) && size <= cap) return { ok: true };
  try { await fetch(url, { method: "DELETE", headers: auth }); } catch { /* best-effort cleanup follows failed verification */ }
  return head.ok && Number.isFinite(size)
    ? { ok: false, status: 413, error: "Payload too large" }
    : { ok: false, status: 502, error: "WebDAV upload size could not be verified; uploaded object was removed" };
}

type UploadTarget = { key: string; policy: "error" | "overwrite" | "rename"; existed: boolean; requestedKey: string };
type R2UploadTarget = UploadTarget & {
  logicalPath: string;
  objectId: string;
  previousKey: string | null;
  previousEntry: Awaited<ReturnType<typeof findR2EntryByPath>>;
};
const MAX_RENAME_ATTEMPTS = 1000;

async function resolveR2UploadTarget(
  db: D1Database,
  requestedPath: string,
  suffix: string,
  requestedPolicy: string | undefined,
): Promise<R2UploadTarget | { error: { status: 400 | 409 | 502; body: Record<string, unknown> } }> {
  const policy = requestedPolicy === "overwrite" || requestedPolicy === "rename" ? requestedPolicy : "error";
  if (requestedPolicy && policy === "error" && requestedPolicy !== "error") {
    return { error: { status: 400, body: { ok: false, error: "Invalid conflict policy", conflict: { requestedKey: requestedPath, policies: ["error", "overwrite", "rename"] } } } };
  }
  try {
    let logicalPath = requestedPath;
    let previousEntry = await findR2EntryByPath(db, logicalPath);
    if (previousEntry?.kind === "folder") {
      return { error: { status: 409, body: { ok: false, error: "A folder already exists at the requested path" } } };
    }
    if (previousEntry && policy === "error") {
      return { error: { status: 409, body: uploadConflict("r2", requestedPath) } };
    }
    if (previousEntry && policy === "rename") {
      const dot = requestedPath.lastIndexOf(".");
      const slash = requestedPath.lastIndexOf("/");
      const base = dot > slash ? requestedPath.slice(0, dot) : requestedPath;
      const extension = base === requestedPath ? "" : requestedPath.slice(dot);
      previousEntry = null;
      for (let n = 1; n <= MAX_RENAME_ATTEMPTS; n++) {
        const candidate = `${base} (${n})${extension}`;
        const existing = await findR2EntryByPath(db, candidate);
        if (!existing) {
          logicalPath = candidate;
          break;
        }
        if (n === MAX_RENAME_ATTEMPTS) {
          return { error: { status: 409, body: { ok: false, error: "No available renamed path" } } };
        }
      }
    }
    const objectId = createStableObjectId(`${logicalPath}:${crypto.randomUUID()}`);
    const key = createStableObjectKey(objectId, suffix);
    const oldEntry = policy === "overwrite" ? await findR2EntryByPath(db, requestedPath) : null;
    return {
      key,
      objectId,
      logicalPath,
      previousKey: oldEntry?.physical_key || null,
      previousEntry: oldEntry,
      policy,
      existed: !!oldEntry,
      requestedKey: requestedPath,
    };
  } catch (error) {
    return { error: { status: 502, body: { ok: false, error: error instanceof Error ? error.message : String(error) } } };
  }
}

async function resolveWebdavUploadTarget(webdav: WebdavUploadSource, requestedKey: string, requestedPolicy: string | undefined): Promise<UploadTarget | { error: { status: 400 | 409 | 502; body: Record<string, unknown> } }> {
  const policy = requestedPolicy === "overwrite" || requestedPolicy === "rename" ? requestedPolicy : "error";
  if (requestedPolicy && policy === "error" && requestedPolicy !== "error") {
    return { error: { status: 400, body: { ok: false, error: "Invalid conflict policy", conflict: { requestedKey, policies: ["error", "overwrite", "rename"] } } } };
  }
  try {
    if (!await webdavTargetExists(webdav, requestedKey)) return { key: requestedKey, policy, existed: false, requestedKey };
    if (policy === "overwrite") return { key: requestedKey, policy, existed: true, requestedKey };
    if (policy === "rename") {
      const dot = requestedKey.lastIndexOf(".");
      const base = dot > requestedKey.lastIndexOf("/") ? requestedKey.slice(0, dot) : requestedKey;
      const extension = base === requestedKey ? "" : requestedKey.slice(dot);
      for (let n = 1; n <= MAX_RENAME_ATTEMPTS; n++) {
        const key = `${base} (${n})${extension}`;
        if (!await webdavTargetExists(webdav, key)) return { key, policy, existed: true, requestedKey };
      }
      return { error: { status: 409, body: { ok: false, error: "No available renamed path", conflict: { requestedKey, policies: ["reject", "overwrite", "rename"] } } } };
    }
    return { error: { status: 409, body: uploadConflict("webdav", requestedKey, webdav.id) } };
  } catch (error) {
    return { error: { status: 502, body: { ok: false, error: error instanceof Error ? error.message : String(error) } } };
  }
}

interface WebdavUploadSource { id: string; baseUrl: string; username: string; password: string }

async function uploadWebdavSource(db: D1Database, id?: string): Promise<WebdavUploadSource | null> {
  const row = await db.prepare(
    "SELECT id, base_url, username, password, root_path FROM storage_sources WHERE type = 'webdav' AND enabled = 1 AND (? IS NULL OR id = ?) LIMIT 1",
  ).bind(id ?? null, id ?? null).first<SourceRow>();
  return row && { id: row.id, baseUrl: srcBaseUrl(row), username: row.username || "", password: row.password || "" };
}

async function webdavTargetExists(creds: WebdavUploadSource, key: string): Promise<boolean> {
  const url = `${creds.baseUrl.replace(/\/$/, "")}/${key.split("/").map(encodeURIComponent).join("/")}`;
  const response = await fetch(url, { method: "HEAD", headers: { Authorization: `Basic ${btoa(`${creds.username}:${creds.password}`)}` } });
  if (response.status === 404) return false;
  if (response.ok) return true;
  throw new Error(`WebDAV conflict check failed: ${response.status}`);
}

function uploadConflict(source: string, requestedKey: string, sourceId?: string): Record<string, unknown> {
  return {
    ok: false,
    error: "File already exists",
    conflict: {
      requestedKey,
      storageUri: source === "webdav" ? `webdav://${sourceId}/${requestedKey}` : `r2://${requestedKey}`,
      policies: ["error", "overwrite", "rename"],
    },
  };
}

function uploadSuccess(input: { key: string; id?: string; storageUri?: string; source: string; target: UploadTarget; metadataToken?: string; metadataStatus?: string; uploadNonce?: string }): Record<string, unknown> {
  const finalPath = "logicalPath" in input.target ? input.target.logicalPath : input.key;
  return {
    ok: true,
    key: input.key,
    id: input.id,
    storageUri: input.storageUri,
    metadataToken: input.metadataToken,
    uploadNonce: input.uploadNonce,
    metadataStatus: input.metadataStatus,
    conflict: {
      policy: input.target.policy,
      requestedKey: input.target.requestedKey,
      finalKey: finalPath,
      overwritten: input.target.existed && input.target.policy === "overwrite",
      renamed: finalPath !== input.target.requestedKey,
    },
  };
}

// Browsers leave the Content-Type empty or octet-stream for the extensions
// they don't know — .lrc and friends among them — so fall back to the suffix.
// Storing a lyric sidecar as octet-stream makes it a download rather than
// text when anything fetches it directly.
function normalizeUploadContentType(contentType: string | null | undefined, suffix: string): string {
  const lower = (contentType || "").split(";", 1)[0].trim().toLowerCase();
  if (lower && lower !== "application/octet-stream") return contentType || lower;
  switch (suffix.toLowerCase()) {
    case "flac": return "audio/flac";
    case "mp3": return "audio/mpeg";
    case "m4a": return "audio/mp4";
    case "aac": return "audio/aac";
    case "ogg": return "audio/ogg";
    case "opus": return "audio/opus";
    case "wav": return "audio/wav";
    case "lrc":
    case "krc":
    case "elrc":
    case "txt": return "text/plain; charset=utf-8";
    case "ttml": return "application/ttml+xml";
    case "cue": return "application/x-cue";
    case "pdf": return "application/pdf";
    case "jpg":
    case "jpeg": return "image/jpeg";
    case "png": return "image/png";
    case "webp": return "image/webp";
    case "gif": return "image/gif";
    case "avif": return "image/avif";
    case "bmp": return "image/bmp";
    default: return contentType || "application/octet-stream";
  }
}

// ── File operations (studio-style structured REST, no notes/color-labels) ──

// POST /storage/files/mkdir body: { source: "r2" | <sourceId>, path: "newfolder" }
//
// Every other source is treated as WebDAV, same as files/list does for any
// non-r2 source id — MKCOL is idempotent here (405 "already exists" counts
// as success).
filesRoutes.post("/files/mkdir", permissionMiddleware("upload"), async (c) => {
  const env = c.env as Env;
  const body = await c.req.json<{ source?: string; path?: string }>();
  const source = body.source || "r2";
  const path = (body.path || "").replace(/^\/+|\/+$/g, "");
  const segments = path.split("/").filter(Boolean);
  if (!path || segments.some((seg) => seg === "." || seg === "..")) {
    return c.json({ ok: false, error: "Invalid path" }, 400);
  }

  if (source === "r2") {
    await ensureR2Folder(env.DB, path);
    return c.json({ ok: true });
  }

  const src = await env.DB.prepare(
    "SELECT id, base_url, username, password, root_path FROM storage_sources WHERE id = ? AND enabled = 1",
  ).bind(source).first<SourceRow>();
  if (!src) return c.json({ ok: false, error: "Source not found" }, 404);

  const url = `${srcBaseUrl(src)}/${encodePath(path)}/`;
  const resp = await fetch(url, {
    method: "MKCOL",
    headers: { Authorization: `Basic ${btoa(`${src.username || ""}:${src.password || ""}`)}` },
  });
  if (!resp.ok && resp.status !== 405) {
    return c.json({ ok: false, error: `MKCOL failed: HTTP ${resp.status}` }, 502);
  }
  return c.json({ ok: true });
});

// Drop a song master when its last instance is gone, then garbage-collect the
// album/artist rows nothing else references. Extracted from files/delete so
// the recursive files/deleteFolder below can cascade with the same semantics.
async function cleanupOrphanMaster(db: D1Database, masterId: string) {
  const others = await db.prepare("SELECT COUNT(*) AS n FROM song_instances WHERE master_id = ?")
    .bind(masterId).first<{ n: number }>();
  if (others?.n) return;
  const master = await db.prepare("SELECT album_id, artist_id FROM song_masters WHERE id = ?")
    .bind(masterId).first<{ album_id: string; artist_id: string }>();
  await db.prepare("DELETE FROM song_masters WHERE id = ?").bind(masterId).run();
  if (master) {
    await db.prepare("DELETE FROM albums WHERE id = ? AND NOT EXISTS (SELECT 1 FROM song_masters WHERE album_id = ?)")
      .bind(master.album_id, master.album_id).run();
    await db.prepare(`DELETE FROM artists WHERE id = ?
      AND NOT EXISTS (SELECT 1 FROM song_masters WHERE artist_id = ? OR album_artist_id = ?)
      AND NOT EXISTS (SELECT 1 FROM song_artists WHERE artist_id = ?)`)
      .bind(master.artist_id, master.artist_id, master.artist_id, master.artist_id).run();
  }
}

async function cleanupStorageObject(db: D1Database, objectId: string | null): Promise<boolean> {
  if (!objectId) return false;
  const result = await db.prepare(
    `DELETE FROM storage_objects WHERE id = ?1
       AND NOT EXISTS (SELECT 1 FROM storage_entries WHERE object_id = ?1)
       AND NOT EXISTS (SELECT 1 FROM song_instances WHERE storage_object_id = ?1
         OR storage_uri IN ('r2://' || storage_objects.physical_key, 'r2://' || storage_objects.legacy_key))`,
  ).bind(objectId).run();
  return result.meta.changes === 1;
}

async function releaseOverwrittenR2Object(env: Env, target: R2UploadTarget): Promise<void> {
  if (target.previousKey && target.previousKey !== target.key
    && await cleanupStorageObject(env.DB, target.previousEntry?.object_id || null)) {
    await env.MUSIC_BUCKET.delete(target.previousKey);
  }
}

function prepareR2ObjectUpsert(
  db: D1Database,
  target: R2UploadTarget,
  physicalKey: string,
  suffix: string,
  contentType: string | null,
  size: number,
  now: number,
): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO storage_objects
       (id, physical_key, legacy_key, suffix, content_type, size, created_at, updated_at)
     VALUES (?, ?, NULL, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       physical_key = excluded.physical_key,
       suffix = excluded.suffix,
       content_type = excluded.content_type,
       size = excluded.size,
       updated_at = excluded.updated_at`,
  ).bind(target.objectId, physicalKey, suffix, contentType, size, now, now);
}

// Normalize a user-supplied folder path: strip surrounding slashes and refuse
// empty results or "."/".." traversal segments (same policy as files/mkdir).
function normalizeFolderPath(p: string | undefined): string | null {
  const path = (p || "").replace(/^\/+|\/+$/g, "");
  if (!path) return null;
  if (path.split("/").some((seg) => !seg || seg === "." || seg === "..")) return null;
  return path;
}

filesRoutes.get("/files/trash", permissionMiddleware("delete"), async (c) => {
  const data = await listR2Trash(c.env.DB, c.req.query("cursor"));
  return data ? c.json({ ok: true, ...data }) : c.json({ ok: false, error: "Invalid trash cursor" }, 400);
});

filesRoutes.post("/files/trash", permissionMiddleware("delete"), async (c) => {
  const body = await c.req.json<{ path?: unknown; entryId?: unknown; key?: unknown }>().catch(() => null);
  const path = typeof body?.path === "string" ? normalizeFolderPath(body.path) : null;
  const entryId = typeof body?.entryId === "string" ? body.entryId : "";
  const key = typeof body?.key === "string" ? body.key : "";
  if (!path || !!entryId === !!key) {
    return c.json({ ok: false, error: "A file key or a directory entry ID and its path are required" }, 400);
  }
  const id = await moveR2ToTrash(c.env.DB, path, entryId ? { entryId } : { key });
  if (!id) return c.json({ ok: false, code: "trash_target_changed", error: "File or directory changed; refresh the listing and try again" }, 409);
  return c.json({ ok: true, id });
});

filesRoutes.post("/files/trash/:id/restore", permissionMiddleware("delete"), async (c) => {
  const id = c.req.param("id");
  if (!TRASH_ID_PATTERN.test(id)) return c.json({ ok: false, error: "Invalid trash item" }, 400);
  const result = await restoreR2Trash(c.env.DB, id);
  if (result === "missing") return c.json({ ok: false, code: "trash_item_missing", error: "Trash item not found" }, 404);
  if (result === "purging") return c.json({ ok: false, code: "trash_purge_started", error: "Permanent deletion has started" }, 409);
  if (result === "conflict") {
    return c.json({ ok: false, code: "trash_restore_conflict", error: "The original path conflicts with an existing file or folder" }, 409);
  }
  return c.json({ ok: true });
});

filesRoutes.post("/files/trash/:id/purge", permissionMiddleware("delete"), async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json<{ confirm?: unknown }>().catch(() => null);
  if (!TRASH_ID_PATTERN.test(id) || body?.confirm !== true) {
    return c.json({ ok: false, error: "Permanent deletion requires explicit confirmation" }, 400);
  }
  try {
    const result = await purgeR2Trash(c.env, id);
    if (result === "missing") return c.json({ ok: false, code: "trash_item_missing", error: "Trash item not found" }, 404);
    return c.json({ ok: true, done: result === "done" });
  } catch (error) {
    console.error("[trash] permanent deletion could not finish", error);
    return c.json({ ok: false, code: "trash_purge_failed", error: "Permanent deletion could not finish; retry from the trash" }, 502);
  }
});

// POST /rest/files/delete body: { key: "objects/obj_....mp3", path: "Album/track.mp3" }
filesRoutes.post("/files/delete", permissionMiddleware("delete"), async (c) => {
  const user = c.get("user");
  if (user.level < 2) {
    return c.json({ ok: false, error: "File deletion requires admin privileges (level 2+)" }, 403);
  }
  const env = c.env as Env;
  const body = await c.req.json<{ key: string; path?: string }>();
  const { key, path } = body;
  if (!key || !path) return c.json({ ok: false, error: "Missing file location" }, 400);

  const db = env.DB;
  const entry = await findR2EntryByPath(db, path);
  if (!entry || entry.kind !== "file" || entry.physical_key !== key) {
    return c.json({ ok: false, error: "File not found" }, 404);
  }
  const inst = entry.instance_id
    ? await db.prepare("SELECT master_id, storage_object_id FROM song_instances WHERE id = ?").bind(entry.instance_id).first<{ master_id: string; storage_object_id: string | null }>()
    : null;
  const instanceEntries = entry.instance_id
    ? await db.prepare("SELECT COUNT(*) AS n FROM storage_entries WHERE instance_id = ?").bind(entry.instance_id).first<{ n: number }>()
    : null;
  const deletesInstance = !!inst && !!instanceEntries && instanceEntries.n <= 1;
  let deletesObject = false;
  if (entry.object_id) {
    const refs = await db.prepare(
      `SELECT (SELECT COUNT(*) FROM storage_entries WHERE object_id = ?) AS entry_refs,
              (SELECT COUNT(*) FROM song_instances WHERE storage_object_id = ? OR storage_uri = ?) AS instance_refs`,
    ).bind(entry.object_id, entry.object_id, `r2://${key}`).first<{ entry_refs: number; instance_refs: number }>();
    if (!refs) return c.json({ ok: false, error: "Unable to verify file references" }, 503);
    const retainedInstances = refs.instance_refs - (deletesInstance && inst?.storage_object_id === entry.object_id ? 1 : 0);
    deletesObject = refs.entry_refs <= 1 && retainedInstances <= 0;
    if (deletesObject) {
      if (!await lockR2HardDelete(db, entry.object_id, [entry.id])) {
        return c.json({ ok: false, error: "The file changed during deletion; refresh and try again" }, 409);
      }
      try {
        await env.MUSIC_BUCKET.delete(key);
      } catch {
        return c.json({ ok: false, error: "Storage deletion failed; catalog records were retained" }, 502);
      }
    }
  }
  const removed = await db.prepare("DELETE FROM storage_entries WHERE id = ? AND source_id = 'r2-local'")
    .bind(entry.id).run();
  if (!removed.meta.changes) {
    return c.json({ ok: false, error: "The file changed during deletion; refresh and try again" }, 409);
  }
  if (entry.instance_id && deletesInstance) {
    await db.prepare("DELETE FROM song_instances WHERE id = ?").bind(entry.instance_id).run();
  }
  if (entry.object_id && deletesObject) {
    await db.prepare("DELETE FROM storage_objects WHERE id = ? AND physical_key = ?")
      .bind(entry.object_id, key).run();
    await unlockR2HardDelete(db, entry.object_id);
  }
  if (inst && deletesInstance) {
    const remainingInstances = await db.prepare("SELECT COUNT(*) AS n FROM song_instances WHERE master_id = ?")
      .bind(inst.master_id).first<{ n: number }>();
    if (!remainingInstances?.n) await cleanupOrphanMaster(db, inst.master_id);
  }
  return c.json({ ok: true });
});

// POST /storage/files/deleteFolder body: { path: "folder" } — R2 only,
// on the R2 source). The R2 objects are resolved from D1 entries, so a folder
// delete removes only objects that belong to its logical subtree.
filesRoutes.post("/files/deleteFolder", permissionMiddleware("delete"), async (c) => {
  const env = c.env as Env;
  const body = await c.req.json<{ path?: string }>();
  const path = normalizeFolderPath(body.path);
  if (!path) return c.json({ ok: false, error: "Invalid path" }, 400);

  const db = env.DB;
  const folder = await findR2EntryByPath(db, path);
  if (!folder || folder.kind !== "folder") return c.json({ ok: false, error: "Folder not found" }, 404);
  const prefix = `${path}/`;
  const escapedPrefix = `${prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  const rows = await db.prepare(
    `SELECT e.id, e.path, e.kind, e.object_id, e.instance_id, o.physical_key
       FROM storage_entries e
       LEFT JOIN storage_objects o ON o.id = e.object_id
      WHERE e.source_id = ? AND (e.path = ? OR (e.path LIKE ? ESCAPE '\\' AND substr(e.path, 1, length(?)) = ?))`
  ).bind(R2_SOURCE_ID, path, escapedPrefix, prefix, prefix).all<{ id: string; path: string; kind: "folder" | "file"; object_id: string | null; instance_id: string | null; physical_key: string | null }>();
  const instanceIds = new Set(rows.results.map((row) => row.instance_id).filter((id): id is string => !!id));
  const deletableInstances = new Set<string>();
  const masterByInstance = new Map<string, string>();
  for (const instanceId of instanceIds) {
    const inst = await db.prepare("SELECT master_id, storage_object_id FROM song_instances WHERE id = ?")
      .bind(instanceId).first<{ master_id: string; storage_object_id: string | null }>();
    if (!inst) continue;
    const refs = await db.prepare("SELECT COUNT(*) AS n FROM storage_entries WHERE instance_id = ?")
      .bind(instanceId).first<{ n: number }>();
    const selected = rows.results.filter((row) => row.instance_id === instanceId).length;
    if (refs && refs.n <= selected) {
      deletableInstances.add(instanceId);
      masterByInstance.set(instanceId, inst.master_id);
    }
  }
  const objectIds = new Set(rows.results.map((row) => row.object_id).filter((id): id is string => !!id));
  const deletableObjects = new Map<string, string>();
  for (const objectId of objectIds) {
    const entryRefs = await db.prepare("SELECT COUNT(*) AS n FROM storage_entries WHERE object_id = ?")
      .bind(objectId).first<{ n: number }>();
    const physicalKey = rows.results.find((row) => row.object_id === objectId)?.physical_key;
    const objectInstances = await db.prepare("SELECT id FROM song_instances WHERE storage_object_id = ? OR storage_uri = ?")
      .bind(objectId, physicalKey ? `r2://${physicalKey}` : null).all<{ id: string }>();
    const selectedEntries = rows.results.filter((row) => row.object_id === objectId).length;
    const allInstancesRemoved = objectInstances.results.every((row) => deletableInstances.has(row.id));
    if (entryRefs && entryRefs.n <= selectedEntries && allInstancesRemoved) {
      if (physicalKey) deletableObjects.set(objectId, physicalKey);
    }
  }
  const affected = new Set<string>();
  const removedEntries = new Set<string>();
  const cleanupInstances = async (instanceIds: Iterable<string>) => {
    for (const instanceId of instanceIds) {
      if (!deletableInstances.has(instanceId)) continue;
      const refs = await db.prepare("SELECT COUNT(*) AS n FROM storage_entries WHERE instance_id = ?")
        .bind(instanceId).first<{ n: number }>();
      if (refs?.n) continue;
      const masterId = masterByInstance.get(instanceId);
      if (masterId) affected.add(masterId);
      await db.prepare("DELETE FROM song_instances WHERE id = ?").bind(instanceId).run();
    }
    for (const masterId of affected) await cleanupOrphanMaster(db, masterId);
    affected.clear();
  };
  const removeObjectEntries = async (objectId: string) => {
    const objectRows = rows.results.filter((row) => row.object_id === objectId);
    for (const row of objectRows) {
      await db.prepare("DELETE FROM storage_entries WHERE id = ? AND source_id = 'r2-local'").bind(row.id).run();
      removedEntries.add(row.id);
    }
    await cleanupInstances(objectRows.map((row) => row.instance_id).filter((id): id is string => !!id));
    const physicalKey = deletableObjects.get(objectId);
    if (physicalKey) {
      await db.prepare(
        `DELETE FROM storage_objects WHERE id = ? AND physical_key = ?
           AND NOT EXISTS (SELECT 1 FROM storage_entries WHERE object_id = ?)
           AND NOT EXISTS (SELECT 1 FROM song_instances WHERE storage_object_id = ?)`,
      ).bind(objectId, physicalKey, objectId, objectId).run();
    }
  };
  for (const [objectId, physicalKey] of deletableObjects) {
    const entryIds = rows.results.filter(row => row.object_id === objectId).map(row => row.id);
    if (!await lockR2HardDelete(db, objectId, entryIds)) {
      return c.json({ ok: false, partial: removedEntries.size > 0, deleted: removedEntries.size, error: "A file changed during deletion; refresh and try again" }, 409);
    }
    try {
      await env.MUSIC_BUCKET.delete(physicalKey);
    } catch {
      const partial = removedEntries.size > 0;
      return c.json({
        ok: false,
        ...(partial ? { partial: true, deleted: removedEntries.size } : {}),
        error: partial
          ? "Storage deletion partially completed; remaining catalog entries can be retried"
          : "Storage deletion failed; catalog records were retained",
      }, 502);
    }
    await removeObjectEntries(objectId);
    await unlockR2HardDelete(db, objectId);
  }

  const remainingFiles = rows.results.filter((row) => !removedEntries.has(row.id) && row.object_id);
  for (const row of remainingFiles) {
    await db.prepare("DELETE FROM storage_entries WHERE id = ? AND source_id = 'r2-local'").bind(row.id).run();
    removedEntries.add(row.id);
  }
  await cleanupInstances(remainingFiles.map((row) => row.instance_id).filter((id): id is string => !!id));
  const folders = rows.results.filter((row) => !removedEntries.has(row.id))
    .sort((a, b) => b.path.length - a.path.length);
  for (const row of folders) {
    await db.prepare("DELETE FROM storage_entries WHERE id = ? AND source_id = 'r2-local'").bind(row.id).run();
    removedEntries.add(row.id);
  }
  return c.json({ ok: true, deleted: removedEntries.size });
});

// POST /storage/files/moveFolder body: { path: "a", dest: "b/a" }
// — R2 only. A folder move updates D1 paths and parent ids; R2 bytes stay at
// their immutable object keys, so the operation is a single database change.
filesRoutes.post("/files/moveFolder", permissionMiddleware("upload"), async (c) => {
  const env = c.env as Env;
  const body = await c.req.json<{ path?: string; dest?: string }>();
  const path = normalizeFolderPath(body.path);
  const dest = normalizeFolderPath(body.dest);
  if (!path || !dest) return c.json({ ok: false, error: "Invalid path or dest" }, 400);
  if (dest === path || dest.startsWith(`${path}/`)) {
    return c.json({ ok: false, error: "Cannot move a folder into itself" }, 400);
  }

  const db = env.DB;
  const folder = await findR2EntryByPath(db, path);
  if (!folder || folder.kind !== "folder") return c.json({ ok: false, error: "Folder not found" }, 404);
  if (await findR2EntryByPath(db, dest)) return c.json({ ok: false, error: "Destination already exists" }, 409);
  const { parentPath } = splitEntryPath(dest);
  const destParentId = await ensureR2Folder(db, parentPath);
  const now = Math.floor(Date.now() / 1000);
  const oldPrefix = `${path}/`;
  const escapedOldPrefix = `${path.replace(/[\\%_]/g, (ch) => `\\${ch}`)}/%`;
  const rows = await db.prepare(
    "SELECT id, path FROM storage_entries WHERE source_id = ? AND (id = ? OR path LIKE ? ESCAPE '\\') ORDER BY length(path) ASC",
  ).bind(R2_SOURCE_ID, folder.id, escapedOldPrefix).all<{ id: string; path: string }>();
  const updates = rows.results.map((row) => {
    const suffix = row.path === path ? "" : row.path.slice(oldPrefix.length);
    const nextPath = suffix ? `${dest}/${suffix}` : dest;
    const slash = nextPath.lastIndexOf("/");
    const parentId = row.id === folder.id ? destParentId : null;
    return { row, nextPath, name: slash < 0 ? nextPath : nextPath.slice(slash + 1), parentId };
  });
  const parentIds = new Map<string, string | null>();
  const nextByPath = new Map(updates.map((item) => [item.nextPath, item.row.id]));
  for (const item of updates) {
    if (item.row.id === folder.id) parentIds.set(item.row.id, destParentId);
    else {
      const parentPath = item.nextPath.slice(0, item.nextPath.lastIndexOf("/"));
      const movedParentId = nextByPath.get(parentPath);
      if (movedParentId) parentIds.set(item.row.id, movedParentId);
      else {
        const parent = await findR2EntryByPath(db, parentPath);
        parentIds.set(item.row.id, parent?.id || null);
      }
    }
  }
  for (const item of updates) {
    await db.prepare(
      "UPDATE storage_entries SET parent_id = ?, path = ?, display_name = ?, updated_at = ? WHERE id = ?",
    ).bind(parentIds.get(item.row.id) ?? item.parentId, item.nextPath, item.name, now, item.row.id).run();
  }
  return c.json({ ok: true, moved: updates.length });
});

// POST /rest/files/move body: { key: stable physical key, dest: logical path }
filesRoutes.post("/files/move", permissionMiddleware("upload"), async (c) => {
  const env = c.env as Env;
  const body = await c.req.json<{ key: string; dest: string }>();
  const { key, dest } = body;
  if (!key || !dest) return c.json({ ok: false, error: "Missing key or dest" }, 400);
  const entry = await findR2EntryByKey(env.DB, key);
  if (!entry || entry.kind !== "file") return c.json({ ok: false, error: "Source not found" }, 404);
  const logicalDest = normalizeFolderPath(dest);
  if (!logicalDest) return c.json({ ok: false, error: "Invalid destination" }, 400);
  if (logicalDest === entry.path) return c.json({ ok: true });
  if (await findR2EntryByPath(env.DB, logicalDest)) return c.json({ ok: false, error: "Destination already exists" }, 409);
  const { parentPath } = splitEntryPath(logicalDest);
  const parentId = await ensureR2Folder(env.DB, parentPath);
  const slash = logicalDest.lastIndexOf("/");
  await env.DB.prepare(
    "UPDATE storage_entries SET parent_id = ?, path = ?, display_name = ?, updated_at = ? WHERE id = ?",
  ).bind(parentId, logicalDest, slash < 0 ? logicalDest : logicalDest.slice(slash + 1), Math.floor(Date.now() / 1000), entry.id).run();
  return c.json({ ok: true });
});

// POST /rest/files/copy body: { key: stable physical key, dest: logical path }
filesRoutes.post("/files/copy", permissionMiddleware("upload"), async (c) => {
  const env = c.env as Env;
  const body = await c.req.json<{ key: string; dest: string }>();
  const { key, dest } = body;
  if (!key || !dest) return c.json({ ok: false, error: "Missing key or dest" }, 400);

  const source = await findR2EntryByKey(env.DB, key);
  const logicalDest = normalizeFolderPath(dest);
  if (!source || source.kind !== "file" || !logicalDest) {
    return c.json({ ok: false, error: "Source not found" }, 404);
  }
  if (await findR2EntryByPath(env.DB, logicalDest)) return c.json({ ok: false, error: "Destination already exists" }, 409);
  const sourceObject = source.object_id
    ? await env.DB.prepare("SELECT suffix, content_type, size FROM storage_objects WHERE id = ?")
      .bind(source.object_id).first<{ suffix: string; content_type: string | null; size: number }>()
    : null;
  if (!sourceObject) return c.json({ ok: false, error: "Source object metadata not found" }, 404);
  const objectId = createStableObjectId(`${logicalDest}:${crypto.randomUUID()}`);
  const destKey = createStableObjectKey(objectId, sourceObject.suffix);
  if (!await copyR2Object(env, key, destKey)) return c.json({ ok: false, error: "Source not found" }, 404);
  try {
    await registerR2Object(env.DB, {
      objectId,
      physicalKey: destKey,
      logicalPath: logicalDest,
      suffix: sourceObject.suffix,
      contentType: sourceObject.content_type,
      size: sourceObject.size,
      createOnly: true,
    });
  } catch (error) {
    if (await cleanupStorageObject(env.DB, objectId)) await env.MUSIC_BUCKET.delete(destKey).catch(() => {});
    if (await findR2EntryByPath(env.DB, logicalDest)) return c.json({ ok: false, error: "Destination already exists" }, 409);
    throw error;
  }
  return c.json({ ok: true });
});

// Cross-source file copy (byte-level copy between any two adapters).
//
// POST /rest/files/crossCopy body: { srcUri, destSource, destPath }
//
//   srcUri   — Full storage URI of the source file:
//                r2://music/album/track.mp3
//                webdav://<sourceId>/path/track.mp3
//                url://https://...
//                subsonic://<sourceId>/rest/stream?id=...
//
// destSource — 'r2' for the local R2 bucket, OR a storage_sources.id for
//              a remote source. Only r2 and webdav sources are writable;
//              url and subsonic always return an error.
//
//   destPath — Relative path at the destination (e.g. "Music/album/track.mp3").
//              For R2 destinations the path is relative to the library root.
//              For WebDAV it is relative to the source's root.
//
// Optional `registerInstance` body field (mirror-to-R2 flow): when
// present, the endpoint also INSERTs a song_instances row for the new R2
// copy so /rest/stream can select it without waiting for a re-scan.
// Shape: { masterId, suffix, contentType, size, sourceInstanceId }.
// The new instance id is `si-mirror-<rand16>` to distinguish from upload
// and transcode flow ids. The source_type is 'original' (it's a lossless
// copy of the original file, not a transcode).
//
// Response: { ok: true, destUri, instanceId? } or { ok: false, error: "..." }
filesRoutes.post("/files/crossCopy", permissionMiddleware("upload"), releaseR2Path, async (c) => {
  const env = c.env as Env;
  const body = await c.req.json<{
    srcUri?: string;
    destSource?: string;
    destPath?: string;
    registerInstance?: {
      masterId: string;
      suffix: string;
      contentType: string;
      size: number;
      sourceInstanceId: string;
    };
  }>();
  const { srcUri, destSource, destPath, registerInstance } = body;

  if (!srcUri || !destSource || !destPath) {
    return c.json({ ok: false, error: "Missing srcUri, destSource, or destPath" }, 400);
  }

  // ── 1. Resolve source read adapter ──────────────────────────────────────
  const colonIdx = srcUri.indexOf("://");
  if (colonIdx < 0) return c.json({ ok: false, error: "Invalid srcUri: missing scheme" }, 400);
  const srcScheme = srcUri.substring(0, colonIdx) as "r2" | "url" | "webdav" | "subsonic";

  let srcStream: { body: ReadableStream<Uint8Array> | null; statusCode: number; contentType: string };
  switch (srcScheme) {
    case "r2":
      if (await r2TrashBlocksDirectRead(env.DB, srcUri.slice(colonIdx + 3))) {
        return c.json({ ok: false, error: "Source file not found" }, 404);
      }
      srcStream = await createR2Adapter(env.MUSIC_BUCKET).stream(srcUri);
      break;
    case "webdav":
      srcStream = await createWebDAVAdapter(env.DB, env).stream(srcUri);
      break;
    case "url":
      srcStream = await urlAdapter.stream(srcUri);
      break;
    case "subsonic":
      srcStream = await createSubsonicAdapter(env.DB, {}, env).stream(srcUri);
      break;
    default:
      return c.json({ ok: false, error: `Unknown source scheme: ${srcScheme}` }, 400);
  }

  if (!srcStream.body || srcStream.statusCode >= 400) {
    return c.json({ ok: false, error: `Source stream failed with status ${srcStream.statusCode}` }, 502);
  }

  // ── 2. Resolve destination adapter + URI ────────────────────────────────
  let destUri: string;
  let destPut: ((uri: string, body: ReadableStream<Uint8Array>, contentType?: string) => Promise<void>) | null = null;
  let r2Destination: { objectId: string; key: string; logicalPath: string; suffix: string } | null = null;

  if (destSource === "r2") {
    const logicalPath = destPath;
    const suffix = logicalPath.split(".").pop() || "bin";
    const objectId = createStableObjectId(`${logicalPath}:${crypto.randomUUID()}`);
    const key = createStableObjectKey(objectId, suffix);
    r2Destination = { objectId, key, logicalPath, suffix };
    destUri = `r2://${key}`;
    const adapter = createR2Adapter(env.MUSIC_BUCKET);
    destPut = adapter.put!.bind(adapter);
  } else {
    // destSource is a storage_sources.id
    const row = await env.DB.prepare(
      "SELECT id, type FROM storage_sources WHERE id = ? AND enabled = 1",
    ).bind(destSource).first<{ id: string; type: string }>();

    if (!row) {
      return c.json({ ok: false, error: `Destination source not found or disabled: ${destSource}` }, 404);
    }

    switch (row.type) {
      case "r2": {
        const logicalPath = destPath;
        const suffix = logicalPath.split(".").pop() || "bin";
        const objectId = createStableObjectId(`${logicalPath}:${crypto.randomUUID()}`);
        const key = createStableObjectKey(objectId, suffix);
        r2Destination = { objectId, key, logicalPath, suffix };
        destUri = `r2://${key}`;
        const adapter = createR2Adapter(env.MUSIC_BUCKET);
        destPut = adapter.put!.bind(adapter);
        break;
      }
      case "webdav": {
        destUri = `webdav://${row.id}/${destPath}`;
        const wdAdapter = createWebDAVAdapter(env.DB, env);
        destPut = wdAdapter.put!.bind(wdAdapter);
        break;
      }
      case "url":
        return c.json({ ok: false, error: "Destination source is read-only (url)" }, 400);
      case "subsonic":
        return c.json({ ok: false, error: "Destination source is read-only (subsonic)" }, 400);
      default:
        return c.json({ ok: false, error: `Unknown destination source type: ${row.type}` }, 400);
    }
  }

  let r2PathWrite: R2PathWriteLease | null = null;
  if (r2Destination) {
    const previous = await findR2EntryByPath(env.DB, r2Destination.logicalPath);
    if (previous?.kind === "folder") return c.json({ ok: false, error: "Destination is a folder" }, 409);
    if (previous) {
      r2PathWrite = await acquireR2PathWrite(env.DB, r2Destination.logicalPath, previous);
      if (!r2PathWrite) return c.json({ ok: false, error: "The destination changed or is being written" }, 409);
      c.set("r2PathWrite", r2PathWrite);
    }
  }

  // ── 3. Write bytes ───────────────────────────────────────────────────────
  try {
    await destPut(destUri, srcStream.body as ReadableStream<Uint8Array>, srcStream.contentType);
  } catch (e) {
    return c.json(
      { ok: false, error: `Write to destination failed: ${e instanceof Error ? e.message : String(e)}` },
      500,
    );
  }

  // ── 4. Optional song_instance registration for mirrored objects ─────────
  // When the caller provides registerInstance, create a song_instances row
  // pointing at the new R2 copy so /rest/stream can select it immediately.
  let instanceId: string | undefined;
  if (r2Destination) {
    if (r2PathWrite && !await renewR2PathWrite(env.DB, r2PathWrite)) {
      await env.MUSIC_BUCKET.delete(r2Destination.key).catch(() => {});
      return c.json({ ok: false, error: "The destination changed during the copy" }, 409);
    }
    try {
      if (registerInstance) {
        const rand = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
        instanceId = `si-mirror-${rand}`;
      }
      const now = Math.floor(Date.now() / 1000);
      // Copy physical params from the source instance so the stream selector
      // has bit_rate/duration/etc. without re-parsing.
      const sourceRow = registerInstance ? await env.DB.prepare(
        "SELECT bit_rate, sample_rate, bit_depth, channels, duration, size, content_type, suffix, transcode_profile FROM song_instances WHERE id = ?",
      ).bind(registerInstance.sourceInstanceId).first<{
        bit_rate: number | null; sample_rate: number | null; bit_depth: number | null;
        channels: number | null; duration: number | null; size: number | null;
        content_type: string | null; suffix: string | null; transcode_profile: string | null;
      }>() : null;
      if (registerInstance) await env.DB.prepare(
        `INSERT INTO song_instances
           (id, master_id, source_id, source_type, parent_instance_id,
            storage_uri, storage_object_id, transcode_profile, suffix, content_type,
            bit_rate, sample_rate, bit_depth, channels, duration, size,
            tag_scanned, created_at, updated_at)
         VALUES (?, ?, 'r2-local', 'original', ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      ).bind(
        instanceId,
        registerInstance.masterId,
        registerInstance.sourceInstanceId,
        destUri,
        r2Destination.objectId,
        sourceRow?.suffix || registerInstance.suffix,
        sourceRow?.content_type || registerInstance.contentType,
        sourceRow?.bit_rate ?? null,
        sourceRow?.sample_rate ?? null,
        sourceRow?.bit_depth ?? null,
        sourceRow?.channels ?? null,
        sourceRow?.duration ?? null,
        sourceRow?.size ?? registerInstance.size,
        now,
        now,
      ).run();
      await registerR2Object(env.DB, {
        objectId: r2Destination.objectId,
        physicalKey: r2Destination.key,
        logicalPath: r2Destination.logicalPath,
        suffix: sourceRow?.suffix || r2Destination.suffix,
        contentType: sourceRow?.content_type || registerInstance?.contentType || null,
        size: sourceRow?.size ?? registerInstance?.size ?? null,
        instanceId: instanceId || null,
        createOnly: !r2PathWrite,
      });
    } catch (e) {
      if (!r2PathWrite && await findR2EntryByPath(env.DB, r2Destination.logicalPath)) {
        if (await cleanupStorageObject(env.DB, r2Destination.objectId)) await env.MUSIC_BUCKET.delete(r2Destination.key).catch(() => {});
        return c.json({ ok: false, error: "Destination already exists" }, 409);
      }
      console.error(`[crossCopy] instance registration failed:`, e);
      instanceId = undefined;
    }
  }

  return c.json({ ok: true, destUri, ...(instanceId ? { instanceId } : {}) });
});

// part of the Subsonic protocol surface at /rest/*; storage/files.ts owns the
// non-Subsonic R2 / WebDAV management endpoints only).
