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

// R2 storage class by expected cost. The daily scan demotes idle Standard
// objects whose estimated read rate is below break-even; plays of an
// Infrequent Access original promote it when its observed rate is above.

import {
  breakEvenReadsPerMonth, estimateReadRate, monthlyCostUsd, shouldDemote, shouldPromote,
} from "../../../shared/r2StorageCost";
import { getFeatureString, invalidateFeatureString } from "./features";
import { R2_SOURCE_ID } from "./storageResolver";

export const R2_STORAGE_CLASS_KEY = "r2_storage_class";
const LAST_RUN_KEY = "cron:last_r2_storage_class";
const RUN_HOUR_UTC = 8;
const MAX_ROWS_PER_RUN = 100;
const CRON_DEADLINE_MS = 10 * 60 * 1000;
export const MANUAL_DEADLINE_MS = 60 * 1000;
const DAY_SEC = 86400;
const MONTH_SEC = 30 * DAY_SEC;
const CLAIM_SEC = 300;
const GB = 1024 ** 3;
const MB = 1024 * 1024;
const STANDARD = "Standard";
const IA = "InfrequentAccess";
type StorageClass = typeof STANDARD | typeof IA;

export interface R2StorageClassConfig {
  enabled: boolean;
  demoteMargin: number;
  promoteMargin: number;
  horizonMonths: number;
  dailyLimitMb: number;
}

export const R2_STORAGE_CLASS_DEFAULTS: R2StorageClassConfig = {
  enabled: false,
  demoteMargin: 0.5,
  promoteMargin: 1.5,
  horizonMonths: 3,
  dailyLimitMb: 10240,
};

export interface R2StorageClassResult {
  demoted: number;
  corrected: number;
  skipped: number;
  failed: number;
  bytes: number;
  error?: string;
}

export interface R2StorageClassLastRun extends R2StorageClassResult {
  ts: number;
}

function intInRange(value: unknown, min: number, max: number): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

function numberInRange(value: unknown, max: number): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= max ? value : null;
}

// Returns null when the value is not a complete valid config; unknown keys are ignored.
export function parseR2StorageClassConfig(raw: unknown): R2StorageClassConfig | null {
  if (typeof raw !== "object" || raw === null) return null;
  const input = raw as Record<string, unknown>;
  const demoteMargin = numberInRange(input.demoteMargin, 100);
  const promoteMargin = numberInRange(input.promoteMargin, 100);
  const horizonMonths = numberInRange(input.horizonMonths, 120);
  const dailyLimitMb = intInRange(input.dailyLimitMb, 1, 1_000_000);
  if (typeof input.enabled !== "boolean" || demoteMargin === null || promoteMargin === null
    || horizonMonths === null || dailyLimitMb === null) return null;
  return { enabled: input.enabled, demoteMargin, promoteMargin, horizonMonths, dailyLimitMb };
}

export async function getR2StorageClassConfig(env: Env): Promise<R2StorageClassConfig> {
  const raw = await getFeatureString(env, R2_STORAGE_CLASS_KEY, "");
  try {
    return parseR2StorageClassConfig({ ...R2_STORAGE_CLASS_DEFAULTS, ...JSON.parse(raw) }) ?? R2_STORAGE_CLASS_DEFAULTS;
  } catch {
    return R2_STORAGE_CLASS_DEFAULTS;
  }
}

export async function saveR2StorageClassConfig(env: Env, config: R2StorageClassConfig): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO feature_strings (key, value, description, updated_at) VALUES (?, ?, ?, unixepoch())
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).bind(
    R2_STORAGE_CLASS_KEY,
    JSON.stringify(config),
    "R2 storage class: choose Standard or Infrequent Access by play frequency",
  ).run();
  invalidateFeatureString(env, R2_STORAGE_CLASS_KEY);
}

// One row per native R2 object: plays and last play come from the most-played
// referencing song, and a star on any referencing song pins the object.
const OBJECT_STATS_SQL = `
  WITH inst AS (
    SELECT i.storage_object_id AS oid,
           (SELECT COALESCE(SUM(a.play_count), 0) FROM annotations a
             WHERE a.item_type = 'song' AND a.item_id = i.master_id) AS plays,
           (SELECT MAX(a.play_date) FROM annotations a
             WHERE a.item_type = 'song' AND a.item_id = i.master_id) AS last_play,
           EXISTS (SELECT 1 FROM annotations s
                    WHERE s.item_type = 'song' AND s.item_id = i.master_id AND s.starred = 1) AS starred
      FROM song_instances i
     WHERE i.source_id = '${R2_SOURCE_ID}' AND i.source_type = 'original' AND i.missing = 0
       AND i.storage_uri LIKE 'r2://objects/%' AND i.storage_object_id IS NOT NULL
  )
  SELECT o.id, o.physical_key, o.size, o.storage_class, o.class_changed_at, o.ia_reads,
         COALESCE(o.last_modified, o.created_at, 0) AS stored_at,
         MAX(inst.plays) AS plays, MAX(inst.last_play) AS last_play, MAX(inst.starred) AS starred
    FROM inst JOIN storage_objects o ON o.id = inst.oid
   GROUP BY o.id`;

interface ObjectRow {
  id: string;
  physical_key: string;
  size: number;
  storage_class: string;
  class_changed_at: number | null;
  ia_reads: number;
  stored_at: number;
  plays: number | null;
  last_play: number | null;
  starred: number;
}

async function loadObjects(env: Env): Promise<ObjectRow[]> {
  return (await env.DB.prepare(OBJECT_STATS_SQL).all<ObjectRow>()).results ?? [];
}

function readRateOf(row: ObjectRow, now: number): number {
  return estimateReadRate({ plays: row.plays ?? 0, lastPlay: row.last_play, storedAt: row.stored_at }, now);
}

// Standard, unstarred, idle and stored for at least 30 days, with a read rate below break-even.
function demotions(rows: ObjectRow[], config: R2StorageClassConfig, now: number): { row: ObjectRow; rate: number }[] {
  const cutoff = now - 30 * DAY_SEC;
  const out: { row: ObjectRow; rate: number }[] = [];
  for (const row of rows) {
    if (row.storage_class !== STANDARD || row.starred || row.stored_at >= cutoff || (row.last_play ?? 0) >= cutoff) continue;
    const rate = readRateOf(row, now);
    if (shouldDemote(rate, config, now)) out.push({ row, rate });
  }
  return out;
}

export interface R2StorageClassPreview {
  breakEvenReadsPerMonth: number;
  standard: { count: number; bytes: number };
  infrequentAccess: { count: number; bytes: number };
  demote: { count: number; bytes: number };
  monthlyCostUsd: { allStandard: number; model: number };
}

export async function previewR2StorageClass(env: Env, config: R2StorageClassConfig): Promise<R2StorageClassPreview> {
  const now = Math.floor(Date.now() / 1000);
  const rows = await loadObjects(env);
  const demoted = new Set(demotions(rows, config, now).map((d) => d.row.id));
  const standard = { count: 0, bytes: 0 };
  const infrequentAccess = { count: 0, bytes: 0 };
  const demote = { count: 0, bytes: 0 };
  let modelStandardBytes = 0;
  let modelIaBytes = 0;
  let iaReadGb = 0;
  for (const row of rows) {
    const bucket = row.storage_class === IA ? infrequentAccess : standard;
    bucket.count++;
    bucket.bytes += row.size;
    if (demoted.has(row.id)) {
      demote.count++;
      demote.bytes += row.size;
    }
    if (row.storage_class === IA || demoted.has(row.id)) {
      const iaRate = row.storage_class === IA
        ? row.ia_reads / Math.max(1, (now - (row.class_changed_at ?? row.stored_at)) / MONTH_SEC)
        : 0;
      modelIaBytes += row.size;
      iaReadGb += (row.size / GB) * Math.max(readRateOf(row, now), iaRate);
    } else {
      modelStandardBytes += row.size;
    }
  }
  return {
    breakEvenReadsPerMonth: breakEvenReadsPerMonth(now),
    standard,
    infrequentAccess,
    demote,
    monthlyCostUsd: {
      allStandard: monthlyCostUsd(standard.bytes + infrequentAccess.bytes, 0, 0, now),
      model: monthlyCostUsd(modelStandardBytes, modelIaBytes, iaReadGb, now),
    },
  };
}

interface RewriteTarget {
  id: string;
  physical_key: string;
  size: number;
  storage_class: string;
  to: StorageClass;
}

type Outcome = "demoted" | "promoted" | "corrected" | "skipped";

// R2's reported class wins over the column: a lifecycle rule or an earlier run can leave them apart.
async function rewriteOne(env: Env, target: RewriteTarget, now: number): Promise<Outcome> {
  const key = target.physical_key;
  if (!key.startsWith("objects/")) return "skipped";
  const object = await env.MUSIC_BUCKET.get(key);
  if (!object) return "skipped";
  const actual = object.storageClass === IA ? IA : STANDARD;
  if (actual !== target.storage_class) {
    await object.body.cancel().catch(() => {});
    await env.DB.prepare(
      `UPDATE storage_objects SET storage_class = ?, class_changed_at = ?, ia_reads = 0 WHERE id = ?`,
    ).bind(actual, now, target.id).run();
    return "corrected";
  }

  const written = await env.MUSIC_BUCKET.put(key, object.body.pipeThrough(new FixedLengthStream(object.size)), {
    httpMetadata: object.httpMetadata,
    customMetadata: object.customMetadata,
    storageClass: target.to,
    onlyIf: { etagMatches: object.etag },
  });
  if (!written) return "skipped";

  const uploaded = Math.floor(written.uploaded.getTime() / 1000);
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE storage_objects
          SET storage_class = ?, class_changed_at = ?, ia_reads = 0, etag = ?, last_modified = ?, updated_at = ?
        WHERE id = ?`,
    ).bind(target.to, now, written.etag, uploaded, now, target.id),
    env.DB.prepare(
      `UPDATE song_instances SET source_etag = ?, source_last_modified = ? WHERE storage_object_id = ?`,
    ).bind(written.etag, uploaded, target.id),
  ]);
  return target.to === IA ? "demoted" : "promoted";
}

export async function runR2StorageClass(env: Env, deadlineMs: number): Promise<R2StorageClassResult> {
  const result: R2StorageClassResult = { demoted: 0, corrected: 0, skipped: 0, failed: 0, bytes: 0 };
  const config = await getR2StorageClassConfig(env);
  if (!config.enabled) return { ...result, error: "disabled" };

  const startedAt = Date.now();
  const now = Math.floor(startedAt / 1000);
  const budget = config.dailyLimitMb * MB;
  const candidates = demotions(await loadObjects(env), config, now)
    .sort((a, b) => a.rate - b.rate || (a.row.id < b.row.id ? -1 : 1))
    .slice(0, MAX_ROWS_PER_RUN);
  for (const { row } of candidates) {
    if (Date.now() - startedAt > deadlineMs) break;
    if (result.bytes + row.size > budget) continue;
    try {
      const outcome = await rewriteOne(env, { ...row, to: IA }, now);
      if (outcome === "promoted") continue;
      result[outcome]++;
      if (outcome === "demoted") result.bytes += row.size;
    } catch (error) {
      result.failed++;
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`[r2StorageClass] ${row.id} unchanged: ${reason}`);
    }
  }
  return result;
}

interface PlayedInstance {
  source_type: string;
  storage_uri: string;
  storage_object_id: string | null;
  object_storage_class?: string | null;
}

// A play is a request without Range or one starting at byte 0; later ranges are seeks.
function isPlayStart(range: string | undefined): boolean {
  return !range || /^bytes=0-/.test(range.trim());
}

// Counts a play of an Infrequent Access original and promotes it once reads justify it.
// Standard objects do nothing here, so D1 writes stay limited to Infrequent Access plays.
export function noteIaRead(env: Env, waitUntil: (p: Promise<unknown>) => void, inst: PlayedInstance, range: string | undefined): void {
  if (inst.object_storage_class !== IA || !inst.storage_object_id || inst.source_type !== "original"
    || !inst.storage_uri.startsWith("r2://objects/") || !isPlayStart(range)) return;
  waitUntil(promoteOnRead(env, inst.storage_object_id).catch((error) => {
    console.error(`[r2StorageClass] read of ${inst.storage_object_id} not recorded: ${error instanceof Error ? error.message : String(error)}`);
  }));
}

async function promoteOnRead(env: Env, objectId: string): Promise<void> {
  const config = await getR2StorageClassConfig(env);
  if (!config.enabled) return;
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(
    `UPDATE storage_objects SET ia_reads = ia_reads + 1, ia_last_read_at = ?1
      WHERE id = ?2 AND storage_class = '${IA}'
      RETURNING physical_key, size, ia_reads, class_changed_at, COALESCE(last_modified, created_at, ?1) AS stored_at`,
  ).bind(now, objectId).first<{ physical_key: string; size: number; ia_reads: number; class_changed_at: number | null; stored_at: number }>();
  if (!row) return;
  const iaSince = row.class_changed_at ?? row.stored_at;
  // class_changed_at in the future is another request's claim.
  if (iaSince > now || !shouldPromote({ sizeBytes: row.size, iaReads: row.ia_reads, iaSinceSec: iaSince }, config, now)) return;

  const claim = await env.DB.prepare(
    `UPDATE storage_objects SET class_changed_at = ?1 WHERE id = ?2 AND storage_class = '${IA}' AND class_changed_at IS ?3`,
  ).bind(now + CLAIM_SEC, objectId, row.class_changed_at).run();
  if (!claim.meta.changes) return;
  await rewriteOne(env, { id: objectId, physical_key: row.physical_key, size: row.size, storage_class: IA, to: STANDARD }, now);
}

async function storeLastRun(env: Env, value: R2StorageClassLastRun | { ts: number }): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).bind(LAST_RUN_KEY, JSON.stringify(value), value.ts).run();
}

export async function getR2StorageClassLastRun(env: Env): Promise<Partial<R2StorageClassLastRun> | null> {
  const row = await env.DB.prepare("SELECT value FROM kv_store WHERE key = ?").bind(LAST_RUN_KEY).first<{ value: string }>();
  try {
    return row ? JSON.parse(row.value) : null;
  } catch {
    return null;
  }
}

export async function runAndRecordR2StorageClass(env: Env, deadlineMs: number): Promise<R2StorageClassLastRun> {
  const ts = Math.floor(Date.now() / 1000);
  await storeLastRun(env, { ts });
  const last: R2StorageClassLastRun = { ts, ...await runR2StorageClass(env, deadlineMs) };
  await storeLastRun(env, last);
  return last;
}

// Daily at RUN_HOUR_UTC, an hour away from the release job; a 36h overdue run
// covers custom cron schedules that skip that hour.
export async function maybeRunR2StorageClass(env: Env): Promise<void> {
  const config = await getR2StorageClassConfig(env);
  if (!config.enabled) return;
  const now = new Date();
  const nowSec = Math.floor(now.getTime() / 1000);
  const elapsed = nowSec - ((await getR2StorageClassLastRun(env))?.ts ?? 0);
  if (elapsed < 20 * 3600 || (now.getUTCHours() !== RUN_HOUR_UTC && elapsed < 36 * 3600)) return;
  await runAndRecordR2StorageClass(env, CRON_DEADLINE_MS);
}
