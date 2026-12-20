// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

// cron-driven cache TTL sweep. hotcache.ts's evictExpired/evictForRoom
// only run when a source actually gets a new cache write, so a source that's
// under budget but has stale (past-TTL) cached rows would otherwise never
// have them reclaimed until its next play. This tick walks every source with
// cache_tier != 'off' and clears anything past its hard TTL, independent of
// whether new writes are happening — space gets freed proactively, not only
// reactively at write-time.
//
// No cadence gate (unlike lrcBackfill/metadataRecheck): each tick is one
// cheap SELECT over storage_sources plus a bounded DELETE per source with
// actual expired rows, and running it every tick keeps reclaimed space
// available sooner. Safe to call on every scheduled() invocation.

import { evictExpired } from "./cacheTiers";
import { ensureCacheTierColumns } from "./schema_patch";

export interface CacheEvictionResult {
  sourcesSwept: number;
  rowsEvicted: number;
}

export async function maybeRunCacheEviction(env: Env, _ctx: ExecutionContext): Promise<CacheEvictionResult> {
  await ensureCacheTierColumns(env);
  const sources = await env.DB.prepare(
    "SELECT id FROM storage_sources WHERE cache_tier != 'off'",
  ).all<{ id: string }>();

  const now = Math.floor(Date.now() / 1000);
  let rowsEvicted = 0;
  for (const { id } of sources.results ?? []) {
    rowsEvicted += await evictExpired(env, id, now);
  }
  return { sourcesSwept: sources.results?.length ?? 0, rowsEvicted };
}
