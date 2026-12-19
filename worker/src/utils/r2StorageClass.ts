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

// R2 storage class by play frequency: idle Standard objects are rewritten to
// Infrequent Access, and IA objects that are played again return to Standard.
// Play signal is the annotations table; streaming writes nothing.

import { r2MonthlyStorageUsd } from "../../../shared/r2Pricing";
import { getFeatureString, invalidateFeatureString } from "./features";
import { R2_SOURCE_ID } from "./storageResolver";

export const R2_STORAGE_CLASS_KEY = "r2_storage_class";
const LAST_RUN_KEY = "cron:last_r2_storage_class";
const RUN_HOUR_UTC = 8;
const MAX_ROWS_PER_RUN = 100;
const CRON_DEADLINE_MS = 10 * 60 * 1000;
export const MANUAL_DEADLINE_MS = 60 * 1000;
const DAY_SEC = 86400;
const MB = 1024 * 1024;
const STANDARD = "Standard";
const IA = "InfrequentAccess";
type StorageClass = typeof STANDARD | typeof IA;

export interface R2StorageClassConfig {
  enabled: boolean;
  idleDays: number;
  promotePlays: number;
  dailyLimitMb: number;
}

export const R2_STORAGE_CLASS_DEFAULTS: R2StorageClassConfig = {
  enabled: false,
  idleDays: 60,
  promotePlays: 2,
  dailyLimitMb: 10240,
};

export interface R2StorageClassResult {
  demoted: number;
  promoted: number;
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

// Returns null when the value is not a complete valid config.
export function parseR2StorageClassConfig(raw: unknown): R2StorageClassConfig | null {
  if (typeof raw !== "object" || raw === null) return null;
  const input = raw as Record<string, unknown>;
  const idleDays = intInRange(input.idleDays, 1, 3650);
  const promotePlays = intInRange(input.promotePlays, 1, 1000);
  const dailyLimitMb = intInRange(input.dailyLimitMb, 1, 1_000_000);
  if (typeof input.enabled !== "boolean" || idleDays === null || promotePlays === null || dailyLimitMb === null) return null;
  return { enabled: input.enabled, idleDays, promotePlays, dailyLimitMb };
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
  ), obj AS (
    SELECT o.id, o.physical_key, o.size, o.storage_class, o.class_changed_at,
           o.class_play_snapshot, COALESCE(o.last_modified, o.created_at, 0) AS stored_at,
           MAX(inst.plays) AS plays, MAX(inst.last_play) AS last_play, MAX(inst.starred) AS starred
      FROM inst JOIN storage_objects o ON o.id = inst.oid
     GROUP BY o.id
  )`;

// ?1 stored-before cutoff, ?2 idle cutoff, ?3 promote threshold, ?4 recent-play cutoff
const DEMOTE_COND = `storage_class = '${STANDARD}' AND stored_at < ?1 AND starred = 0 AND COALESCE(last_play, 0) < ?2`;
const PROMOTE_COND = `storage_class = '${IA}' AND plays - COALESCE(class_play_snapshot, 0) >= ?3 AND COALESCE(last_play, 0) >= ?4`;

function cutoffs(config: R2StorageClassConfig, now: number) {
  return [now - 30 * DAY_SEC, now - config.idleDays * DAY_SEC, config.promotePlays, now - 30 * DAY_SEC];
}

export interface R2StorageClassPreview {
  standard: { count: number; bytes: number };
  infrequentAccess: { count: number; bytes: number };
  demote: { count: number; bytes: number };
  promote: { count: number; bytes: number };
  monthlySavingUsd: number;
}

export async function previewR2StorageClass(env: Env, config: R2StorageClassConfig): Promise<R2StorageClassPreview> {
  const row = await env.DB.prepare(
    `${OBJECT_STATS_SQL}
     SELECT COALESCE(SUM(storage_class = '${STANDARD}'), 0) AS std_count,
            COALESCE(SUM(CASE WHEN storage_class = '${STANDARD}' THEN size END), 0) AS std_bytes,
            COALESCE(SUM(storage_class = '${IA}'), 0) AS ia_count,
            COALESCE(SUM(CASE WHEN storage_class = '${IA}' THEN size END), 0) AS ia_bytes,
            COALESCE(SUM(${DEMOTE_COND}), 0) AS demote_count,
            COALESCE(SUM(CASE WHEN ${DEMOTE_COND} THEN size END), 0) AS demote_bytes,
            COALESCE(SUM(${PROMOTE_COND}), 0) AS promote_count,
            COALESCE(SUM(CASE WHEN ${PROMOTE_COND} THEN size END), 0) AS promote_bytes
       FROM obj`,
  ).bind(...cutoffs(config, Math.floor(Date.now() / 1000))).first<Record<string, number>>();
  const r = row ?? {};
  const n = (key: string) => r[key] ?? 0;
  const demote = { count: n("demote_count"), bytes: n("demote_bytes") };
  const promote = { count: n("promote_count"), bytes: n("promote_bytes") };
  return {
    standard: { count: n("std_count"), bytes: n("std_bytes") },
    infrequentAccess: { count: n("ia_count"), bytes: n("ia_bytes") },
    demote,
    promote,
    monthlySavingUsd: r2MonthlyStorageUsd(demote.bytes, 0) - r2MonthlyStorageUsd(0, demote.bytes)
      - (r2MonthlyStorageUsd(0, promote.bytes) - r2MonthlyStorageUsd(promote.bytes, 0)),
  };
}

interface Candidate {
  id: string;
  physical_key: string;
  size: number;
  storage_class: string;
  plays: number;
  to: StorageClass;
}

// Promotions first: they stop retrieval charges on played tracks.
async function loadCandidates(env: Env, config: R2StorageClassConfig, now: number): Promise<Candidate[]> {
  const params = cutoffs(config, now);
  const rows = await env.DB.prepare(
    `${OBJECT_STATS_SQL}
     SELECT id, physical_key, size, storage_class, COALESCE(plays, 0) AS plays,
            CASE WHEN ${PROMOTE_COND} THEN '${STANDARD}' ELSE '${IA}' END AS "to"
       FROM obj
      WHERE (${PROMOTE_COND}) OR (${DEMOTE_COND})
      ORDER BY (storage_class = '${IA}') DESC, COALESCE(last_play, 0) ASC, id ASC
      LIMIT ?5`,
  ).bind(...params, MAX_ROWS_PER_RUN).all<Candidate>();
  return rows.results ?? [];
}

type Outcome = "demoted" | "promoted" | "corrected" | "skipped";

// R2's reported class wins over the column: a lifecycle rule or an earlier run can leave them apart.
async function rewriteOne(env: Env, candidate: Candidate, now: number): Promise<Outcome> {
  const key = candidate.physical_key;
  if (!key.startsWith("objects/")) return "skipped";
  const object = await env.MUSIC_BUCKET.get(key);
  if (!object) return "skipped";
  const actual = object.storageClass === IA ? IA : STANDARD;
  if (actual !== candidate.storage_class) {
    await object.body.cancel().catch(() => {});
    await env.DB.prepare(
      `UPDATE storage_objects SET storage_class = ?, class_changed_at = ?, class_play_snapshot = ? WHERE id = ?`,
    ).bind(actual, now, candidate.plays, candidate.id).run();
    return "corrected";
  }

  const written = await env.MUSIC_BUCKET.put(key, object.body.pipeThrough(new FixedLengthStream(object.size)), {
    httpMetadata: object.httpMetadata,
    customMetadata: object.customMetadata,
    storageClass: candidate.to,
    onlyIf: { etagMatches: object.etag },
  });
  if (!written) return "skipped";

  const uploaded = Math.floor(written.uploaded.getTime() / 1000);
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE storage_objects
          SET storage_class = ?, class_changed_at = ?, class_play_snapshot = ?, etag = ?, last_modified = ?, updated_at = ?
        WHERE id = ?`,
    ).bind(candidate.to, now, candidate.plays, written.etag, uploaded, now, candidate.id),
    env.DB.prepare(
      `UPDATE song_instances SET source_etag = ?, source_last_modified = ? WHERE storage_object_id = ?`,
    ).bind(written.etag, uploaded, candidate.id),
  ]);
  return candidate.to === IA ? "demoted" : "promoted";
}

export async function runR2StorageClass(env: Env, deadlineMs: number): Promise<R2StorageClassResult> {
  const result: R2StorageClassResult = { demoted: 0, promoted: 0, corrected: 0, skipped: 0, failed: 0, bytes: 0 };
  const config = await getR2StorageClassConfig(env);
  if (!config.enabled) return { ...result, error: "disabled" };

  const startedAt = Date.now();
  const now = Math.floor(startedAt / 1000);
  const budget = config.dailyLimitMb * MB;
  for (const candidate of await loadCandidates(env, config, now)) {
    if (Date.now() - startedAt > deadlineMs) break;
    if (result.bytes + candidate.size > budget) continue;
    try {
      const outcome = await rewriteOne(env, candidate, now);
      result[outcome]++;
      if (outcome === "demoted" || outcome === "promoted") result.bytes += candidate.size;
    } catch (error) {
      result.failed++;
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`[r2StorageClass] ${candidate.id} unchanged: ${reason}`);
    }
  }
  return result;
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
