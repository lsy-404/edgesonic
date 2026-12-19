// SPDX-License-Identifier: AGPL-3.0-or-later

export type R2ScanSource = { type: "r2"; id: string; mode?: string | null; updated_at?: number | null };

export interface S3ScanSource {
  type: "s3";
  id: string;
  base_url: string;
  username: string | null;
  password: string | null;
  root_path: string | null;
  region: string | null;
  mode?: string | null;
  updated_at?: number | null;
}

export type ObjectScanSource = R2ScanSource | S3ScanSource;
type ObjectScanTarget = R2ScanSource | Omit<S3ScanSource, "username" | "password">;

export interface ObjectScanOptions {
  etagCheck?: boolean;
  dispatchToWorkerPool?: boolean;
}

export interface ObjectScanRun {
  source_id: string;
  job_id: string;
  source_type: ObjectScanSource["type"];
  source_config: string;
  etag_check: number;
  dispatch_metadata: number;
  phase: "listing" | "audio" | "videos" | "cleanup";
  cursor: string | null;
  initial_audio_rowid: number;
  listing_had_items: number;
  lease_token: string;
  failures: number;
  error_message: string | null;
  started_at: number;
  scanned_items: number;
}

const LEASE_SECONDS = 45;
const MAX_FAILURES = 3;
const SWEEP_ROWS = 256;
const CLEANUP_ROWS = 512;
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS storage_scan_runs (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_storage_scan_ready ON storage_scan_runs(available_at, job_id)`,
  `CREATE TABLE IF NOT EXISTS storage_scan_seen (
    job_id TEXT NOT NULL REFERENCES storage_scan_runs(job_id) ON DELETE CASCADE,
    storage_uri TEXT NOT NULL,
    PRIMARY KEY (job_id, storage_uri)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS idx_instances_scan_uri ON song_instances(source_id, storage_uri)`,
];

const schemaReady = new WeakMap<D1Database, Promise<void>>();

async function applySchema(db: D1Database): Promise<void> {
  if (await db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_instances_scan_uri'").first()) return;
  const [runs, ...dependentSchema] = SCHEMA;
  await db.prepare(runs).run();
  await db.batch(dependentSchema.map((sql) => db.prepare(sql)));
}

// The schema probe reads every sqlite_master row, so it runs once per isolate.
function ensureSchema(db: D1Database): Promise<void> {
  let ready = schemaReady.get(db);
  if (!ready) {
    ready = applySchema(db).catch((error) => { schemaReady.delete(db); throw error; });
    schemaReady.set(db, ready);
  }
  return ready;
}

function sourceConfig(source: ObjectScanTarget): Array<string | null> {
  const mode = source.mode ?? "library";
  return source.type === "r2" ? [mode] : [mode, source.base_url, source.root_path, source.region];
}

export async function enqueueObjectScan(
  db: D1Database,
  source: ObjectScanTarget,
  options: ObjectScanOptions,
  jobId = "sj-" + crypto.randomUUID().replace(/-/g, "").substring(0, 16),
): Promise<string | null> {
  await ensureSchema(db);
  await db.batch([
    db.prepare(
      `INSERT INTO scan_jobs (id, source_id, status, total_items, scanned_items, started_at)
       SELECT ?, ?, 'running', 0, 0, unixepoch()
        WHERE NOT EXISTS (SELECT 1 FROM storage_scan_runs WHERE source_id = ?)
          AND EXISTS (SELECT 1 FROM storage_sources WHERE id = ? AND type = ? AND enabled = 1)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(jobId, source.id, source.id, source.id, source.type),
    db.prepare(
      `INSERT INTO storage_scan_runs (source_id, job_id, source_type, source_config,
                                     etag_check, dispatch_metadata, initial_audio_rowid)
       SELECT ?, ?, ?, json_insert(?, '$[#]', COALESCE((SELECT updated_at FROM storage_sources WHERE id = ?), 0)),
              ?, ?, COALESCE((SELECT MAX(rowid) FROM song_instances WHERE source_id = ?), 0)
        WHERE EXISTS (SELECT 1 FROM scan_jobs WHERE id = ? AND source_id = ? AND status = 'running')
          AND EXISTS (SELECT 1 FROM storage_sources WHERE id = ? AND type = ? AND enabled = 1)
       ON CONFLICT(source_id) DO NOTHING`,
    ).bind(source.id, jobId, source.type, JSON.stringify(sourceConfig(source)), source.id,
      options.etagCheck === false ? 0 : 1, options.dispatchToWorkerPool === true ? 1 : 0,
      source.id, jobId, source.id, source.id, source.type),
  ]);
  const row = await db.prepare("SELECT job_id FROM storage_scan_runs WHERE source_id = ?")
    .bind(source.id).first<{ job_id: string }>();
  return row?.job_id ?? null;
}

export async function readyObjectScanJobs(db: D1Database, limit: number, jobIds?: string[]): Promise<string[]> {
  if (jobIds?.length === 0) return [];
  await ensureSchema(db);
  const scope = jobIds ? "AND job_id IN (SELECT value FROM json_each(?))" : "";
  const rows = await db.prepare(
    `SELECT job_id FROM storage_scan_runs
      WHERE available_at <= unixepoch() AND lease_until <= unixepoch() ${scope}
      ORDER BY available_at, job_id LIMIT ?`,
  ).bind(...(jobIds ? [JSON.stringify(jobIds)] : []), limit).all<{ job_id: string }>();
  return rows.results.map((row) => row.job_id);
}

export async function nextObjectScanAt(db: D1Database): Promise<number | null> {
  await ensureSchema(db);
  const row = await db.prepare(
    "SELECT MIN(MAX(available_at, lease_until)) AS next_at FROM storage_scan_runs",
  ).first<{ next_at: number | null }>();
  return row?.next_at == null ? null : row.next_at * 1000;
}

export async function leaseObjectScan(db: D1Database, jobId: string): Promise<ObjectScanRun | null> {
  await ensureSchema(db);
  return db.prepare(
    `UPDATE storage_scan_runs SET lease_token = ?, lease_until = unixepoch() + ?
      WHERE job_id = ? AND available_at <= unixepoch() AND lease_until <= unixepoch()
      RETURNING *,
        (SELECT started_at FROM scan_jobs WHERE id = storage_scan_runs.job_id) AS started_at,
        (SELECT scanned_items FROM scan_jobs WHERE id = storage_scan_runs.job_id) AS scanned_items`,
  ).bind(crypto.randomUUID(), LEASE_SECONDS, jobId).first<ObjectScanRun>();
}

export async function loadObjectScanSource(db: D1Database, run: ObjectScanRun): Promise<ObjectScanSource | null> {
  const source = run.source_type === "r2"
    ? await db.prepare(
      "SELECT type, id, mode, updated_at FROM storage_sources WHERE id = ? AND type = 'r2' AND enabled = 1",
    ).bind(run.source_id).first<R2ScanSource>()
    : await db.prepare(
      `SELECT type, id, mode, base_url, username, password, root_path, region, updated_at
       FROM storage_sources WHERE id = ? AND type = 's3' AND enabled = 1`,
    ).bind(run.source_id).first<S3ScanSource>();
  return source && JSON.stringify([...sourceConfig(source), source.updated_at ?? 0]) === run.source_config
    ? source : null;
}

function leaseGuard(db: D1Database, run: ObjectScanRun, source: ObjectScanSource | null): D1PreparedStatement {
  const sourceScope = source
    ? `AND EXISTS (SELECT 1 FROM storage_sources
         WHERE id = r.source_id AND enabled = 1 AND type = ? AND COALESCE(mode, 'library') = ?
           AND COALESCE(updated_at, 0) = ?
           ${source.type === "s3" ? "AND base_url IS ? AND root_path IS ? AND region IS ?" : ""})`
    : "";
  const sourceBinds = source ? [source.type, source.mode ?? "library", source.updated_at ?? 0,
    ...(source.type === "s3" ? [source.base_url, source.root_path, source.region] : [])] : [];
  // A missing job ID rolls back the batch if this invocation no longer owns the lease.
  return db.prepare(
    `INSERT INTO storage_scan_runs (source_id, job_id, source_type, source_config, lease_until)
     VALUES (?, (SELECT r.job_id FROM storage_scan_runs r
                  WHERE r.source_id = ? AND r.job_id = ? AND r.lease_token = ?
                    AND r.lease_until > unixepoch() ${sourceScope}), ?, ?, unixepoch() + ?)
     ON CONFLICT(source_id) DO UPDATE SET lease_until = excluded.lease_until`,
  ).bind(run.source_id, run.source_id, run.job_id, run.lease_token, ...sourceBinds,
    run.source_type, run.source_config, LEASE_SECONDS);
}

export async function checkpointObjectPage(
  db: D1Database,
  run: ObjectScanRun,
  source: ObjectScanSource,
  statements: D1PreparedStatement[],
  seenUris: string[],
  audioCount: number,
  listingHadItems: boolean,
  nextCursor: string | null,
): Promise<void> {
  const phase = nextCursor !== null ? "listing" : run.scanned_items + audioCount > 0 ? "audio"
    : run.listing_had_items || listingHadItems ? "videos" : "cleanup";
  const hadItems = Number(Boolean(run.listing_had_items || listingHadItems));
  const scannedItems = run.scanned_items + audioCount;
  if (listingHadItems && !run.listing_had_items) {
    statements.unshift(db.prepare(
      `UPDATE storage_scan_runs
          SET initial_video_rowid = COALESCE((SELECT MAX(rowid) FROM videos), 0)
        WHERE job_id = ?`,
    ).bind(run.job_id));
  }
  if (seenUris.length) {
    statements.push(db.prepare(
      `INSERT OR IGNORE INTO storage_scan_seen (job_id, storage_uri)
       SELECT ?, value FROM json_each(?)`,
    ).bind(run.job_id, JSON.stringify(seenUris)));
  }
  await db.batch([
    leaseGuard(db, run, source),
    ...statements,
    db.prepare(
      "UPDATE storage_scan_runs SET phase = ?, cursor = ?, listing_had_items = ?, failures = 0 WHERE job_id = ?",
    ).bind(phase, nextCursor, hadItems, run.job_id),
    db.prepare(
      "UPDATE scan_jobs SET scanned_items = ?, total_items = ?, error_message = NULL WHERE id = ?",
    ).bind(scannedItems, nextCursor === null ? scannedItems : 0, run.job_id),
  ]);
  run.phase = phase;
  run.cursor = nextCursor;
  run.listing_had_items = hadItems;
  run.scanned_items = scannedItems;
  run.failures = 0;
}

export async function reconcileObjectScan(
  db: D1Database,
  run: ObjectScanRun,
  source: ObjectScanSource,
): Promise<void> {
  const statements = [leaseGuard(db, run, source)];
  let cursor: string | null = null;
  let phase = run.phase;
  const timestamp = Math.floor(Date.now() / 1000);
  if (run.phase === "audio") {
    const after = Number(run.cursor ?? 0);
    const page = await db.prepare(
      `SELECT rowid FROM song_instances
        WHERE source_id = ? AND rowid > ? AND rowid <= ?
        ORDER BY rowid LIMIT ?`,
    ).bind(run.source_id, after, run.initial_audio_rowid, SWEEP_ROWS).all<{ rowid: number }>();
    const last = page.results.at(-1)?.rowid;
    if (last !== undefined) {
      const scope = run.source_type === "r2" ? "AND storage_uri LIKE 'r2://objects/%'" : "";
      statements.push(db.prepare(
        `UPDATE song_instances SET missing = 1, updated_at = ?
          WHERE source_id = ? AND rowid > ? AND rowid <= ? AND COALESCE(missing, 0) = 0 ${scope}
            AND COALESCE(created_at, 0) <= ? AND COALESCE(updated_at, 0) <= ?
            AND NOT EXISTS (SELECT 1 FROM storage_scan_seen
                             WHERE job_id = ? AND storage_uri = song_instances.storage_uri)`,
      ).bind(timestamp, run.source_id, after, last, run.started_at, run.started_at, run.job_id));
    }
    if (page.results.length === SWEEP_ROWS) {
      cursor = String(last);
    } else {
      phase = run.listing_had_items ? "videos" : "cleanup";
    }
  } else {
    const after = run.cursor ?? "";
    const scope = run.source_type === "r2" ? "AND storage_uri LIKE 'r2://objects/%'" : "";
    const page = await db.prepare(
      `SELECT storage_uri FROM videos
        WHERE source_id = ? AND storage_uri > ?
        ORDER BY storage_uri LIMIT ?`,
    ).bind(run.source_id, after, SWEEP_ROWS).all<{ storage_uri: string }>();
    const last = page.results.at(-1)?.storage_uri;
    if (last !== undefined) {
      statements.push(db.prepare(
        `UPDATE videos SET missing = 1, updated_at = ?
          WHERE source_id = ? AND storage_uri > ? AND storage_uri <= ?
            AND provider = 'file' AND missing = 0 ${scope}
            AND rowid <= (SELECT initial_video_rowid FROM storage_scan_runs WHERE job_id = ?)
            AND created_at <= ? AND updated_at <= ?
            AND NOT EXISTS (SELECT 1 FROM storage_scan_seen
                             WHERE job_id = ? AND storage_uri = videos.storage_uri)`,
      ).bind(timestamp, run.source_id, after, last, run.job_id, run.started_at, run.started_at, run.job_id));
    }
    if (page.results.length === SWEEP_ROWS) {
      cursor = last!;
    } else {
      phase = "cleanup";
    }
  }
  statements.push(db.prepare(
    "UPDATE storage_scan_runs SET phase = ?, cursor = ?, failures = 0 WHERE job_id = ?",
  ).bind(phase, cursor, run.job_id));
  await db.batch(statements);
  run.phase = phase;
  run.cursor = cursor;
  run.failures = 0;
}

export async function cleanObjectScan(
  db: D1Database, run: ObjectScanRun, source: ObjectScanSource | null,
): Promise<boolean> {
  const result = await db.batch([
    leaseGuard(db, run, source),
    db.prepare(
      `DELETE FROM storage_scan_seen WHERE job_id = ? AND storage_uri IN (
         SELECT storage_uri FROM storage_scan_seen WHERE job_id = ? ORDER BY storage_uri LIMIT ?
       )`,
    ).bind(run.job_id, run.job_id, CLEANUP_ROWS),
  ]);
  if (result[1].meta.changes === CLEANUP_ROWS) return false;
  const end = Math.floor(Date.now() / 1000);
  const statements = [leaseGuard(db, run, source)];
  if (!run.error_message) {
    statements.push(db.prepare("UPDATE storage_sources SET last_sync = ? WHERE id = ?").bind(end, run.source_id));
  }
  statements.push(
    db.prepare(
      "UPDATE scan_jobs SET status = ?, total_items = scanned_items, ended_at = ?, error_message = ? WHERE id = ?",
    ).bind(run.error_message ? "failed" : "completed", end, run.error_message, run.job_id),
    db.prepare("DELETE FROM storage_scan_runs WHERE job_id = ?").bind(run.job_id),
  );
  await db.batch(statements);
  return true;
}

export async function cancelObjectScan(db: D1Database, run: ObjectScanRun, message: string): Promise<void> {
  await db.batch([
    leaseGuard(db, run, null),
    db.prepare(
      "UPDATE storage_scan_runs SET phase = 'cleanup', cursor = NULL, error_message = ? WHERE job_id = ?",
    ).bind(message, run.job_id),
  ]);
  run.phase = "cleanup";
  run.cursor = null;
  run.error_message = message;
}

export async function failObjectScanStep(db: D1Database, run: ObjectScanRun, error: unknown): Promise<void> {
  const failures = run.failures + 1;
  const message = error instanceof Error ? error.message : String(error);
  const terminal = failures >= MAX_FAILURES && run.phase !== "cleanup";
  const delay = terminal ? 0 : Math.min(600, 15 * 2 ** Math.min(failures - 1, 6));
  await db.prepare(
    `UPDATE storage_scan_runs
        SET phase = ?, cursor = ?, failures = ?, error_message = ?, available_at = unixepoch() + ?,
            lease_token = NULL, lease_until = 0
      WHERE job_id = ? AND lease_token = ?`,
  ).bind(terminal ? "cleanup" : run.phase, terminal ? null : run.cursor, failures,
    terminal ? message.slice(0, 500) : run.error_message, delay, run.job_id, run.lease_token).run();
}

export async function releaseObjectScan(db: D1Database, run: ObjectScanRun): Promise<void> {
  await db.prepare(
    `UPDATE storage_scan_runs SET lease_token = NULL, lease_until = 0, available_at = unixepoch()
      WHERE job_id = ? AND lease_token = ?`,
  ).bind(run.job_id, run.lease_token).run();
}
