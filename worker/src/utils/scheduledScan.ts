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

import { asyncScanSource } from "../endpoints/storage/scan";
import { createQueries } from "../db/queries";
import { getFeatureString } from "./features";
import { getObjectScanSources, requestObjectScanWork } from "./objectScan";
import { enqueueObjectScan } from "./objectScanState";

interface SourceRow {
  id: string;
  base_url: string;
  username: string | null;
  password: string | null;
  root_path: string | null;
  mode?: string | null;
}

const LAST_RUN_KEY = "cron:last_scan_ts";

async function enqueueScheduledScans(env: Env, ctx: ExecutionContext): Promise<void> {
  const raw = await getFeatureString(env, "scan_interval_hours", "24");
  const hours = Math.max(0, Math.floor(Number(raw) || 0));
  if (hours === 0) return;

  const db = env.DB;
  const now = Math.floor(Date.now() / 1000);
  if (hours > 1) {
    const row = await db.prepare("SELECT value FROM kv_store WHERE key = ?").bind(LAST_RUN_KEY).first<{ value: string }>();
    const last = row ? Number(row.value) : 0;
    if (Number.isFinite(last) && last > 0 && now - last < hours * 3600) return;
  }
  await db.prepare(
    `INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).bind(LAST_RUN_KEY, String(now), now).run();

  const [dav, objects, etagFlag] = await Promise.all([
    db.prepare(
      `SELECT id, base_url, username, password, root_path, mode FROM storage_sources
       WHERE type = 'webdav' AND enabled = 1`,
    ).all<SourceRow>(),
    getObjectScanSources(db),
    getFeatureString(env, "scan_etag_check", "1"),
  ]);
  const etagCheck = etagFlag !== "0";
  const queries = createQueries(db);
  for (const source of dav.results) {
    const jobId = "sj-" + crypto.randomUUID().replace(/-/g, "").substring(0, 16);
    try {
      await queries.insertScanJob({ id: jobId, sourceId: source.id });
    } catch (error) {
      console.error("scheduled scan could not create WebDAV job:", error);
      continue;
    }
    ctx.waitUntil(asyncScanSource(db, source, jobId, { etagCheck, env }).catch((error) => {
      console.error(`scheduled WebDAV scan ${source.id}:`, error);
    }));
  }
  for (const source of objects) {
    try {
      await enqueueObjectScan(db, source, { etagCheck });
    } catch (error) {
      console.error(`scheduled object scan could not enqueue ${source.id}:`, error);
    }
  }
}

export async function maybeRunScheduledScan(env: Env, ctx: ExecutionContext): Promise<void> {
  try {
    await enqueueScheduledScans(env, ctx);
  } finally {
    ctx.waitUntil(requestObjectScanWork(env).catch((error) => {
      console.error("scheduled scan could not resume object scans:", error);
    }));
  }
}
