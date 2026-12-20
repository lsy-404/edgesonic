// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

import { notifyStorageScanCoordinator } from "../coordinator/workCoordinator";
import { wakePool } from "../endpoints/edgesonic/work";
import { R2_BUILTIN_ID, synthesizeR2Row } from "../endpoints/storage/sources";
import { prepareObjectPage } from "./objectScanPage";
import {
  cancelObjectScan, checkpointObjectPage, cleanObjectScan, failObjectScanStep, leaseObjectScan,
  loadObjectScanSource, readyObjectScanJobs, reconcileObjectScan, releaseObjectScan,
  type R2ScanSource, type S3ScanSource,
} from "./objectScanState";
import { R2_TRASH_SOURCE_ID } from "./storageTrashSchema";

const MAX_STEPS = 6;
const MAX_OBJECTS = 384;
const MAX_JOBS = 3;
const WORK_WINDOW_MS = 20_000;

export async function materializeR2ScanSource(db: D1Database, source: R2ScanSource): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await db.prepare(
    `INSERT INTO storage_sources (id, type, name, base_url, root_path, mode, enabled, created_at, updated_at)
     VALUES (?, 'r2', ?, '', '', ?, 1, ?, ?) ON CONFLICT(id) DO NOTHING`,
  ).bind(source.id, synthesizeR2Row().name, source.mode ?? "library", now, now).run();
}

export async function getObjectScanSources(db: D1Database, onlyId?: string) {
  const filter = onlyId ? "AND id = ?" : "";
  const bindings = onlyId ? [onlyId] : [];
  const [s3, r2] = await Promise.all([
    db.prepare(
      `SELECT type, id, base_url, root_path, region, mode
        FROM storage_sources WHERE type = 's3' AND enabled = 1 ${filter}`,
    ).bind(...bindings).all<Omit<S3ScanSource, "username" | "password">>(),
    db.prepare(
      `SELECT type, id, mode, enabled FROM storage_sources
        WHERE type = 'r2' AND id != '${R2_TRASH_SOURCE_ID}' AND (enabled = 1 OR id = '${R2_BUILTIN_ID}') ${filter}`,
    ).bind(...bindings).all<R2ScanSource & { enabled: number }>(),
  ]);
  const r2Sources: R2ScanSource[] = r2.results.filter((row) => row.enabled);
  if (r2.results.length === 0 && (!onlyId || onlyId === R2_BUILTIN_ID)) {
    const fallback = synthesizeR2Row();
    const source: R2ScanSource = { type: "r2", id: fallback.id, mode: fallback.mode };
    await materializeR2ScanSource(db, source);
    r2Sources.push(source);
  }
  return [...s3.results, ...r2Sources];
}

async function runObjectScanBatch(
  env: Env, db: D1Database, jobId: string, steps: number, deadline: number,
): Promise<void> {
  const run = await leaseObjectScan(db, jobId);
  if (!run) return;
  let hasWork = false;
  let objects = 0;
  let release = true;
  try {
    const source = run.error_message ? null : await loadObjectScanSource(db, run);
    if (!source && !run.error_message) {
      await cancelObjectScan(db, run, "Storage source changed or was disabled during the scan");
    }
    for (let step = 0; step < steps && Date.now() < deadline; step++) {
      if (run.phase === "cleanup") {
        if (await cleanObjectScan(db, run, source)) {
          release = false;
          return;
        }
      } else if (run.phase === "listing" && source) {
        const page = await prepareObjectPage(env, db, run, source);
        await checkpointObjectPage(db, run, source, page.statements, page.seenUris,
          page.audioCount, page.listingHadItems, page.nextCursor);
        hasWork ||= page.hasWork;
        objects += page.objectCount;
        if (run.phase === "listing" && objects >= MAX_OBJECTS) break;
      } else if (source) {
        await reconcileObjectScan(db, run, source);
      }
    }
  } catch (error) {
    console.error(`object scan ${jobId}:`, error);
    await failObjectScanStep(db, run, error);
    release = false;
  } finally {
    if (release) await releaseObjectScan(db, run);
    if (hasWork) await wakePool(env);
  }
}

export async function runObjectScan(env: Env, db: D1Database, jobId: string): Promise<void> {
  await runObjectScanBatch(env, db, jobId, MAX_STEPS, Date.now() + WORK_WINDOW_MS);
}

export async function resumeObjectScans(env: Env, jobIds?: string[], maxSteps = MAX_STEPS): Promise<void> {
  const deadline = Date.now() + WORK_WINDOW_MS;
  const jobs = await readyObjectScanJobs(env.DB, Math.min(MAX_JOBS, maxSteps), jobIds);
  const steps = Math.floor(maxSteps / Math.max(jobs.length, 1));
  await Promise.all(jobs.map(async (jobId) => {
    try {
      await runObjectScanBatch(env, env.DB, jobId, steps, deadline);
    } catch (error) {
      console.error(`could not resume object scan ${jobId}:`, error);
    }
  }));
}

export async function requestObjectScanWork(env: Env, jobIds?: string[]): Promise<void> {
  if (!(await notifyStorageScanCoordinator(env))) {
    await resumeObjectScans(env, jobIds, jobIds ? 2 : 1);
  }
}
