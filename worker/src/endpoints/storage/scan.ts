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
import { permissionMiddleware, subsonicError } from "../../auth";
import { subsonicOK } from "../../utils/xml";
import { md5 } from "../../utils/md5";
import { createQueries } from "../../db/queries";
import { getFeatureString } from "../../utils/features";
import { dispatchWorkBatch } from "../edgesonic/work";
import { importLrcOnScan } from "../../utils/lrcSidecar";
import { syncScannedVideos } from "../../media/videos";
import { getObjectScanSources, materializeR2ScanSource, requestObjectScanWork, runObjectScan } from "../../utils/objectScan";
import { enqueueObjectScan, readyObjectScanJobs, type ObjectScanOptions,
  type R2ScanSource, type S3ScanSource } from "../../utils/objectScanState";
import { AUDIO_EXT, extOf, guessFromPath } from "../../utils/scanMetadata";

export const scanRoutes = new Hono();

// Workers cap subrequests per invocation; leave headroom for D1/KV traffic.
const MAX_DAV_REQUESTS = 40;
// Update scan_jobs.scanned_items every N inserts so getScanStatus stays fresh.
const SCAN_PROGRESS_CHUNK = 80;

export interface DavEntry {
  path: string;        // path relative to the source root, URL-decoded
  isDir: boolean;
  size: number;
  contentType: string | null;
  // because not every WebDAV server is honest about them (iCloud, Nextcloud,
  // generic Apache mod_dav all behave differently).
  etag: string | null;
  lastModified: number | null;     // unix seconds
}

interface SourceRow {
  id: string;
  base_url: string;
  username: string | null;
  password: string | null;
  root_path: string | null;
  // 'library' (default) | 'sync_only' (scan but skip DB inserts)
  mode?: string | null;
}

interface ExistingRow {
  id: string;
  etag: string | null;
  lastModified: number | null;
  size: number | null;
  tagScanned: number;
  missing: number;
}

// Flip song_instances.missing back on for rows whose storage_uri no longer
// appears in a *complete* listing (renamed/moved/deleted upstream). Every
// missing=0 gate in the codebase (library listing, listForMirror, stats,
// covers, hotcache) already trusts this flag — scan just never set it, so a
// renamed file's old row sat around forever as a dead, permanently-404ing
// entry that work_queue kept retrying and listForMirror kept re-offering to
// CrossCopy. Guarded on audio.length>0 so a transiently-empty listing (auth
// hiccup, flaky mount) can't mass-hide an entire previously-populated source.
async function markMissing(db: D1Database, ids: string[], now: number): Promise<void> {
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    await db.prepare(
      `UPDATE song_instances SET missing = 1, updated_at = ? WHERE id IN (${chunk.map(() => "?").join(",")})`,
    ).bind(now, ...chunk).run();
  }
}

export const startScanHandler = async (c: import("hono").Context): Promise<Response> => {
  const env = c.env as Env;
  const db = env.DB;
  const onlyId = c.req.query("id");
  const queries = createQueries(db);
  const [dav, objects] = await Promise.all([
    db.prepare(
      `SELECT id, base_url, username, password, root_path, mode FROM storage_sources
       WHERE type = 'webdav' AND enabled = 1 ${onlyId ? "AND id = ?" : ""}`,
    ).bind(...(onlyId ? [onlyId] : [])).all<SourceRow>(),
    getObjectScanSources(db, onlyId),
  ]);
  const forceQuery = (c.req.query("force") || "").toLowerCase();
  const force = forceQuery === "1" || forceQuery === "true";
  const etagCheck = !force && (await getFeatureString(env, "scan_etag_check", "1")) !== "0";
  const dispatchToWorkerPool = (await getFeatureString(env, "worker_pool_enabled", "1")) !== "0";
  const options = { etagCheck, dispatchToWorkerPool };

  const jobs: Array<{ id: string; source_id: string }> = [];
  const objectJobs: string[] = [];
  for (const src of objects) {
    const jobId = await enqueueObjectScan(db, src, options);
    if (jobId) {
      jobs.push({ id: jobId, source_id: src.id });
      objectJobs.push(jobId);
    }
  }
  for (const src of dav.results) {
    const id = "sj-" + crypto.randomUUID().replace(/-/g, "").substring(0, 16);
    await queries.insertScanJob({ id, sourceId: src.id });
    jobs.push({ id, source_id: src.id });
    c.executionCtx.waitUntil(asyncScanSource(db, src, id, { ...options, env }));
  }
  if (jobs.length === 0) {
    return c.text(subsonicError(70, "No enabled WebDAV, S3 or R2 source to scan"), 404, {
      "Content-Type": "application/xml; charset=UTF-8",
    });
  }
  if (objectJobs.length) {
    c.executionCtx.waitUntil(requestObjectScanWork(env, objectJobs).catch((error) => {
      console.error("could not start object scans:", error);
    }));
  }

  return c.text(subsonicOK({
    scanResult: {
      _attributes: { scanning: "true", count: 0 },
      source: jobs.map((job) => ({
        _attributes: { id: job.source_id, jobId: job.id, status: "running" },
      })),
    },
  }), 200, { "Content-Type": "application/xml; charset=UTF-8" });
};

// Report aggregate scan status across the most recent job per source.
// GET /rest/getScanStatus -> <scanStatus scanning="true|false" count="N"/>
export const getScanStatusHandler = async (c: import("hono").Context): Promise<Response> => {
  const env = c.env as Env;
  const queries = createQueries(env.DB);
  const latest = await queries.getLatestScanJobs();
  const runningJobs = latest.filter((job) => job.status === "running").map((job) => job.id);
  const ready = new Set(await readyObjectScanJobs(env.DB, runningJobs.length, runningJobs));
  const scanning = runningJobs.length > 0;
  const count = latest.reduce((acc, j) => acc + (j.scanned_items || 0), 0);

  return c.text(
    subsonicOK({
      scanStatus: {
        _attributes: { scanning: String(scanning), count },
        source: latest.map((j) => ({
          _attributes: {
            id: j.source_id,
            jobId: j.id,
            status: j.status,
            total: j.total_items,
            scanned: j.scanned_items,
            startedAt: j.started_at,
            endedAt: j.ended_at ?? undefined,
            error: j.error_message ?? undefined,
            resumable: ready.has(j.id) ? "true" : undefined,
          },
        })),
      },
    }),
    200,
    { "Content-Type": "application/xml; charset=UTF-8" }
  );
};

// Re-register the extracted handlers on the storage Hono router so the
// /storage/scan/* paths keep working (the web UI uses them).
scanRoutes.get("/scan/start", permissionMiddleware("manage_sources"), startScanHandler);
scanRoutes.get("/scan/status", getScanStatusHandler);
scanRoutes.post("/scan/resume", permissionMiddleware("manage_sources"), async (c) => {
  const body = await c.req.json<{ jobIds?: unknown }>().catch(() => null);
  const jobIds = body?.jobIds;
  if (!Array.isArray(jobIds) || jobIds.length < 1 || jobIds.length > 3
      || !jobIds.every((id) => typeof id === "string" && /^sj-[a-f0-9]{16}$/.test(id))) {
    return c.json({ error: "Expected up to three scan job IDs" }, 400);
  }
  c.executionCtx.waitUntil(requestObjectScanWork(c.env as Env, jobIds).catch((error) => {
    console.error("could not resume object scans:", error);
  }));
  return c.json({ ok: true }, 202);
});

// knows how many tag re-reads remain after an incremental scan flips
// tag_scanned back to 0. JSON response (the whole /storage/* bucket is JSON-
// shaped, unlike /rest/* which is XML).
// GET /storage/scan/pending?source=<id>&limit=50
scanRoutes.get("/scan/pending", permissionMiddleware("edit_tags"), async (c) => {
  const env = c.env as Env;
  const db = env.DB;
  const source = c.req.query("source") || "";
  if (!source) {
    return c.json({ ok: false, error: "Missing source parameter" }, 400);
  }
  // Dropped the 500 ceiling — this route is already gated by
  // permissionMiddleware("edit_tags"), so the "malicious client" the old
  // comment worried about would need to be an authenticated tag-editor
  // already; default 50 matches the BROWSER READ batch size that
  // runBrowserRead drives in Files.vue.
  const rawLimit = parseInt(c.req.query("limit") || "50", 10);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, rawLimit) : 50;

  // Items not yet tag-scanned for this source. The partial index
  // idx_si_pending_scan keeps this O(matches).
  const rows = (await db.prepare(
    `SELECT id, master_id, source_id, storage_uri, suffix, size
     FROM song_instances
     WHERE source_id = ? AND tag_scanned = 0
     ORDER BY updated_at DESC
     LIMIT ?`,
  ).bind(source, limit).all<{
    id: string;
    master_id: string;
    source_id: string;
    storage_uri: string;
    suffix: string | null;
    size: number | null;
  }>()).results;

  // Also surface the total so Files.vue can render a real badge ("42 pending")
  // without having to fetch the full list when the user only wants the count.
  const totalRow = await db.prepare(
    "SELECT COUNT(*) AS n FROM song_instances WHERE source_id = ? AND tag_scanned = 0",
  ).bind(source).first<{ n: number }>();

  return c.json({
    ok: true,
    total: totalRow?.n ?? 0,
    items: rows.map((r) => ({
      instanceId: r.id,
      masterId: r.master_id,
      sourceId: r.source_id,
      storageUri: r.storage_uri,
      suffix: r.suffix || "",
      size: r.size ?? 0,
    })),
  });
});

// GET /storage/scan/listForMirror?source=<id>&offset=0&limit=100
// Returns song_instances for a given source that are NOT yet mirrored to R2
// (i.e. no sibling r2:// instance for the same master). The client iterates
// page by page and calls /storage/files/crossCopy per item, so the Worker
// never holds a long-running connection that could time out on large
// libraries. Permission: manage_sources (same as scan/start).
scanRoutes.get("/scan/listForMirror", permissionMiddleware("manage_sources"), async (c) => {
  const env = c.env as Env;
  const db = env.DB;
  const source = c.req.query("source") || "";
  if (!source) return c.json({ ok: false, error: "Missing source parameter" }, 400);
  // Dropped the 500 ceiling — already gated by manage_sources.
  const rawLimit = parseInt(c.req.query("limit") || "100", 10);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, rawLimit) : 100;
  const rawOffset = parseInt(c.req.query("offset") || "0", 10);
  const offset = Number.isFinite(rawOffset) ? Math.max(0, rawOffset) : 0;

  // Instances on the given source whose master has NO r2:// sibling.
  // We check via NOT EXISTS so the query stays indexed on source_id.
  const rows = (await db.prepare(
    `SELECT si.id, si.master_id, si.storage_uri, si.suffix, si.size, sm.title
     FROM song_instances si
     JOIN song_masters sm ON sm.id = si.master_id
     WHERE si.source_id = ? AND si.missing = 0
       AND NOT EXISTS (
         SELECT 1 FROM song_instances r2
         WHERE r2.master_id = si.master_id
           AND r2.storage_uri LIKE 'r2://%'
           AND r2.missing = 0
       )
     ORDER BY si.created_at ASC
     LIMIT ? OFFSET ?`,
  ).bind(source, limit, offset).all<{
    id: string; master_id: string; storage_uri: string; suffix: string | null;
    size: number | null; title: string | null;
  }>()).results;

  const totalRow = await db.prepare(
    `SELECT COUNT(*) AS n
     FROM song_instances si
     WHERE si.source_id = ? AND si.missing = 0
       AND NOT EXISTS (
         SELECT 1 FROM song_instances r2
         WHERE r2.master_id = si.master_id
           AND r2.storage_uri LIKE 'r2://%'
           AND r2.missing = 0
       )`,
  ).bind(source).first<{ n: number }>();

  return c.json({
    ok: true,
    total: totalRow?.n ?? 0,
    offset,
    limit,
    items: rows.map((r) => ({
      instanceId: r.id,
      masterId: r.master_id,
      storageUri: r.storage_uri,
      suffix: r.suffix || "",
      size: r.size ?? 0,
      title: r.title || "",
    })),
  });
});

// Run the actual WebDAV scan for a single source. Updates scan_jobs progress
// every SCAN_PROGRESS_CHUNK files; sets status=completed | failed on exit.
//
// (source_etag, source_last_modified, size). When all three agree we skip the
// row entirely; when any differ we UPDATE the meta + reset tag_scanned=0 so
// the BROWSER READ queue (or Worker tag parser) re-reads the new bytes.
// When `etagCheck` is false (feature_strings.scan_etag_check='0') the skip
// path is disabled — every existing file gets the UPDATE + tag_scanned reset.
// `env` is no longer optional: the scan's own dispatch has to wake the
// coordinator, and both callers were already passing it.
export async function asyncScanSource(
  db: D1Database,
  src: SourceRow,
  jobId: string,
  opts: { etagCheck?: boolean; dispatchToWorkerPool?: boolean; env: Env },
): Promise<void> {
  const env = opts.env;
  const queries = createQueries(db);
  const now = Math.floor(Date.now() / 1000);
  const etagCheck = opts.etagCheck !== false;            // default true
  // enqueue a `metadata` task. Off by default so existing callers
  // (scheduledScan etc) don't accidentally double-dispatch.
  const dispatchToWorkerPool = opts.dispatchToWorkerPool === true;
  // Collect instance ids that need a metadata parse (new INSERTs + changed
  // UPDATEs). We dispatch in one batch after the scan loop so the work_queue
  // INSERTs don't compete with the scan's UPDATE/INSERT batches.
  const dispatchTargets: Array<{ instanceId: string; uri: string; suffix: string; size: number }> = [];
  // sibling .lrc sidecars after the row flush. We deliberately scope sidecar
  // import to new rows only: a re-scan of an unchanged file implies the
  // lyrics are already in D1 (or were absent the first time and still are).
  const newInserts: Array<{ uri: string; masterId: string; path: string }> = [];
  try {
    const { entries, complete } = await listWebdav(src);
    await syncScannedVideos(db, src.id, "webdav", entries.filter((entry) => !entry.isDir), complete,
      entries.some((entry) => !entry.isDir), src.mode);
    const audio = entries.filter((e) => !e.isDir && AUDIO_EXT.has(extOf(e.path)));

    // existing instance keyed by storage_uri. One query instead of N per-file
    // lookups so D1 reads stay bounded by the source's row count.
    const existingMap = new Map<string, ExistingRow>();
    {
      const rows = (await db.prepare(
        `SELECT id, storage_uri, source_etag, source_last_modified, size, tag_scanned, missing
         FROM song_instances WHERE source_id = ?`,
      ).bind(src.id).all<{
        id: string;
        storage_uri: string;
        source_etag: string | null;
        source_last_modified: number | null;
        size: number | null;
        tag_scanned: number | null;
        missing: number | null;
      }>()).results;
      for (const r of rows) {
        existingMap.set(r.storage_uri, {
          id: r.id,
          etag: r.source_etag,
          lastModified: r.source_last_modified,
          size: r.size,
          tagScanned: r.tag_scanned ?? 0,
          missing: r.missing ?? 0,
        });
      }
    }

    await queries.updateScanJob(jobId, { totalItems: audio.length });

    const stmts: D1PreparedStatement[] = [];
    const touchedAlbums = new Set<string>();
    const seenUris = new Set<string>();
    let added = 0;
    let updated = 0;
    let skipped = 0;
    let scanned = 0;

    const flush = async () => {
      // Drain pending statements in 80-row chunks (D1 batch limit headroom).
      for (let i = 0; i < stmts.length; i += 80) {
        await db.batch(stmts.slice(i, i + 80));
      }
      stmts.length = 0;
      await queries.updateScanJob(jobId, { scannedItems: scanned });
    };

    for (const file of audio) {
      scanned++;
      const uri = `webdav://${src.id}/${file.path}`;
      seenUris.add(uri);
      const prior = existingMap.get(uri);

      // -------- Path 1: unchanged file → skip entirely --------
      // Triple-equal etag + lastModified + size. nulls are treated as
      // "unknown" — if the server stopped emitting an attribute the row
      // shouldn't be skipped (we'd lose the chance to recover meta). A row
      // previously marked missing always falls through to path 2 so the
      // UPDATE there can clear the flag — a resurrected file must not stay
      // hidden just because its etag/size happen to match.
      if (prior && etagCheck && prior.missing === 0) {
        const etagSame = file.etag !== null && prior.etag !== null && file.etag === prior.etag;
        const lmSame = file.lastModified !== null && prior.lastModified !== null && file.lastModified === prior.lastModified;
        const sizeSame = prior.size === file.size;
        if (etagSame && lmSame && sizeSame) {
          skipped++;
          // File unchanged but if tag_scanned=0 (never read, or backfilled
          // before the worker pool) still enqueue metadata work so browsers
          // can drain the backlog. Without this, "orphan" rows that pre-date
          // the worker_queue would never be picked up by any scan iteration.
          if (dispatchToWorkerPool && prior.tagScanned === 0) {
            dispatchTargets.push({ instanceId: prior.id, uri, suffix: extOf(file.path), size: file.size });
          }
          if (scanned % SCAN_PROGRESS_CHUNK === 0) await flush();
          continue;
        }
      }

      // -------- Path 2: file changed → UPDATE existing row --------
      // Reset tag_scanned=0 so BROWSER READ / Worker tag parser re-reads it.
      // We deliberately don't touch master_id / song_masters; the tag rewrite
      // pass will move the master link if title/artist changed.
      if (prior) {
        stmts.push(
          db.prepare(
            `UPDATE song_instances
             SET source_etag = ?, source_last_modified = ?, size = ?,
                 content_type = ?, suffix = ?, tag_scanned = 0, missing = 0, updated_at = ?
             WHERE id = ?`,
          ).bind(
            file.etag,
            file.lastModified,
            file.size,
            file.contentType,
            extOf(file.path),
            now,
            prior.id,
          ),
        );
        updated++;
        if (dispatchToWorkerPool) {
          dispatchTargets.push({ instanceId: prior.id, uri, suffix: extOf(file.path), size: file.size });
        }
        if (scanned % SCAN_PROGRESS_CHUNK === 0) await flush();
        continue;
      }

      // -------- Path 3: brand new file → INSERT --------
      // sync_only sources: scan tracks the file but does NOT write
      // artists/albums/song_masters/song_instances rows. `last_sync` and
      // scan_jobs progress counters are still updated so the scan appears
      // normal in the UI. Dispatch to the worker pool is also skipped (no
      // instance row means no metadata task target).
      if (src.mode === "sync_only") {
        added++;
        if (scanned % SCAN_PROGRESS_CHUNK === 0) await flush();
        continue;
      }

      const meta = guessFromPath(file.path);
      const artistId = "ar-" + md5(meta.artist).substring(0, 10);
      const albumId = "al-" + md5(meta.artist + " " + meta.album).substring(0, 10);
      const masterId = "sm-" + md5(uri).substring(0, 10);
      const instanceId = "si-" + md5(uri).substring(0, 10);
      touchedAlbums.add(albumId);

      stmts.push(
        db.prepare("INSERT OR IGNORE INTO artists (id, name, sort_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
          .bind(artistId, meta.artist, meta.artist.toLowerCase(), now, now),
        db.prepare("INSERT OR IGNORE INTO albums (id, name, sort_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
          .bind(albumId, meta.album, meta.album.toLowerCase(), now, now),
        db.prepare(
          `INSERT OR IGNORE INTO song_masters (id, album_id, artist_id, title, sort_title, track, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(masterId, albumId, artistId, meta.title, meta.title.toLowerCase(), meta.track, now, now),
        db.prepare(
          `INSERT OR IGNORE INTO song_instances
             (id, master_id, source_id, storage_uri, suffix, content_type, size,
              source_etag, source_last_modified, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          instanceId,
          masterId,
          src.id,
          uri,
          extOf(file.path),
          file.contentType,
          file.size,
          file.etag,
          file.lastModified,
          now,
          now,
        ),
      );
      added++;
      newInserts.push({ uri, masterId, path: file.path });
      if (dispatchToWorkerPool) {
        dispatchTargets.push({ instanceId, uri, suffix: extOf(file.path), size: file.size });
      }

      if (scanned % SCAN_PROGRESS_CHUNK === 0) await flush();
    }
    // Mark these so eslint/tsc don't complain about unused locals — they're
    // surfaced via the scan_jobs error_message in the (rare) failure path.
    void updated; void skipped;

    // Final flush + recompute album song_count/size.
    await flush();

    // Rows that existed before this scan but weren't seen in it are gone
    // from the source (deleted, or renamed — renames are indistinguishable
    // from delete+create by URI). Only trustworthy on a *complete* listing
    // with at least one hit; see markMissing's doc comment.
    if (complete && (audio.length > 0 || existingMap.size === 0)) {
      const goneIds = [...existingMap.entries()]
        .filter(([uri, row]) => !seenUris.has(uri) && row.missing === 0)
        .map(([, row]) => row.id);
      if (goneIds.length > 0) await markMissing(db, goneIds, now);
    }

    for (const albumId of touchedAlbums) {
      await db.prepare(
        `UPDATE albums SET
           song_count = (SELECT COUNT(*) FROM song_masters WHERE album_id = ?),
           size = (SELECT COALESCE(SUM(si.size), 0) FROM song_instances si
                   JOIN song_masters sm ON sm.id = si.master_id WHERE sm.album_id = ?),
           updated_at = ?
         WHERE id = ?`
      ).bind(albumId, albumId, now, albumId).run();
    }

    await db.prepare("UPDATE storage_sources SET last_sync = ? WHERE id = ?")
      .bind(now, src.id).run();

    // after the scan finishes writing rows so the work_queue inserts don't
    // contend with the source-of-truth UPSERTs. Failure is logged but does
    // not flip the scan_job to 'failed' — the queue is best-effort.
    if (dispatchToWorkerPool && dispatchTargets.length > 0) {
      try {
        await dispatchWorkBatch(db, dispatchTargets.map((t) => ({
          taskType: "metadata",
          payload: {
            instanceId: t.instanceId,
            sourceUri: t.uri,
            suffix: t.suffix,
            size: t.size,
          },
          requiredCaps: ["music-metadata"],
          priority: 5,
          // (or hitting the existing-instance-with-tag_scanned=0 path on a
          // skipped row) now resolves to the same work_queue row instead of
          // piling up duplicates. Cleared once the task reaches a terminal
          // status — see done/fail handlers in work.ts.
          dedupKey: t.instanceId,
          // Force rescan (etagCheck disabled) must actually redispatch
          // instances whose work_queue row already finished, not silently
          // no-op on the dedupKey collision (plain INSERT OR IGNORE would).
          upsert: !etagCheck,
        })), env);
      } catch (e) {
        console.error(`[scan ${jobId}] dispatchWorkBatch failed:`, e);
      }
    }

    // Best-effort: a per-file fetch failure is logged and skipped; we never
    // flip the scan_job to 'failed' because of a missing/oversized .lrc.
    // We only run when env is available (callers that don't pass env — e.g.
    // legacy test scaffolds — simply skip this pass). The flush above
    // guarantees the song_masters row exists by the time we write lyrics.
    if (env && newInserts.length > 0) {
      const byFolder = new Map<string, string[]>();
      for (const entry of entries) {
        if (entry.isDir) continue;
        const index = entry.path.lastIndexOf("/") + 1;
        const directory = entry.path.slice(0, index);
        const names = byFolder.get(directory) || [];
        names.push(entry.path.slice(index));
        byFolder.set(directory, names);
      }
      for (const ins of newInserts) {
        try {
          const names = byFolder.get(ins.path.slice(0, ins.path.lastIndexOf("/") + 1));
          if (names?.some(name => /\.(lrc|ttml|elrc|krc)$/i.test(name))) {
            await importLrcOnScan(db, env, ins.uri, ins.masterId, names);
          }
        } catch (e) {
          console.error(`[scan ${jobId}] importLrcOnScan failed for ${ins.uri}:`, e);
        }
      }
    }

    await queries.updateScanJob(jobId, {
      status: complete ? "completed" : "failed",
      scannedItems: scanned,
      totalItems: audio.length,
      endedAt: Math.floor(Date.now() / 1000),
      errorMessage: complete ? null : `Subrequest budget exhausted (added ${added})`,
    });
  } catch (e) {
    await queries.updateScanJob(jobId, {
      status: "failed",
      endedAt: Math.floor(Date.now() / 1000),
      errorMessage: e instanceof Error ? e.message : String(e),
    });
  }
}

export async function asyncScanS3Source(
  env: Env,
  db: D1Database,
  src: Omit<S3ScanSource, "type">,
  jobId: string,
  options: ObjectScanOptions = {},
): Promise<void> {
  const active = await enqueueObjectScan(db, { ...src, type: "s3" }, options, jobId);
  if (active) await runObjectScan(env, db, active);
}

export async function asyncScanR2Source(
  env: Env,
  db: D1Database,
  src: Omit<R2ScanSource, "type">,
  jobId: string,
  options: ObjectScanOptions = {},
): Promise<void> {
  const source: R2ScanSource = { ...src, type: "r2" };
  await materializeR2ScanSource(db, source);
  const active = await enqueueObjectScan(db, source, options, jobId);
  if (active) await runObjectScan(env, db, active);
}

async function listWebdav(
  src: SourceRow,
): Promise<{ entries: DavEntry[]; complete: boolean }> {
  const root = (src.root_path || "").replace(/^\/+|\/+$/g, "");
  const baseUrl = src.base_url.replace(/\/+$/, "") + (root ? `/${root}` : "");
  const basePath = stripTrailingSlash(new URL(baseUrl).pathname);
  const password = src.password || "";
  const auth = `Basic ${btoa(`${src.username || ""}:${password}`)}`;
  let requests = 0;

  const propfind = async (url: string, depth: "1" | "infinity"): Promise<Response> => {
    requests++;
    return fetch(url, {
      method: "PROPFIND",
      headers: { Authorization: auth, Depth: depth, "Content-Type": "application/xml" },
      // decide whether to skip the row. Servers that don't support these props
      // still return the rest in the multistatus; parseMultistatus tolerates
      // missing tags by emitting null.
      body: `<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getcontenttype/><d:getetag/><d:getlastmodified/></d:prop></d:propfind>`,
    });
  };

  // Fast path: a single Depth:infinity request (many servers permit it)
  const deep = await propfind(baseUrl + "/", "infinity");
  if (deep.ok || deep.status === 207) {
    const text = await deep.text();
    return { entries: parseMultistatus(text, basePath), complete: true };
  }

  // Fallback: BFS with Depth:1, bounded by the subrequest budget
  const entries: DavEntry[] = [];
  const queue: string[] = [""];
  let complete = true;
  while (queue.length > 0) {
    if (requests >= MAX_DAV_REQUESTS) { complete = false; break; }
    const dir = queue.shift()!;
    const url = baseUrl + "/" + (dir ? encodePath(dir) + "/" : "");
    const resp = await propfind(url, "1");
    if (!resp.ok && resp.status !== 207) {
      if (dir === "") throw new Error(`PROPFIND failed: HTTP ${resp.status}`);
      continue;
    }
    const found = parseMultistatus(await resp.text(), basePath);
    for (const e of found) {
      if (e.path === dir || e.path === "") continue; // the collection itself
      entries.push(e);
      if (e.isDir) queue.push(e.path);
    }
  }
  return { entries, complete };
}

export function parseMultistatus(xml: string, basePath: string): DavEntry[] {
  const entries: DavEntry[] = [];
  const blocks = xml.split(/<(?:[A-Za-z][\w-]*:)?response[ >]/).slice(1);
  for (const block of blocks) {
    const hrefM = /<(?:[A-Za-z][\w-]*:)?href[^>]*>([^<]+)<\/(?:[A-Za-z][\w-]*:)?href>/.exec(block);
    if (!hrefM) continue;
    let href = hrefM[1].trim();
    try {
      // href may be absolute URL or absolute path
      if (/^https?:\/\//i.test(href)) href = new URL(href).pathname;
      href = decodeURIComponent(href);
    } catch { /* keep raw */ }
    // Decode XML entities that WebDAV servers emit inside <href> text nodes.
    // XML requires '&' to be escaped as '&amp;' (and similarly for other
    // special chars). decodeURIComponent only handles percent-encoding, so
    // filenames containing '&' end up stored as '&amp;' — causing HTTP 404
    // on subsequent stream fetches. Apply the five standard XML entities.
    href = href
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&apos;/g, "'")
      .replace(/&quot;/g, '"');
    href = stripTrailingSlash(href);
    let rel = href.startsWith(basePath) ? href.substring(basePath.length) : href;
    rel = rel.replace(/^\/+/, "");

    const isDir = /<(?:[A-Za-z][\w-]*:)?collection\b/.test(block);
    const sizeM = /<(?:[A-Za-z][\w-]*:)?getcontentlength[^>]*>(\d+)</.exec(block);
    const typeM = /<(?:[A-Za-z][\w-]*:)?getcontenttype[^>]*>([^<]+)</.exec(block);
    // so equality compares the raw tag instead of `"x"` vs `x`.
    const etagM = /<(?:[A-Za-z][\w-]*:)?getetag[^>]*>([^<]+)</.exec(block);
    const lmM = /<(?:[A-Za-z][\w-]*:)?getlastmodified[^>]*>([^<]+)</.exec(block);
    let etag: string | null = null;
    if (etagM) {
      etag = etagM[1].trim().replace(/^W\//i, "").replace(/^"|"$/g, "");
      if (!etag) etag = null;
    }
    // getlastmodified is RFC 1123/822 in practice; Date.parse handles both that
    // and ISO 8601. Anything unparseable becomes null (we'd rather skip the
    // signal than store a NaN/0).
    let lastModified: number | null = null;
    if (lmM) {
      const t = Date.parse(lmM[1].trim());
      if (Number.isFinite(t)) lastModified = Math.floor(t / 1000);
    }

    entries.push({
      path: rel,
      isDir,
      size: sizeM ? parseInt(sizeM[1], 10) : 0,
      contentType: typeM ? typeM[1].trim() : null,
      etag,
      lastModified,
    });
  }
  return entries;
}

export function stripTrailingSlash(s: string): string {
  return s.replace(/\/+$/, "");
}

export function encodePath(p: string): string {
  return p.split("/").map(encodeURIComponent).join("/");
}
