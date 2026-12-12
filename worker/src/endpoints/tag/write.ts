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

import { Hono } from "hono";
import { permissionMiddleware } from "../../auth";
import { md5 } from "../../utils/md5";
import {
  artistInsertStatements,
  parseAlbumArtistCredit,
  parseArtistCredits,
  songArtistStatements,
  deleteUnusedArtists,
} from "../../utils/artistCredits";
import { retainCompilationAlbum } from "../../utils/albumIdentity";
import { createQueries } from "../../db/queries";
import type { SongInstance } from "../../types/entities";

type Queries = ReturnType<typeof createQueries>;
import { requiredPrefixLen, rebuildTagPrefix, planWavRewrite } from "../../utils/tagwrite";
import { planMp4Rewrite } from "../../utils/mp4Tagwrite";
import type { TagWriteCover } from "../../utils/tagwrite";
import { encodePath } from "../storage/scan";
import type { SongTags } from "../../utils/tags";
import { dispatchWorkBatch } from "../edgesonic/work";
import { deserializeRich, normalizeRichLyrics, richLyricsToLrc } from "../../utils/richLyrics";
import { parseNetEaseLyrics } from "../../../../shared/neteaseLyrics";
import { findR2EntryByPath, findR2EntryByUri, registerR2Object } from "../../utils/storageResolver";
import { createStableObjectId, createStableObjectKey, splitEntryPath } from "../../utils/storageObjects";

export const tagEditRoutes = new Hono();

// strings verbatim; the worker interprets them. They are matched exactly
// (case-sensitive, no surrounding whitespace) so real tag values that happen
// to contain these tokens are unaffected.
const KW_NULL = "{null}";
const KW_WRITE = "{write}";
const KW_EXPORT = "{export}";
const KEYWORDS = new Set([KW_NULL, KW_WRITE, KW_EXPORT]);
function isKeyword(v: unknown): boolean {
  return typeof v === "string" && KEYWORDS.has(v);
}
// Fields that support keyword semantics. lyrics + a dedicated cover keyword
// channel (coverData carries the literal — see parseCoverKeyword below).
function isLyricsKeyword(v: unknown): boolean {
  return isKeyword(v) && (v === KW_NULL || v === KW_WRITE || v === KW_EXPORT);
}

function libraryLyricsForFile(master: { lyrics: string | null; lyrics_rich: string | null }): string | null {
  if (master.lyrics?.trim()) return parseNetEaseLyrics(master.lyrics);
  const rich = deserializeRich(master.lyrics_rich);
  return rich ? richLyricsToLrc(normalizeRichLyrics(rich)) : null;
}

const HEAD_FETCH = 512 * 1024;
const MAX_REWRITE_BYTES = 80 * 1024 * 1024; // whole file is buffered for the rewrite
const MAX_COVER_BYTES = 500 * 1024;
const BATCH_MAX = 50; // Workers single-request CPU budget bounds batch fan-out.

interface SourceRow {
  id: string;
  base_url: string;
  username: string | null;
  password: string | null;
  root_path: string | null;
}

interface FileResult {
  instanceId: string;
  uri: string;
  written: boolean;
  reason?: string;
  sidecar?: string;
}

interface FileRewrite {
  written: boolean;
  reason?: string;
  newSize?: number;
}

interface ApplyResult {
  ok: boolean;
  masterId?: string;
  albumId?: string;
  artistId?: string;
  files?: FileResult[];
  error?: string;
}

// ============================================================================
// POST /rest/writeTags body: { id: <masterId|instanceId>, tags: SongTags }
// Single-song edit. The batch endpoint reuses applyTagsToSong below.
// ============================================================================
tagEditRoutes.post("/write", permissionMiddleware("edit_tags"), async (c) => {
  const env = c.env as Env;
  const db = env.DB;
  const queries = createQueries(db);

  const body = await c.req.json<{ id?: string; tags?: SongTags; coverData?: string; coverMime?: string }>().catch(() => null);
  if (!body?.id || !body.tags) return c.json({ ok: false, error: "Missing id or tags" }, 400);

  const tags = cleanInput(body.tags);
  // `coverData` instead of base64 image bytes. Detected here so parseCover never
  // sees it (it would fail base64 decoding and 400 the request).
  const coverKeyword = (body.coverData === KW_WRITE || body.coverData === KW_EXPORT) ? body.coverData : undefined;
  const parsed = coverKeyword ? null : parseCover(body.coverData, body.coverMime);
  if (parsed && "error" in parsed) return c.json({ ok: false, error: parsed.error }, 400);
  const cover = parsed ?? undefined;
  // tag fields are optional when a cover is provided — cover-only edits still legitimately update the file
  if (!Object.keys(tags).length && !cover && !coverKeyword) return c.json({ ok: false, error: "No tag fields provided" }, 400);

  const sources = await loadSources(db);
  const res = await applyTagsToSong(env, db, queries, sources, body.id, tags, cover, coverKeyword);
  if (!res.ok) {
    const status = res.error === "Song not found" ? 404 : 500;
    return c.json({ ok: false, error: res.error || "Write failed" }, status);
  }
  return c.json({
    ok: true,
    masterId: res.masterId,
    albumId: res.albumId,
    artistId: res.artistId,
    files: res.files,
  });
});

// ============================================================================
// POST /rest/batchWriteTags body: { ids: string[], patch: Partial<SongTags> }
// Applies the same tag patch to up to BATCH_MAX songs; per-song results.
// ============================================================================
tagEditRoutes.post("/batchWrite", permissionMiddleware("edit_tags"), async (c) => {
  const env = c.env as Env;
  const db = env.DB;
  const queries = createQueries(db);

  const body = await c.req.json<{ ids?: string[]; patch?: SongTags; coverData?: string; coverMime?: string }>().catch(() => null);
  if (!body || !Array.isArray(body.ids) || !body.patch) {
    return c.json({ ok: false, error: "Missing ids or patch" }, 400);
  }
  if (body.ids.length === 0) return c.json({ ok: false, error: "Empty ids" }, 400);
  if (body.ids.length > BATCH_MAX) {
    return c.json({ ok: false, error: `Batch size exceeds limit (${BATCH_MAX})` }, 400);
  }

  const patch = cleanInput(body.patch);
  const coverKeyword = (body.coverData === KW_WRITE || body.coverData === KW_EXPORT) ? body.coverData : undefined;
  const parsed = coverKeyword ? null : parseCover(body.coverData, body.coverMime);
  if (parsed && "error" in parsed) return c.json({ ok: false, error: parsed.error }, 400);
  const cover = parsed ?? undefined;
  if (!Object.keys(patch).length && !cover && !coverKeyword) {
    return c.json({ ok: false, error: "Patch contains no recognised fields" }, 400);
  }

  const sources = await loadSources(db);
  const results: Array<{
    id: string;
    ok: boolean;
    masterId?: string;
    error?: string;
    files?: FileResult[];
  }> = [];
  let succeeded = 0;
  let failed = 0;

  // Sequential: keeps D1 contention low and stays within the Workers CPU budget
  // for a 50-item burst. Each entry is independent — one bad id never poisons
  // the others; per-row error string lands on the failed result.
  for (const id of body.ids) {
    try {
      const res = await applyTagsToSong(env, db, queries, sources, id, patch, cover, coverKeyword);
      if (res.ok) {
        succeeded++;
        results.push({ id, ok: true, masterId: res.masterId, files: res.files });
      } else {
        failed++;
        results.push({ id, ok: false, error: res.error || "Write failed" });
      }
    } catch (e) {
      failed++;
      results.push({ id, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  return c.json({ ok: true, results, succeeded, failed });
});

// ============================================================================
// POST /tag/rescan body: { ids: string[] }
// Library.vue batch toolbar "重新扫描" action. For each master id,
// resets tag_scanned=0 on its 'original' instances (transcoded/cached
// derivatives are skipped — re-reading a transcode output's tags is
// meaningless, we want the true source file re-parsed) and force-redispatches
// a metadata work_queue task with upsert:true so an instance whose task_queue
// row already reached a terminal state actually comes back to 'queued'
// instead of the INSERT OR IGNORE dedupKey no-op (see work.ts DispatchInput).
// ============================================================================
tagEditRoutes.post("/rescan", permissionMiddleware("edit_tags"), async (c) => {
  const env = c.env as Env;
  const db = env.DB;
  const queries = createQueries(db);

  const body = await c.req.json<{ ids?: string[] }>().catch(() => null);
  if (!body || !Array.isArray(body.ids) || body.ids.length === 0) {
    return c.json({ ok: false, error: "Missing ids" }, 400);
  }
  if (body.ids.length > BATCH_MAX) {
    return c.json({ ok: false, error: `Batch size exceeds limit (${BATCH_MAX})` }, 400);
  }

  const targets: Array<{ masterId: string; instanceId: string; uri: string; suffix: string; size: number }> = [];
  let skipped = 0;
  for (const masterId of body.ids) {
    const instances = await queries.getSongInstances(masterId);
    const originals = instances.filter((i) => i.source_type === "original");
    if (originals.length === 0) { skipped++; continue; }
    for (const inst of originals) {
      targets.push({ masterId, instanceId: inst.id, uri: inst.storage_uri, suffix: inst.suffix, size: inst.size ?? 0 });
    }
  }
  if (targets.length === 0) {
    return c.json({ ok: false, error: "No eligible (original) instances found for the given ids" }, 404);
  }

  const taskIds = targets.map((target) => `wt-metadata-${target.instanceId}`);
  for (let i = 0; i < taskIds.length; i += 80) {
    const chunk = taskIds.slice(i, i + 80);
    const placeholders = chunk.map(() => "?").join(",");
    const pending = await db.prepare(
      `SELECT id FROM work_queue WHERE id IN (${placeholders})
         AND status = 'completed' AND error_message GLOB 'metadata_apply:*'
       LIMIT 1`,
    ).bind(...chunk).first<{ id: string }>();
    if (pending) {
      return c.json({ ok: false, error: "Metadata is still being applied; retry shortly" }, 409);
    }
  }

  const now = Math.floor(Date.now() / 1000);
  const resetStmts = targets.flatMap((t) => [
    db.prepare("UPDATE song_instances SET tag_scanned = 0, updated_at = ? WHERE id = ?").bind(now, t.instanceId),
    db.prepare("DELETE FROM kv_store WHERE key = ?").bind(`metadata:manual:${t.masterId}`),
  ]);
  for (let i = 0; i < resetStmts.length; i += 80) {
    await db.batch(resetStmts.slice(i, i + 80));
  }

  const dispatchedIds = await dispatchWorkBatch(db, targets.map((t) => ({
    taskType: "metadata",
    payload: { instanceId: t.instanceId, sourceUri: t.uri, suffix: t.suffix, size: t.size },
    requiredCaps: ["music-metadata"],
    priority: 3, // ahead of routine scan dispatch (priority 5) — user explicitly asked for this
    dedupKey: t.instanceId,
    upsert: true,
  })), env);

  return c.json({ ok: true, dispatched: dispatchedIds.length, skipped });
});

// ============================================================================
// Core: apply a tag patch to a single song (D1 relink + per-instance file write).
// Used by both writeTags (single) and batchWriteTags (loop).
//
// the cover field; `tags.lyrics` may carry the same keywords for the lyrics
// field. The keyword detection happens here (worker-side), the frontend just
// forwards whatever string the user typed.
// ============================================================================
async function applyTagsToSong(
  env: Env,
  db: D1Database,
  queries: Queries,
  sources: Map<string, SourceRow>,
  idOrInstanceId: string,
  tags: SongTags,
  cover?: TagWriteCover,
  coverKeyword?: string,
): Promise<ApplyResult> {
  tags = { ...tags };
  const editedCover = cover;
  let master = await queries.getSongMaster(idOrInstanceId);
  if (!master) {
    const inst = await queries.getSongInstance(idOrInstanceId);
    if (inst) master = await queries.getSongMaster(inst.master_id);
  }
  if (!master) return { ok: false, error: "Song not found" };

  // tags.lyrics; we pull it out here so the downstream D1 UPDATE / file write
  // branches can distinguish "write the D1 value back into the file" from a
  // normal lyric string edit.
  const lyricsKeyword = isLyricsKeyword(tags.lyrics) ? tags.lyrics : undefined;
  if (lyricsKeyword) delete tags.lyrics;
  const hasOrdinaryTags = Object.keys(tags).length > 0;

  // lyrics string so buildUSLTFrame / buildVorbisComment emit it. We re-inject
  // it into `tags.lyrics` (a real string, not a keyword) right before the
  // rewriteInstance loop. The D1 row is already current (no UPDATE needed for
  // a `{write}` since the value is unchanged), so we skip the COALESCE path
  // for lyrics by leaving tags.lyrics set only when the keyword is `{write}`.
  const libraryLyrics = lyricsKeyword === KW_WRITE || lyricsKeyword === KW_EXPORT ? libraryLyricsForFile(master) : null;
  if (libraryLyrics && hasOrdinaryTags) {
    tags.lyrics = libraryLyrics;
  }

  // Sidecar operations are reported per instance. They must not be allowed to
  // masquerade as a successful tag edit when a source is read-only or a PUT
  // fails.
  const sidecarFiles: FileResult[] = [];
  if (lyricsKeyword === KW_EXPORT || coverKeyword === KW_EXPORT) {
    const instances = await queries.getSongInstances(master.id);
    for (const inst of instances) {
      if (lyricsKeyword === KW_EXPORT && libraryLyrics) {
        const result = await exportLrcSidecar(env, sources, inst.storage_uri, libraryLyrics).catch((e): SidecarResult => ({ written: false, reason: e instanceof Error ? e.message : String(e) }));
        sidecarFiles.push({ instanceId: inst.id, uri: inst.storage_uri, written: result.written, reason: result.reason, sidecar: result.path });
      } else if (lyricsKeyword === KW_EXPORT) {
        sidecarFiles.push({ instanceId: inst.id, uri: inst.storage_uri, written: false, reason: "no lyrics in library" });
      }
      if (coverKeyword === KW_EXPORT) {
        const album = await db.prepare("SELECT cover_r2_key FROM albums WHERE id = ?")
          .bind(master.album_id).first<{ cover_r2_key: string | null }>();
        if (album?.cover_r2_key) {
          const obj = await env.MUSIC_BUCKET.get(album.cover_r2_key);
          if (obj) {
            const bytes = new Uint8Array(await obj.arrayBuffer());
            const result = await exportCoverSidecar(env, sources, inst.storage_uri, bytes).catch((e): SidecarResult => ({ written: false, reason: e instanceof Error ? e.message : String(e) }));
            sidecarFiles.push({ instanceId: inst.id, uri: inst.storage_uri, written: result.written, reason: result.reason, sidecar: result.path });
          }
          else sidecarFiles.push({ instanceId: inst.id, uri: inst.storage_uri, written: false, reason: "cover not found" });
        } else {
          sidecarFiles.push({ instanceId: inst.id, uri: inst.storage_uri, written: false, reason: "cover not found" });
        }
      }
    }
    // export is a pure sidecar op — no D1 mutation, no embedded rewrite.
    // If only export was requested (no other tag fields, no embedded cover
    // write), return now; otherwise fall through to handle the rest.
    const onlyExport = !Object.keys(tags).length && !cover &&
      (!coverKeyword || coverKeyword === KW_EXPORT) &&
      (!lyricsKeyword || lyricsKeyword === KW_EXPORT);
    if (onlyExport) {
      return { ok: true, masterId: master.id, albumId: master.album_id, artistId: master.artist_id, files: sidecarFiles };
    }
  }

  // rewriteInstance as a TagWriteCover so buildAPICFrame / buildFLACPictureBlock
  // embed them into each instance.
  if (coverKeyword === KW_WRITE && !cover) {
    const album = await db.prepare("SELECT cover_r2_key FROM albums WHERE id = ?")
      .bind(master.album_id).first<{ cover_r2_key: string | null }>();
    if (album?.cover_r2_key) {
      const obj = await env.MUSIC_BUCKET.get(album.cover_r2_key);
      if (obj) {
        const bytes = new Uint8Array(await obj.arrayBuffer());
        if (bytes.length > 0 && bytes.length <= MAX_COVER_BYTES) {
          const mime = (obj.httpMetadata?.contentType || "image/jpeg").toLowerCase();
          const normalized = (mime === "image/png") ? "image/png" : "image/jpeg";
          cover = { mime: normalized, data: bytes };
        }
      }
    }
    // If the album has no cover or R2 fetch failed, fall through with no cover
    // — the tag patch (if any) still applies.
  }

  // Keyword-only lyric actions must never derive a new artist/album link.
  // `{write}` is a file operation, while `{null}` only clears the library
  // value. Both are valid without any ordinary tag fields.
  if (!Object.keys(tags).length && !cover && lyricsKeyword === KW_NULL) {
    const now = Math.floor(Date.now() / 1000);
    await db.batch([
      db.prepare("UPDATE song_masters SET lyrics = NULL, lyrics_rich = NULL, updated_at = ? WHERE id = ?").bind(now, master.id),
      db.prepare("INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").bind(`metadata:manual:${master.id}`, String(master.created_at), now),
    ]);
    return { ok: true, masterId: master.id, albumId: master.album_id, artistId: master.artist_id, files: sidecarFiles };
  }
  if (!Object.keys(tags).length && !cover && lyricsKeyword === KW_WRITE) {
    const instances = await queries.getSongInstances(master.id);
    const files = libraryLyrics
      ? await writeTagFiles(env, sources, instances, { lyrics: libraryLyrics })
      : instances.map(inst => ({ instanceId: inst.id, uri: inst.storage_uri, written: false, reason: "no lyrics in library" }));
    return { ok: true, masterId: master.id, albumId: master.album_id, artistId: master.artist_id, files: [...sidecarFiles, ...files] };
  }

  // --- D1 relink (same id derivation as scanTags so edits and scans converge) ---
  // Cover-only edits preserve the existing artist and album links.
  if (!Object.keys(tags).length && cover) {
    if (editedCover) await saveLibraryCover(env, master.id, master.album_id, editedCover);
    const instances = await queries.getSongInstances(master.id);
    const files = await writeTagFiles(env, sources, instances, tags, cover);
    return { ok: true, masterId: master.id, albumId: master.album_id, artistId: master.artist_id, files: [...sidecarFiles, ...files] };
  }

  const curArtist = await db.prepare("SELECT name FROM artists WHERE id = ?")
    .bind(master.artist_id).first<{ name: string }>();
  const curAlbum = await db.prepare("SELECT name, compilation, year, genre, cover_r2_key FROM albums WHERE id = ?")
    .bind(master.album_id).first<{ name: string; compilation: number; year: number | null; genre: string | null; cover_r2_key: string | null }>();

  // album/albumArtist/genre) the keyword has already been preserved by
  // cleanInput as the literal token; we translate it to an empty string here
  // so the relink + UPDATE path writes '' into D1. For lyrics, `{null}` means
  // UPDATE lyrics = NULL (handled below via a dedicated branch). For numeric
  // fields (year/track) we don't accept `{null}` — cleanInput never passes
  // them through as keywords (only lyrics is keyword-enabled in cleanInput).
  const title = tags.title === KW_NULL ? "" : (tags.title || master.title);
  const artistChanged = tags.artist !== undefined;
  const artistName = tags.artist === KW_NULL ? "Unknown Artist" : (tags.artist || curArtist?.name || "Unknown Artist");
  const artistCredits = artistChanged ? parseArtistCredits(artistName) : [];
  const currentAlbumArtist = master.album_artist_id
    ? await db.prepare("SELECT name FROM artists WHERE id = ?").bind(master.album_artist_id).first<{ name: string }>()
    : null;
  const albumArtistName = tags.albumArtist === undefined
    ? currentAlbumArtist?.name
    : tags.albumArtist === KW_NULL ? "" : tags.albumArtist;
  const albumArtist = parseAlbumArtistCredit(albumArtistName);
  const albumArtistCredits = albumArtist ? [albumArtist] : [];
  const primaryArtist = artistCredits[0];
  const linkArtistName = albumArtist?.name || primaryArtist?.name || curArtist?.name || "Unknown Artist";
  const albumName = tags.album === KW_NULL ? "Unknown Album" : (tags.album || curAlbum?.name || "Unknown Album");
  const genreValue = tags.genre === KW_NULL ? "" : tags.genre;
  const artistId = primaryArtist?.id || master.artist_id;
  const albumIdentityChanged = artistChanged || tags.albumArtist !== undefined || tags.album !== undefined;
  const albumId = albumIdentityChanged && !retainCompilationAlbum(
    curAlbum, albumName, tags.albumArtist === KW_NULL ? "" : tags.albumArtist, currentAlbumArtist?.name,
  )
    ? "al-" + md5(linkArtistName + " " + albumName).substring(0, 10)
    : master.album_id;
  const now = Math.floor(Date.now() / 1000);
  const oldAlbumId = master.album_id;
  const displacedArtistIds = new Set<string>();
  if (artistChanged || tags.albumArtist !== undefined) {
    if (artistChanged) {
      displacedArtistIds.add(master.artist_id);
      const oldCredits = await db.prepare("SELECT artist_id FROM song_artists WHERE song_id = ?")
        .bind(master.id).all<{ artist_id: string }>();
      for (const credit of oldCredits.results) displacedArtistIds.add(credit.artist_id);
    }
    if (tags.albumArtist !== undefined && master.album_artist_id) {
      displacedArtistIds.add(master.album_artist_id);
    }
  }

  //  `{null}` → explicit UPDATE lyrics = NULL (separate stmt below)
  //  `{write}` → D1 unchanged; tags.lyrics now holds master.lyrics so the
  //             COALESCE path writes the same value back (no-op effectively)
  //  `{export}` → D1 unchanged (handled above, sidecar only)
  //  normal string → COALESCE path (existing behaviour)
  const lyricsNull = lyricsKeyword === KW_NULL;

  await db.batch([
    ...artistInsertStatements(db, [...artistCredits, ...albumArtistCredits], now),
    db.prepare("INSERT OR IGNORE INTO albums (id, name, sort_name, year, genre, cover_r2_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(albumId, albumName, albumName.toLowerCase(), tags.year ?? curAlbum?.year ?? null, genreValue ?? curAlbum?.genre ?? null, curAlbum?.cover_r2_key ?? null, now, now),
    db.prepare(
      `UPDATE song_masters SET
         album_id = ?, artist_id = ?,
         album_artist_id = CASE WHEN ? THEN ? ELSE album_artist_id END,
         title = ?, sort_title = ?,
         track = COALESCE(?, track), disc = COALESCE(?, disc), genre = COALESCE(?, genre),
         lyrics = COALESCE(?, lyrics), lyrics_rich = CASE WHEN ? THEN NULL ELSE lyrics_rich END, updated_at = ?
       WHERE id = ?`
    ).bind(albumId, artistId, tags.albumArtist !== undefined, albumArtist?.id ?? null, title, title.toLowerCase(), tags.track ?? null, tags.disc ?? null, genreValue ?? null, tags.lyrics ?? null, tags.lyrics !== undefined && !lyricsKeyword, now, master.id),
    ...(artistChanged ? songArtistStatements(db, master.id, artistCredits) : []),
    // manual edits win over future scans
    db.prepare("UPDATE song_instances SET tag_scanned = 1 WHERE master_id = ?").bind(master.id),
    db.prepare("INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").bind(`metadata:manual:${master.id}`, String(master.created_at), now),
  ]);
  if (lyricsNull) {
    // explicit UPDATE. This is the only field whose "clear" semantics map
    // to SQL NULL (string fields use '' via the relink path above).
    await db.prepare("UPDATE song_masters SET lyrics = NULL, lyrics_rich = NULL, updated_at = ? WHERE id = ?")
      .bind(now, master.id).run();
  }
  if (tags.year !== undefined || genreValue !== undefined) {
    await db.prepare("UPDATE albums SET year = COALESCE(?, year), genre = COALESCE(?, genre), updated_at = ? WHERE id = ?")
      .bind(tags.year ?? null, genreValue ?? null, now, albumId).run();
  }
  if (editedCover) await saveLibraryCover(env, master.id, albumId, editedCover);

  if (albumId !== oldAlbumId) {
    await db.prepare("DELETE FROM albums WHERE id = ? AND NOT EXISTS (SELECT 1 FROM song_masters WHERE album_id = ?)")
      .bind(oldAlbumId, oldAlbumId).run();
  }
  await deleteUnusedArtists(db, displacedArtistIds);

  const instances = await queries.getSongInstances(master.id);
  const files = await writeTagFiles(env, sources, instances, tags, cover, [albumId, oldAlbumId]);
  return { ok: true, masterId: master.id, albumId, artistId, files: [...sidecarFiles, ...files] };
}

async function writeTagFiles(
  env: Env,
  sources: Map<string, SourceRow>,
  instances: SongInstance[],
  tags: SongTags,
  cover?: TagWriteCover,
  albumIds: string[] = [],
): Promise<FileResult[]> {
  const files: FileResult[] = [];
  const rewrites = new Map<string, FileRewrite>();
  for (const inst of instances) {
    const uri = inst.storage_uri;
    let result = rewrites.get(uri);
    if (!result) {
      result = await rewriteInstance(env, sources, uri, (inst.suffix || "").toLowerCase(), inst.content_type, tags, cover)
        .catch((error): FileRewrite => ({ written: false, reason: error instanceof Error ? error.message : String(error) }));
      rewrites.set(uri, result);
    }
    files.push({ instanceId: inst.id, uri, written: result.written, reason: result.reason });
  }
  const db = env.DB;
  const now = Math.floor(Date.now() / 1000);
  const changes: D1PreparedStatement[] = [];
  const writtenUris: string[] = [];
  for (const [uri, result] of rewrites) {
    if (!result.written || result.newSize === undefined) continue;
    writtenUris.push(uri);
    changes.push(db.prepare("UPDATE song_instances SET size = ?, updated_at = ? WHERE storage_uri = ? AND size IS NOT ?")
      .bind(result.newSize, now, uri, result.newSize));
    if (uri.startsWith("r2://objects/")) {
      changes.push(db.prepare("UPDATE storage_objects SET size = ?, updated_at = ? WHERE physical_key = ? AND size IS NOT ?")
        .bind(result.newSize, now, uri.slice("r2://".length), result.newSize));
    }
  }
  if (albumIds.length || changes.length) {
    changes.push(db.prepare(
      `UPDATE albums SET
         song_count = (SELECT COUNT(*) FROM song_masters WHERE album_id = albums.id),
         duration = (SELECT COALESCE(SUM(duration), 0) FROM song_masters WHERE album_id = albums.id),
         size = (SELECT COALESCE(SUM(si.size), 0) FROM song_instances si
                  JOIN song_masters sm ON sm.id = si.master_id WHERE sm.album_id = albums.id),
         updated_at = ?
       WHERE id IN (
         SELECT value FROM json_each(?)
         UNION
         SELECT sm.album_id FROM song_masters sm JOIN song_instances si ON si.master_id = sm.id
            WHERE si.storage_uri IN (SELECT value FROM json_each(?))
       )`,
    ).bind(now, JSON.stringify(albumIds), JSON.stringify(writtenUris)));
    await db.batch(changes);
  }
  return files;
}

async function saveLibraryCover(env: Env, masterId: string, albumId: string, cover: TagWriteCover): Promise<void> {
  const key = `covers/${albumId}/edit-${crypto.randomUUID()}`;
  await env.MUSIC_BUCKET.put(key, cover.data, { httpMetadata: { contentType: cover.mime } });
  const now = Math.floor(Date.now() / 1000);
  try {
    await env.DB.batch([
      env.DB.prepare("UPDATE albums SET cover_r2_key = ?, updated_at = ? WHERE id = ?").bind(key, now, albumId),
      env.DB.prepare("UPDATE song_masters SET cover_r2_key = ?, updated_at = ? WHERE id = ?").bind(key, now, masterId),
    ]);
  } catch (error) {
    try {
      const reference = await env.DB.prepare("SELECT 1 AS present WHERE EXISTS (SELECT 1 FROM albums WHERE cover_r2_key = ?) OR EXISTS (SELECT 1 FROM song_masters WHERE cover_r2_key = ?)")
        .bind(key, key).first<{ present: number }>();
      if (!reference) await env.MUSIC_BUCKET.delete(key);
    } catch { /* Keep the object if its reference cannot be checked. */ }
    throw error;
  }
}

async function loadSources(db: D1Database): Promise<Map<string, SourceRow>> {
  const sources = new Map<string, SourceRow>();
  const rows = await db.prepare(
    "SELECT id, base_url, username, password, root_path FROM storage_sources WHERE enabled = 1"
  ).all<SourceRow>();
  for (const s of rows.results) sources.set(s.id, s);
  return sources;
}

// Validate + decode `coverData` (base64) and `coverMime` from the request body.
// Returns null when no cover was supplied, a TagWriteCover on success, or an
// { error } envelope so the caller can pass it through to a 400 response.
function parseCover(coverData?: string, coverMime?: string): TagWriteCover | { error: string } | null {
  if (!coverData) return null;
  const mime = (coverMime || "image/jpeg").toLowerCase();
  if (mime !== "image/jpeg" && mime !== "image/png") {
    return { error: `Unsupported cover mime: ${mime}` };
  }
  const data = decodeBase64(coverData);
  if (!data) return { error: "Invalid base64 coverData" };
  if (data.length > MAX_COVER_BYTES) {
    return { error: `Cover exceeds ${MAX_COVER_BYTES} bytes (${data.length})` };
  }
  if (data.length === 0) return { error: "Empty cover data" };
  return { mime, data };
}

function decodeBase64(s: string): Uint8Array | null {
  try {
    // strip whitespace + optional data URL prefix the UI may forward
    const clean = s.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

// of headroom for plain-text translations / annotations while keeping a single
// row well under D1's per-row limit.
const MAX_LYRICS_BYTES = 50 * 1024;

function cleanInput(t: SongTags): SongTags {
  const out: SongTags = {};
  // can detect them. Only lyrics supports `{write}` / `{export}`; other fields
  // accept just `{null}` (clear). Normal non-keyword values go through the
  // existing trim-non-empty path.
  if (t.title === KW_NULL) out.title = KW_NULL;
  else if (t.title?.trim()) out.title = t.title.trim();
  if (t.artist === KW_NULL) out.artist = KW_NULL;
  else if (t.artist?.trim()) out.artist = t.artist.trim();
  if (t.album === KW_NULL) out.album = KW_NULL;
  else if (t.album?.trim()) out.album = t.album.trim();
  if (t.albumArtist === KW_NULL) out.albumArtist = KW_NULL;
  else if (t.albumArtist?.trim()) out.albumArtist = t.albumArtist.trim();
  if (t.genre === KW_NULL) out.genre = KW_NULL;
  else if (t.genre?.trim()) out.genre = t.genre.trim();
  const track = Number(t.track), disc = Number(t.disc), year = Number(t.year);
  if (Number.isInteger(track) && track > 0) out.track = track;
  if (Number.isInteger(disc) && disc > 0) out.disc = disc;
  if (Number.isInteger(year) && year > 0) out.year = year;
  // Embedded lyrics use the supported format writer after the library is saved.
  if (typeof t.lyrics === "string") {
    if (isLyricsKeyword(t.lyrics)) {
      out.lyrics = t.lyrics;
    } else {
      const trimmed = t.lyrics.trim();
      if (trimmed.length > 0 && trimmed.length <= MAX_LYRICS_BYTES) {
        out.lyrics = trimmed;
      }
    }
  }
  return out;
}

async function rewriteInstance(
  env: Env,
  sources: Map<string, SourceRow>,
  uri: string,
  suffix: string,
  contentType: string | null,
  tags: SongTags,
  cover?: TagWriteCover,
): Promise<FileRewrite> {
  if (suffix !== "mp3" && suffix !== "flac" && suffix !== "wav" && suffix !== "m4a" && suffix !== "mp4") return { written: false, reason: `format .${suffix} not rewritable` };

  if (uri.startsWith("r2://")) {
    const key = uri.substring(5);
    if (suffix === "wav" || suffix === "m4a" || suffix === "mp4") {
      const meta = await env.MUSIC_BUCKET.head(key);
      if (!meta) return { written: false, reason: "object not found" };
      const get = async (offset: number, length: number) => {
        const obj = await env.MUSIC_BUCKET.get(key, { range: { offset, length }, onlyIf: { etagMatches: meta.etag } });
        if (!obj || !("body" in obj)) throw new Error("object changed during rewrite");
        return obj;
      };
      const planner = suffix === "wav" ? planWavRewrite : planMp4Rewrite;
      const plan = await planner(meta.size, async (offset, length) => new Uint8Array(await (await get(offset, length)).arrayBuffer()), tags, cover);
      if (!plan) return { written: false, reason: "unsupported tag layout" };
      const fixed = new FixedLengthStream(plan.size);
      const abort = new AbortController();
      const piping = rewriteStream(plan.parts, async (offset, length) => (await get(offset, length)).body, abort.signal).pipeTo(fixed.writable, { signal: abort.signal });
      try {
        await Promise.all([piping, env.MUSIC_BUCKET.put(key, fixed.readable, {
          onlyIf: { etagMatches: meta.etag }, httpMetadata: meta.httpMetadata, customMetadata: meta.customMetadata,
        }).then(result => { if (!result) throw new Error("object changed during rewrite"); })]);
      } catch (error) {
        abort.abort();
        void piping.catch(() => {});
        throw error;
      }
      return { written: true, newSize: plan.size };
    }
    const headObj = await env.MUSIC_BUCKET.get(key, { range: { offset: 0, length: HEAD_FETCH } });
    if (!headObj) return { written: false, reason: "object not found" };
    const meta = await env.MUSIC_BUCKET.head(key);
    const totalSize = meta?.size ?? 0;
    if (totalSize > MAX_REWRITE_BYTES) return { written: false, reason: "file too large to rewrite" };

    let head = new Uint8Array(await headObj.arrayBuffer());
    const need = requiredPrefixLen(head, suffix);
    if (need === null) return { written: false, reason: "unsupported tag layout" };
    if (need > head.length) {
      const bigger = await env.MUSIC_BUCKET.get(key, { range: { offset: 0, length: need } });
      if (!bigger) return { written: false, reason: "object not found" };
      head = new Uint8Array(await bigger.arrayBuffer());
    }
    const rw = rebuildTagPrefix(head, suffix, tags, cover);
    if (!rw) return { written: false, reason: "unsupported tag layout" };

    const restLen = totalSize - rw.oldPrefixLen;
    const out = new Uint8Array(rw.newPrefix.length + restLen);
    out.set(rw.newPrefix, 0);
    if (restLen > 0) {
      const rest = await env.MUSIC_BUCKET.get(key, { range: { offset: rw.oldPrefixLen } });
      if (!rest) return { written: false, reason: "object not found" };
      out.set(new Uint8Array(await rest.arrayBuffer()), rw.newPrefix.length);
    }
    await env.MUSIC_BUCKET.put(key, out, {
      httpMetadata: meta?.httpMetadata || { contentType: contentType || "application/octet-stream" },
    });
    return { written: true, newSize: out.length };
  }

  if (uri.startsWith("webdav://")) {
    const rest = uri.substring(9);
    const slash = rest.indexOf("/");
    const src = sources.get(rest.substring(0, slash));
    if (!src) return { written: false, reason: "source not found or disabled" };
    const root = (src.root_path || "").replace(/^\/+|\/+$/g, "");
    const url = src.base_url.replace(/\/+$/, "") + (root ? `/${root}` : "") + "/" + encodePath(rest.substring(slash + 1));
    const auth = `Basic ${btoa(`${src.username || ""}:${src.password || ""}`)}`;

    // WebDAV has no cheap prefix swap — fetch the whole file, rewrite, PUT back
    const resp = await fetch(url, { headers: { Authorization: auth } });
    if (!resp.ok) return { written: false, reason: `GET failed: HTTP ${resp.status}` };
    const len = parseInt(resp.headers.get("Content-Length") || "0", 10);
    if (len > MAX_REWRITE_BYTES) {
      await resp.body?.cancel();
      return { written: false, reason: "file too large to rewrite" };
    }
    const whole = new Uint8Array(await resp.arrayBuffer());
    if (whole.length > MAX_REWRITE_BYTES) return { written: false, reason: "file too large to rewrite" };

    if (suffix === "wav" || suffix === "m4a" || suffix === "mp4") {
      const planner = suffix === "wav" ? planWavRewrite : planMp4Rewrite;
      const plan = await planner(whole.length, async (offset, length) => whole.slice(offset, offset + length), tags, cover);
      if (!plan) return { written: false, reason: "unsupported tag layout" };
      const out = new Uint8Array(plan.size);
      let offset = 0;
      for (const part of plan.parts) {
        const bytes = part instanceof Uint8Array ? part : whole.subarray(part.offset, part.offset + part.length);
        out.set(bytes, offset); offset += bytes.length;
      }
      const put = await fetch(url, { method: "PUT", headers: { Authorization: auth, "Content-Type": contentType || (suffix === "wav" ? "audio/wav" : "audio/mp4") }, body: out });
      if (!put.ok) return { written: false, reason: `PUT failed: HTTP ${put.status}` };
      return { written: true, newSize: out.length };
    }
    const need = requiredPrefixLen(whole, suffix);
    if (need === null || need > whole.length) return { written: false, reason: "unsupported tag layout" };
    const rw = rebuildTagPrefix(whole, suffix, tags, cover);
    if (!rw) return { written: false, reason: "unsupported tag layout" };

    const out = new Uint8Array(rw.newPrefix.length + (whole.length - rw.oldPrefixLen));
    out.set(rw.newPrefix, 0);
    out.set(whole.subarray(rw.oldPrefixLen), rw.newPrefix.length);

    const put = await fetch(url, {
      method: "PUT",
      headers: { Authorization: auth, "Content-Type": contentType || "application/octet-stream" },
      body: out,
    });
    if (!put.ok) return { written: false, reason: `PUT failed: HTTP ${put.status}` };
    return { written: true, newSize: out.length };
  }

  return { written: false, reason: "read-only source" };
}

function rewriteStream(parts: import("../../utils/tagwrite").WavPart[], get: (offset: number, length: number) => Promise<ReadableStream<Uint8Array>>, signal: AbortSignal): ReadableStream<Uint8Array> {
  let index = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      signal.addEventListener("abort", () => {
        void reader?.cancel().catch(() => {});
        controller.error(signal.reason);
      }, { once: true });
    },
    async pull(controller) {
      try {
        while (index < parts.length) {
          const part = parts[index];
          if (part instanceof Uint8Array) { index++; controller.enqueue(part); return; }
          if (!reader) {
            const body = await get(part.offset, part.length);
            if (signal.aborted) { await body.cancel(); return; }
            reader = body.getReader();
          }
          const next = await reader.read();
          if (!next.done) { controller.enqueue(next.value); return; }
          reader = undefined; index++;
        }
        controller.close();
      } catch (error) { controller.error(error); }
    },
    async cancel() { await reader?.cancel(); },
  });
}

interface SidecarResult { written: boolean; path?: string; reason?: string }

/** Derive the sidecar path for a given song instance: same directory, same
 *  base name, with `newExt` substituted. Returns null for unsupported schemes. */
function deriveSidecarPath(storageUri: string, newExt: string): string | null {
  const lastSlash = storageUri.lastIndexOf("/");
  if (lastSlash < 0) return null;
  const file = storageUri.substring(lastSlash + 1);
  const dot = file.lastIndexOf(".");
  const base = dot > 0 ? file.substring(0, dot) : file;
  return storageUri.substring(0, lastSlash + 1) + base + "." + newExt;
}

/** Write D1 lyrics to `<songDir>/<songBase>.lrc` next to the instance. */
async function exportLrcSidecar(
  env: Env,
  sources: Map<string, SourceRow>,
  storageUri: string,
  lyrics: string,
): Promise<SidecarResult> {
  const data = new TextEncoder().encode(lyrics);
  if (storageUri.startsWith("r2://")) {
    const target = await resolveR2SidecarTarget(env, storageUri, "lrc");
    if (!target) return { written: false, reason: "audio entry not found" };
    await env.MUSIC_BUCKET.put(target.key, data, {
      httpMetadata: { contentType: "text/plain; charset=utf-8" },
    });
    await registerR2Object(env.DB, {
      objectId: target.objectId,
      physicalKey: target.key,
      logicalPath: target.path,
      suffix: "lrc",
      contentType: "text/plain; charset=utf-8",
      size: data.length,
      companionOf: target.audioEntryId,
    });
    return { written: true, path: `r2://${target.key}` };
  }
  const lrcUri = deriveSidecarPath(storageUri, "lrc");
  if (!lrcUri) return { written: false, reason: "invalid source path" };
  if (lrcUri.startsWith("webdav://")) {
    const rest = lrcUri.substring(9);
    const slash = rest.indexOf("/");
    const src = sources.get(rest.substring(0, slash));
    if (!src) return { written: false, path: lrcUri, reason: "source not found or disabled" };
    const root = (src.root_path || "").replace(/^\/+|\/+$/g, "");
    const url = src.base_url.replace(/\/+$/, "") + (root ? `/${root}` : "") + "/" + encodePath(rest.substring(slash + 1));
    const auth = `Basic ${btoa(`${src.username || ""}:${src.password || ""}`)}`;
    const response = await fetch(url, {
      method: "PUT",
      headers: { Authorization: auth, "Content-Type": "text/plain; charset=utf-8" },
      body: data,
    });
    if (!response.ok) return { written: false, path: lrcUri, reason: `PUT failed: HTTP ${response.status}` };
    return { written: true, path: lrcUri };
  }
  return { written: false, path: lrcUri, reason: "read-only source" };
}

/** Write R2 cover bytes to `<songDir>/cover.jpg` next to the instance. */
async function exportCoverSidecar(
  env: Env,
  sources: Map<string, SourceRow>,
  storageUri: string,
  coverBytes: Uint8Array,
): Promise<SidecarResult> {
  if (storageUri.startsWith("r2://")) {
    const target = await resolveR2SidecarTarget(env, storageUri, "jpg", "cover.jpg");
    if (!target) return { written: false, reason: "audio entry not found" };
    await env.MUSIC_BUCKET.put(target.key, coverBytes, {
      httpMetadata: { contentType: "image/jpeg" },
    });
    await registerR2Object(env.DB, {
      objectId: target.objectId,
      physicalKey: target.key,
      logicalPath: target.path,
      suffix: "jpg",
      contentType: "image/jpeg",
      size: coverBytes.length,
      companionOf: target.audioEntryId,
    });
    return { written: true, path: `r2://${target.key}` };
  }
  const lastSlash = storageUri.lastIndexOf("/");
  if (lastSlash < 0) return { written: false, reason: "invalid source path" };
  const coverUri = storageUri.substring(0, lastSlash + 1) + "cover.jpg";
  if (coverUri.startsWith("webdav://")) {
    const rest = coverUri.substring(9);
    const slash = rest.indexOf("/");
    const src = sources.get(rest.substring(0, slash));
    if (!src) return { written: false, path: coverUri, reason: "source not found or disabled" };
    const root = (src.root_path || "").replace(/^\/+|\/+$/g, "");
    const url = src.base_url.replace(/\/+$/, "") + (root ? `/${root}` : "") + "/" + encodePath(rest.substring(slash + 1));
    const auth = `Basic ${btoa(`${src.username || ""}:${src.password || ""}`)}`;
    const response = await fetch(url, {
      method: "PUT",
      headers: { Authorization: auth, "Content-Type": "image/jpeg" },
      body: coverBytes,
    });
    if (!response.ok) return { written: false, path: coverUri, reason: `PUT failed: HTTP ${response.status}` };
    return { written: true, path: coverUri };
  }
  return { written: false, path: coverUri, reason: "read-only source" };
}

async function resolveR2SidecarTarget(
  env: Env,
  storageUri: string,
  suffix: string,
  fixedName?: string,
): Promise<{ audioEntryId: string; objectId: string; key: string; path: string } | null> {
  const audio = await findR2EntryByUri(env.DB, storageUri);
  if (!audio || audio.kind !== "file") return null;
  const { parentPath, displayName } = splitEntryPath(audio.path);
  const dot = displayName.lastIndexOf(".");
  const stem = dot > 0 ? displayName.slice(0, dot) : displayName;
  const path = `${parentPath ? `${parentPath}/` : ""}${fixedName || `${stem}.${suffix}`}`;
  const existing = await findR2EntryByPath(env.DB, path);
  if (existing?.physical_key && existing.object_id) {
    return { audioEntryId: audio.id, objectId: existing.object_id, key: existing.physical_key, path };
  }
  const objectId = createStableObjectId(`${path}:${crypto.randomUUID()}`);
  return { audioEntryId: audio.id, objectId, key: createStableObjectKey(objectId, suffix), path };
}
