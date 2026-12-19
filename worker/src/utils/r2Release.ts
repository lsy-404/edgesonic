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

// R2 release: moves R2 originals nobody has played recently to a cold S3 or
// WebDAV library source and frees the R2 copy. A replayed track re-warms into
// R2 through the target source's cache tier.

import { copyStream, openCopySource, probeStoredObject, remoteDestination } from "./crossCopy";
import { retireInstance } from "./catalogMerge";
import { getFeatureString, invalidateFeatureString } from "./features";
import { R2_SOURCE_ID } from "./storageResolver";

export const R2_RELEASE_KEY = "r2_release";
const LAST_RUN_KEY = "cron:last_r2_release";
const RUN_HOUR_UTC = 20;
const MAX_ROWS_PER_RUN = 40;
const CRON_DEADLINE_MS = 10 * 60 * 1000;
export const MANUAL_DEADLINE_MS = 60 * 1000;
const DAY_SEC = 86400;
const MB = 1024 * 1024;

export interface R2ReleaseConfig {
  enabled: boolean;
  targetSourceId: string;
  idleDays: number;
  minAgeDays: number;
  dailyLimitMb: number;
}

export const R2_RELEASE_DEFAULTS: R2ReleaseConfig = {
  enabled: false,
  targetSourceId: "",
  idleDays: 90,
  minAgeDays: 30,
  dailyLimitMb: 2048,
};

export interface R2ReleaseResult {
  released: number;
  alreadyOnTarget: number;
  failed: number;
  bytes: number;
  error?: string;
}

export interface R2ReleaseLastRun extends R2ReleaseResult {
  ts: number;
}

function intInRange(value: unknown, min: number, max: number): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

// Returns null when the value is not a complete valid config.
export function parseR2ReleaseConfig(raw: unknown): R2ReleaseConfig | null {
  if (typeof raw !== "object" || raw === null) return null;
  const input = raw as Record<string, unknown>;
  const idleDays = intInRange(input.idleDays, 1, 3650);
  const minAgeDays = intInRange(input.minAgeDays, 0, 3650);
  const dailyLimitMb = intInRange(input.dailyLimitMb, 1, 1_000_000);
  if (typeof input.enabled !== "boolean" || typeof input.targetSourceId !== "string"
    || idleDays === null || minAgeDays === null || dailyLimitMb === null) return null;
  return { enabled: input.enabled, targetSourceId: input.targetSourceId, idleDays, minAgeDays, dailyLimitMb };
}

export async function getR2ReleaseConfig(env: Env): Promise<R2ReleaseConfig> {
  const raw = await getFeatureString(env, R2_RELEASE_KEY, "");
  try {
    return parseR2ReleaseConfig({ ...R2_RELEASE_DEFAULTS, ...JSON.parse(raw) }) ?? R2_RELEASE_DEFAULTS;
  } catch {
    return R2_RELEASE_DEFAULTS;
  }
}

export async function saveR2ReleaseConfig(env: Env, config: R2ReleaseConfig): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO feature_strings (key, value, description, updated_at) VALUES (?, ?, ?, unixepoch())
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).bind(
    R2_RELEASE_KEY,
    JSON.stringify(config),
    "R2 release: move idle R2 originals to a cold source",
  ).run();
  invalidateFeatureString(env, R2_RELEASE_KEY);
}

// The target must be an enabled library S3 or WebDAV source.
export async function findEligibleTarget(env: Env, sourceId: string): Promise<{ id: string; type: "webdav" | "s3" } | null> {
  if (!sourceId) return null;
  const row = await env.DB.prepare(
    "SELECT id, type FROM storage_sources WHERE id = ? AND type IN ('webdav', 's3') AND enabled = 1 AND mode = 'library'",
  ).bind(sourceId).first<{ id: string; type: "webdav" | "s3" }>();
  return row ?? null;
}

interface Candidate {
  id: string;
  master_id: string;
  size: number | null;
  storage_uri: string;
  path: string;
  object_etag: string | null;
  last_play: number | null;
  on_target: number;
}

// Played-at is the newest play across users; starred songs and entry-less
// instances are never candidates.
const CANDIDATE_SQL = `
  WITH idle AS (
    SELECT i.id, i.master_id, i.size, i.storage_uri, i.created_at,
           (SELECT e.path FROM storage_entries e
             WHERE e.instance_id = i.id AND e.source_id = '${R2_SOURCE_ID}' AND e.kind = 'file' LIMIT 1) AS path,
           (SELECT o.etag FROM storage_objects o WHERE o.id = i.storage_object_id) AS object_etag,
           (SELECT MAX(a.play_date) FROM annotations a
             WHERE a.item_type = 'song' AND a.item_id = i.master_id) AS last_play,
           EXISTS (SELECT 1 FROM song_instances t INDEXED BY idx_instances_master
                    WHERE t.master_id = i.master_id AND t.source_id = ?1
                      AND t.source_type = 'original' AND t.missing = 0) AS on_target
      FROM song_instances i
     WHERE i.source_id = '${R2_SOURCE_ID}' AND i.source_type = 'original' AND i.missing = 0
       AND i.storage_uri LIKE 'r2://objects/%'
       AND i.created_at < ?2
       AND NOT EXISTS (SELECT 1 FROM annotations s
                        WHERE s.item_type = 'song' AND s.item_id = i.master_id AND s.starred = 1)
  )
  SELECT * FROM idle
   WHERE path IS NOT NULL AND COALESCE(last_play, 0) < ?3`;

function cutoffs(config: R2ReleaseConfig, now: number) {
  return { minAge: now - config.minAgeDays * DAY_SEC, idle: now - config.idleDays * DAY_SEC };
}

export async function previewR2Release(env: Env, config: R2ReleaseConfig) {
  const { minAge, idle } = cutoffs(config, Math.floor(Date.now() / 1000));
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM (${CANDIDATE_SQL})`,
  ).bind(config.targetSourceId, minAge, idle).first<{ count: number; bytes: number }>();
  return { count: row?.count ?? 0, bytes: row?.bytes ?? 0 };
}

async function loadCandidates(env: Env, config: R2ReleaseConfig, now: number): Promise<Candidate[]> {
  const { minAge, idle } = cutoffs(config, now);
  const rows = await env.DB.prepare(
    `${CANDIDATE_SQL} ORDER BY last_play ASC, created_at ASC LIMIT ?4`,
  ).bind(config.targetSourceId, minAge, idle, MAX_ROWS_PER_RUN).all<Candidate>();
  return rows.results ?? [];
}

const HEX_MD5 = /^[0-9a-f]{32}$/i;

async function copyToTarget(
  env: Env,
  target: { id: string; type: "webdav" | "s3" },
  candidate: Candidate,
  now: number,
): Promise<string> {
  const instanceId = `si-rel-${candidate.id}`;
  const source = await openCopySource(env, candidate.storage_uri);
  const destination = await remoteDestination(env, target, candidate.path);
  const taken = await env.DB.prepare(
    "SELECT master_id FROM song_instances WHERE source_id = ? AND storage_uri = ? LIMIT 1",
  ).bind(target.id, destination.uri).first<{ master_id: string }>();
  if (taken && taken.master_id !== candidate.master_id) {
    await source.body.cancel().catch(() => {});
    throw new Error("The destination path belongs to another song");
  }
  await copyStream(source, destination);

  const stored = await probeStoredObject(env, destination.uri);
  if (!stored || stored.size !== (candidate.size ?? source.contentLength)) {
    throw new Error("The stored copy has a different size");
  }
  if (stored.etag && candidate.object_etag && HEX_MD5.test(stored.etag) && HEX_MD5.test(candidate.object_etag)
    && stored.etag.toLowerCase() !== candidate.object_etag.toLowerCase()) {
    throw new Error("The stored copy has a different ETag");
  }

  await env.DB.prepare(
    `INSERT OR IGNORE INTO song_instances
       (id, master_id, source_id, source_type, source_dedup_key, storage_uri, suffix, content_type,
        bit_rate, sample_rate, bit_depth, channels, duration, size, tag_scanned, source_etag, created_at, updated_at)
     SELECT ?1, master_id, ?2, 'original', source_dedup_key, ?3, suffix, content_type,
            bit_rate, sample_rate, bit_depth, channels, duration, size, tag_scanned, ?4, ?5, ?5
       FROM song_instances WHERE id = ?6`,
  ).bind(instanceId, target.id, destination.uri, stored.etag, now, candidate.id).run();
  return instanceId;
}

async function releaseOne(
  env: Env,
  target: { id: string; type: "webdav" | "s3" },
  candidate: Candidate,
  now: number,
): Promise<"released" | "alreadyOnTarget"> {
  if (!candidate.on_target) await copyToTarget(env, target, candidate, now);
  const retired = await retireInstance(env, candidate.id);
  const failure = retired.find((result) => !result.ok);
  if (failure) throw new Error(failure.error || "The R2 copy could not be removed");
  return candidate.on_target ? "alreadyOnTarget" : "released";
}

export async function runR2Release(env: Env, deadlineMs: number): Promise<R2ReleaseResult> {
  const result: R2ReleaseResult = { released: 0, alreadyOnTarget: 0, failed: 0, bytes: 0 };
  const config = await getR2ReleaseConfig(env);
  if (!config.enabled) return { ...result, error: "disabled" };
  const target = await findEligibleTarget(env, config.targetSourceId);
  if (!target) return { ...result, error: "target_unavailable" };

  const startedAt = Date.now();
  const now = Math.floor(startedAt / 1000);
  const budget = config.dailyLimitMb * MB;
  for (const candidate of await loadCandidates(env, config, now)) {
    if (Date.now() - startedAt > deadlineMs) break;
    const size = candidate.size ?? 0;
    if (result.bytes + size > budget) continue;
    try {
      const outcome = await releaseOne(env, target, candidate, now);
      result[outcome]++;
      result.bytes += size;
    } catch (error) {
      result.failed++;
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`[r2Release] ${candidate.id} kept in R2: ${reason}`);
    }
  }
  return result;
}

async function storeLastRun(env: Env, value: R2ReleaseLastRun | { ts: number }): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).bind(LAST_RUN_KEY, JSON.stringify(value), value.ts).run();
}

export async function getR2ReleaseLastRun(env: Env): Promise<Partial<R2ReleaseLastRun> | null> {
  const row = await env.DB.prepare("SELECT value FROM kv_store WHERE key = ?").bind(LAST_RUN_KEY).first<{ value: string }>();
  try {
    return row ? JSON.parse(row.value) : null;
  } catch {
    return null;
  }
}

export async function runAndRecordR2Release(env: Env, deadlineMs: number): Promise<R2ReleaseLastRun> {
  const ts = Math.floor(Date.now() / 1000);
  await storeLastRun(env, { ts });
  const last: R2ReleaseLastRun = { ts, ...await runR2Release(env, deadlineMs) };
  await storeLastRun(env, last);
  return last;
}

// Daily at RUN_HOUR_UTC; the hour offset keeps it off the tick that starts the
// other 24h jobs, and a 36h overdue run covers custom cron schedules that skip that hour.
export async function maybeRunR2Release(env: Env): Promise<void> {
  const config = await getR2ReleaseConfig(env);
  if (!config.enabled || !config.targetSourceId) return;
  const now = new Date();
  const nowSec = Math.floor(now.getTime() / 1000);
  const elapsed = nowSec - ((await getR2ReleaseLastRun(env))?.ts ?? 0);
  if (elapsed < 20 * 3600 || (now.getUTCHours() !== RUN_HOUR_UTC && elapsed < 36 * 3600)) return;
  await runAndRecordR2Release(env, CRON_DEADLINE_MS);
}
