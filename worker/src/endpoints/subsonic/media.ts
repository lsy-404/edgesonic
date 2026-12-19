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
import type { Context } from "hono";
import { createQueries } from "../../db/queries";
import { VISIBLE_SONGS } from "../../db/visibility";
import { parseStorageUri } from "../../adapters/index";
import { createR2Adapter } from "../../adapters/r2";
import { urlAdapter } from "../../adapters/url";
import { createWebDAVAdapter } from "../../adapters/webdav";
import { createSubsonicAdapter } from "../../adapters/subsonic";
import type { StreamResult } from "../../adapters/index";
import { permissionMiddleware, subsonicError } from "../../auth";
import { getFeature, getFeatureString, parseChain } from "../../utils/features";
import { resolveImageMime } from "../../utils/imageType";
// Transcode factory is statically imported (it lazy-loads the Sandbox /
// External engine modules so this is safe under tsx test runs). Tests can
// inject a FakeEngine via __setEngineFactoryForTest exported from factory.ts.
import { DEFAULT_PROFILES } from "../../transcode/profiles";
import { buildTranscodeEngine } from "../../transcode/factory";
import { BrowserPoolEngine } from "../../transcode/browser_pool";
import { signUploadToken } from "../../utils/workUploadToken";
import {
  AUDIO_MAX_AGE_SEC, COVER_MAX_AGE_SEC, applyPrivateCache, etagMatches, instanceEtag,
} from "../../utils/httpCache";
import type { TranscodeProfile, TranscodeInput } from "../../transcode/engine";
import { noteIaRead } from "../../utils/r2StorageClass";
import { presignR2Get, isR2PresignHealthy } from "../../utils/r2presign";
import { selectSongSource } from "./sources";
import { streamStoredFile } from "../../utils/fileAudio";

import type { User } from "../../types/entities";

export const mediaRoutes = new Hono<{
  Bindings: Env;
  Variables: { user: User; authMethod: string; streamProxyStrategy?: string };
}>();

// ============================================================================
// Cover thumbnailing. getCoverArt resizes on demand via the Cloudflare Images
// binding (env.IMAGES) and caches each (cover, size, format) in R2, so a cold
// request transforms once and every later hit is a small R2 read. Any client
// size hint snaps up to the nearest bucket, bounding the cached set.
// ============================================================================
const ALLOWED_COVER_SIZES = [64, 96, 128, 192, 256, 384, 512];

// Snap any positive size hint up to the nearest allowed bucket (max 512) so
// arbitrary client values (e.g. 200) still map to a bounded thumbnail set.
// Unset / non-numeric → null → the legacy full-size path.
function parseCoverSize(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  for (const s of ALLOWED_COVER_SIZES) if (n <= s) return s;
  return ALLOWED_COVER_SIZES[ALLOWED_COVER_SIZES.length - 1];
}

// Spec-safe cover format negotiation: only serve webp/avif when the client
// explicitly lists it in Accept; everything else — */*, no header, native
// Subsonic clients — gets jpeg, so no client is handed a format it cannot
// decode.
function negotiateCoverFormat(accept: string | null | undefined): {
  mime: "image/avif" | "image/webp" | "image/jpeg";
  ext: "avif" | "webp" | "jpg";
} {
  const a = accept || "";
  if (a.includes("image/avif")) return { mime: "image/avif", ext: "avif" };
  if (a.includes("image/webp")) return { mime: "image/webp", ext: "webp" };
  return { mime: "image/jpeg", ext: "jpg" };
}

// ============================================================================
// ============================================================================

// Pick the best profile for a (format, maxBitRate) tuple. format is the codec
// family the client asked for; maxBitRate caps the bitrate. Returns null when
// no profile in the catalogue satisfies the constraints — caller falls back
// to the original instance.
function pickProfile(format: string, maxBitRate: number): TranscodeProfile | null {
  // Map Subsonic format values onto our container tags. Subsonic accepts
  // 'mp3' / 'opus' / 'oga' / 'ogg' / 'aac' / 'flac' here; clients also use the
  // codec name directly.
  const fmt = format.toLowerCase();
  let container: TranscodeProfile["container"] | null = null;
  switch (fmt) {
    case "mp3":          container = "mp3";  break;
    case "opus":         container = "opus"; break;
    case "ogg":
    case "oga":
    case "vorbis":       container = "ogg";  break;
    case "aac":
    case "m4a":          container = "m4a";  break;
    case "flac":         container = "flac"; break;
    case "wav":          container = "wav";  break;
    default:             container = null;
  }
  if (!container) return null;

  // Filter the catalogue to the target container; further-narrow by bitrate
  // when the client capped it. We pick the highest bitrate at-or-below the
  // cap (best fidelity that still fits) — falling back to the lowest if every
  // profile is above the cap. Lossless flac is bitrate=0 so it ignores the
  // cap by construction.
  const candidates = DEFAULT_PROFILES.filter((p) => p.container === container);
  if (candidates.length === 0) return null;

  if (maxBitRate > 0 && container !== "flac") {
    const fits = candidates.filter((p) => p.bitrate <= maxBitRate);
    if (fits.length > 0) {
      // highest bitrate that still fits
      return fits.reduce((a, b) => (a.bitrate > b.bitrate ? a : b));
    }
    // every profile is above the cap → smallest one
    return candidates.reduce((a, b) => (a.bitrate < b.bitrate ? a : b));
  }

  // No cap → first by priority (catalogue is already sorted).
  return candidates[0];
}

// Open a streaming read of the chosen instance for transcoding. Unlike the
// happy-path stream this never honours Range — ffmpeg needs the whole file.
export async function openSourceForTranscode(
  env: Env,
  storageUri: string,
): Promise<{ body: ReadableStream<Uint8Array>; contentType: string } | null> {
  const parsed = parseStorageUri(storageUri);
  switch (parsed.scheme) {
    case "r2": {
      const r = await createR2Adapter(env.MUSIC_BUCKET).stream(storageUri);
      return r.body ? { body: r.body, contentType: r.contentType } : null;
    }
    case "url": {
      const r = await urlAdapter.stream(storageUri);
      return r.body ? { body: r.body, contentType: r.contentType } : null;
    }
    case "webdav": {
      const r = await createWebDAVAdapter(env.DB, env).stream(storageUri);
      return r.body ? { body: r.body, contentType: r.contentType } : null;
    }
    case "s3": {
      const { getS3Config } = await import("../../adapters/index");
      const { createS3Adapter } = await import("../../adapters/s3");
      const config = await getS3Config(env.DB, parsed.sourceId);
      if (!config) return null;
      const r = await createS3Adapter(config).stream(storageUri);
      return r.body ? { body: r.body, contentType: r.contentType } : null;
    }
    default:
      // subsonic-upstream is intentionally excluded — we never re-transcode a
      // proxied stream (matches the policy in endpoints/transcode.ts).
      return null;
  }
}

// ============================================================================
// GET /rest/stream
// ----------------------------------------------------------------------------
// Query params:
//   format             — target codec/container; 'raw' or 'auto' skips transcoding
//   maxBitRate         — kbps cap; triggers transcode when exceeded
//   timeOffset         — seconds; **accepted but not honoured** in v1 (the
//                        engine interface has no offset parameter).
//                        Response carries X-EdgeSonic-TimeOffset-Ignored:1
//                        so clients can fall back gracefully.
//  estimateContentLength — when 'true', emit a Content-Length header derived
//                        from duration_seconds × bit_rate × 125.
//
// If the engine is disabled or the picked profile is null → we serve the
// original instance instead of failing. The Subsonic spec calls this out as
// the correct behaviour ("ignored when the server doesn't support it").
// ============================================================================
export function resolveStreamRequest(
  rawFormat: string | null | undefined,
  rawMaxBitRate: string | null | undefined,
): { format: string; maxBitRate: number } {
  const requestedFormat = (rawFormat || "raw").trim().toLowerCase();
  // "auto" is a delivery policy, not a codec. Ignore a carried-over bitrate
  // cap too, otherwise a saved automatic preference can still request a transcode.
  if (!requestedFormat || requestedFormat === "auto") return { format: "raw", maxBitRate: 0 };
  return {
    format: requestedFormat,
    maxBitRate: parseInt(rawMaxBitRate || "0", 10) || 0,
  };
}

const streamHandler = async (c: Context) => {
  const id = c.req.query("id");
  const source = c.req.query("source") || undefined;
  const { format, maxBitRate } = resolveStreamRequest(
    c.req.query("format"),
    c.req.query("maxBitRate"),
  );
  const timeOffset = parseInt(c.req.query("timeOffset") || "0", 10) || 0;
  const estimateContentLength =
    (c.req.query("estimateContentLength") || "").toLowerCase() === "true";

  if (!id) return c.text(subsonicError(10, "Missing id parameter"), 400, { "Content-Type": "application/xml; charset=UTF-8" });
  const env = c.env as Env;

  const queries = createQueries(env.DB);
  // 兼容修复：worker pool 任务 payload 携带 song_instances.id (si- 前缀)
  // 而 Subsonic 标准 stream id = song_masters.id (sm- 前缀)。让 stream 端点宽容地
  // 接受 instance id：当 id 以 'si-' 开头时反查对应 master_id，再走标准路径。
  let resolvedId = id;
  if (id.startsWith("si-")) {
    const row = await env.DB.prepare(
      "SELECT master_id FROM song_instances WHERE id = ?"
    ).bind(id).first<{ master_id: string }>();
    if (row?.master_id) resolvedId = row.master_id;
  }
  const instances = await queries.getSongInstances(resolvedId, true);

  if (instances.length === 0) return c.text(subsonicError(70, "Song not found"), 404, { "Content-Type": "application/xml; charset=UTF-8" });

  let selected = selectSongSource(instances, source, env.INSTANCE_ID);
  if (!selected) {
    return c.text(subsonicError(70, "Song not available from requested source"), 404, { "Content-Type": "application/xml; charset=UTF-8" });
  }
  const selectedBySource = !!source;
  if (!selectedBySource) {
    for (const inst of instances) {
      if (format !== "raw" && inst.suffix === format) { selected = inst; break; }
      if (inst.suffix === selected.suffix && (inst.bit_rate || 0) > (selected.bit_rate || 0)) selected = inst;
      if (inst.suffix === "flac" && selected.suffix !== "flac") selected = inst;
      // eligible). This used to check source_id === 'local' which never matched
      // the actual R2 source_id 'r2-local', so R2 copies were never preferred.
      if (inst.storage_uri.startsWith("r2://") && !selected.storage_uri.startsWith("r2://")) selected = inst;
      if (maxBitRate > 0 && (inst.bit_rate || 0) <= maxBitRate && (selected.bit_rate || 0) > maxBitRate) selected = inst;
    }
  }

  // ---- Decide whether we need to transcode ---------------------------------
  // We transcode only when the chosen instance does not already satisfy the
  // request. format='raw' always skips. timeOffset alone does not trigger
  // transcoding (see findings.md decision 2 — we can't honour it anyway).
  const formatMismatch = format !== "raw" && selected.suffix !== format.toLowerCase();
  const bitRateMismatch = maxBitRate > 0 && (selected.bit_rate || 0) > maxBitRate;
  const needsTranscode = formatMismatch || bitRateMismatch;

  if (needsTranscode) {
    // Before we ask the engine to do work, check whether the browser pool
    // (or any future pre-bake job) has already produced a song_instances
    // row matching the profile the client wants. When it has, we just
    // serve that instance verbatim — no engine call, no waitUntil.
    const targetProfile = pickProfile(format, maxBitRate);
    if (targetProfile && !selectedBySource) {
      const queries2 = createQueries(env.DB);
      const cached = await queries2.findTranscodedInstance(selected.master_id, targetProfile.id);
      if (cached) {
        selected = cached;
        // Fall through to the byte-stream block below — the cached row's
        // storage_uri is r2://cache/transcoded/... so the r2 adapter handles
        // it directly, identical to serving an original.
      } else {
        const sourceIsLossy = ["mp3", "m4a", "aac", "ogg", "opus"].includes(selected.suffix.toLowerCase());
        const targetIsLossless = targetProfile.bitrate === 0;
        const sourceBitRate = selected.bit_rate || 0;
        const shouldTranscode = !sourceIsLossy
          || (!targetIsLossless && (sourceBitRate === 0 || sourceBitRate > targetProfile.bitrate));
        if (shouldTranscode) {
          // hand its workers a same-origin /rest/stream URL to fetch from (the
          // session cookie carries through). Synthesise once here so both
          // browser_pool and any future engine that wants a raw URL share it.
          const reqUrl = new URL(c.req.url);
          const origin = `${reqUrl.protocol}//${reqUrl.host}`;
          // ExecutionContext access throws in test contexts that didn't pass one;
          // we treat its absence as "no pre-bake plumbing available" so the
          // browser_pool path just falls back to raw without trying to enqueue.
          let executionCtx: ExecutionContext<unknown> | null = null;
          // Hono's c.executionCtx type and the global ExecutionContext<unknown> (newer
          // @cloudflare/workers-types) differ only by the phantom `tracing` prop; the
          // runtime object has waitUntil, so a type-only cast is safe here.
          try { executionCtx = c.executionCtx as unknown as ExecutionContext<unknown>; } catch { executionCtx = null; }
          const transcoded = await tryTranscodeStream(
            env,
            selected.storage_uri,
            format,
            maxBitRate,
            timeOffset,
            estimateContentLength ? selected : null,
            // browser_pool needs these to enqueue a pre-bake job + sign the
            // upload URL; ignored by sandbox/external.
            executionCtx ? { instanceId: id, executionCtx, origin } : undefined,
          );
          if (transcoded) return transcoded;
          // engine disabled / no matching profile / source open failed / engine
          // is browser_pool (async-only) → fall back to the original byte stream.
        }
      } // end else (no cached transcoded instance)
    } else if (!selectedBySource) {
      // pickProfile returned null → no profile in catalogue matches the
      // client's (format, maxBitRate). Same fallback as the browser pool: serve raw.
    }
  }

  // bump the LRU clock on cache hits so evictForRoom's "least recently
  // used" ordering reflects real play activity, not just cache-write time.
  // Fire-and-forget: no ExecutionContext (tests) just skips the refresh.
  if (selected.source_type === "cached") {
    try {
      const execCtx = c.executionCtx as unknown as ExecutionContext<unknown>;
      execCtx.waitUntil(
        env.DB.prepare("UPDATE song_instances SET last_accessed_at = ? WHERE id = ?")
          .bind(Math.floor(Date.now() / 1000), selected.id).run().then(() => {}),
      );
    } catch {
      // no ExecutionContext — LRU freshness degrades gracefully, not fatal
    }
  }

  const parsed = parseStorageUri(selected.storage_uri);
  const range = c.req.header("Range") || undefined;
  let result: StreamResult;

  try {
    const execCtx = c.executionCtx as unknown as ExecutionContext<unknown>;
    noteIaRead(env, (p) => execCtx.waitUntil(p), selected, range);
  } catch {
    // no ExecutionContext (tests): reads are not recorded
  }

  //
 // When the chosen instance is on a presign-capable scheme AND the request
  // is raw (no transcode), try to 302 the browser to a direct-fetch URL so
  // bytes bypass the Worker sub-request bandwidth pool. Each scheme has its
  // own global feature flag; the credential's stream_proxy_strategy further
  // gates which schemes a given client credential is allowed to 302 on.
  //
 // Decision matrix:
  //   scheme   | flag          | strategy allows scheme | → 302?
  //   r2       | enable_r2_presign='1' + secrets set | always|r2_only    | yes (native/API clients)
  //   r2       | browser session                         | *                | no (same-origin proxy)
  //   r2       | off / secrets missing               | *                 | no (proxy)
  //   r2       | on                                  | never|webdav_only | no (proxy)
  //   webdav   | enable_webdav_presign='1'           | always|webdav_only | yes
  //   webdav   | off                                 | *                 | no (proxy)
  //   webdav   | on                                  | never|r2_only     | no (proxy)
  //
 // url/subsonic schemes never presign. Transcode branch never presigns.
  // Falls through to in-Worker stream on any failure / disabled path.
  if (!needsTranscode) {
    // play of this master rides the r2:// fast path instead of the proxied
    // (bandwidth-pool-throttled) WebDAV stream. Fire-and-forget; dedupe and
    // rollback live in utils/hotcache.ts. Runs before the presign 302 so the
    // copy also happens for clients that get redirected.
    if (parsed.scheme === "webdav" || parsed.scheme === "s3") {
      // no flag check here anymore: hotCacheRemote internally resolves
      // the source's cache_tier and no-ops (after one D1 lookup, inside the
      // waitUntil) when it's 'off'. Moving the decision there means one
      // source can opt in without a server-wide switch.
      try {
        const { hotCacheRemote } = await import("../../utils/hotcache");
        hotCacheRemote(env, selected, c.executionCtx as unknown as ExecutionContext<unknown>);
      } catch {
        // no ExecutionContext (tests) / import failure → play proceeds uncached
      }
    }

    const strategy = (c.get("streamProxyStrategy") as string | undefined) || "always";
    // (user:password@host). Browsers block cross-origin redirects with
    // embedded userinfo (CORS policy: "Redirect location contains a username
    // and password, which is disallowed for cross-origin requests"), so the
    // WebDAV presign path is only safe for native Subsonic clients that
    // don't enforce that rule. Session auth = browser SPA → skip WebDAV
    // presign entirely; fall through to the in-Worker stream instead.
    const authMethod = (c.get("authMethod") as string | undefined) || "session";
    const isBrowserSession = authMethod === "session";

    if (parsed.scheme === "r2") {
      const presignOn = await getFeatureString(env, "enable_r2_presign", "0");
      const accessKeyId = env.R2_ACCESS_KEY_ID;
      const secretKey = env.R2_SECRET_ACCESS_KEY;
      const accountId = env.CF_ACCOUNT_ID;
      const schemeAllowed = strategy === "always" || strategy === "r2_only";
      // Re-enabled R2 presign 302 for browser sessions. The original
      // ban existed because the presigned URL signed the Range
      // header; the browser's own Range value 403'd, leaving only the ~1.2 MB
      // pre-buffer before playback died. r2presign.ts now signs `host` only,
      // so any Range the <audio> element sends is accepted by R2. COEP is
      // also switched to `credentialless` (cross_origin_isolation.ts), so R2's
      // no-CORP cross-origin response no longer gets blocked by the embedder
      // policy.
      if (presignOn === "1" && schemeAllowed && accessKeyId && secretKey && accountId) {
        const bucket = env.R2_BUCKET_NAME || "edgesonic-music";
        // Skip presigning when the cached live probe says R2 rejects the credential.
        let execCtx: { waitUntil?: (p: Promise<unknown>) => void } | undefined;
        try { execCtx = c.executionCtx as unknown as { waitUntil?: (p: Promise<unknown>) => void }; } catch { execCtx = undefined; }
        const credentialsHealthy = isR2PresignHealthy(
          { bucket, accessKeyId, secretAccessKey: secretKey, accountId },
          execCtx,
        );
        if (credentialsHealthy) try {
          const key = selected.storage_uri.substring("r2://".length);
          // The signature has to outlive the whole play. The browser follows
          // the 302 once and then sends its later Range requests straight to
          // the R2 URL, so a signature that expires mid-track 403s instead of
          // coming back here to be re-signed. Two playthroughs of the track,
          // floored at 10 minutes, absorbs pauses and repeated seeks.
          //
          // Only transcoded instances carry their own duration; originals —
          // which are what this branch presigns — leave it null, so the
          // master's duration is the fallback that keeps long tracks from
          // collapsing onto the floor.
          const trackSeconds = selected.duration
            || (await env.DB.prepare("SELECT duration FROM song_masters WHERE id = ?")
              .bind(resolvedId).first<{ duration: number | null }>())?.duration
            || 0;
          const ttlSec = Math.max(600, trackSeconds * 2);
          const presigned = await presignR2Get({
            bucket,
            key,
            accessKeyId,
            secretAccessKey: secretKey,
            accountId,
            ttlSec,
          });
          // Response.redirect() (immutable headers — the COI middleware
          // after-next stamps headers and 500s on immutable). Also stop the
          // COI/CORP stamping entirely on presign redirects: the browser
          // follows the 302 to a cross-origin R2 S3 host where EdgeSonic's
          // same-origin CORP would be wrong anyway.
          //
          // Cache the 302 so the browser's <audio> Range follow-ups (seek,
          // pre-buffer chunks) reuse the redirect and skip the Worker on
          // subsequent ranges. Without this, every Range request re-hit the
          // Worker to re-sign + 302, defeating the presign bandwidth saving.
          // The window is deliberately shorter than the signature above: a
          // redirect served at the very end of its freshness still carries a
          // URL with the rest of the signature's life left on it. The
          // presigned URL is host-only signed, so any Range the browser sends
          // to it will be accepted by R2.
          //
          // `private`, never `public`: the Location is itself an access
          // credential, and this URL carries no user identity. A shared cache
          // holding this 302 would hand a working presigned link to an
          // unauthenticated caller. Only the requesting browser may reuse it,
          // which is all the optimisation above ever needed.
          const r = c.redirect(presigned, 302);
          r.headers.set("Cross-Origin-Resource-Policy", "cross-origin");
          r.headers.set("Cache-Control", "private, max-age=300");
          return r;
        } catch {
          // signing failure → fall through to in-Worker stream
        }
      }
    } else if (parsed.scheme === "webdav") {
      // ============================================================================
      // SECURITY: WebDAV 302 redirect disabled by default (enable_webdav_presign = "0")
      // Reason: Direct WebDAV redirects expose credentials in the URL to clients,
      // proxies, logs, and browsers. Use Worker-mediated streaming instead, or
      // enable presigned URLs (requires safe server-side signing without embedding
      // credentials in the URL).
      // ============================================================================

      // Skip WebDAV presign for browser sessions — see isBrowserSession note above.
      if (isBrowserSession) {
        // fall through to in-Worker stream
      } else {
        // rejected by ExoPlayer/AVFoundation/okhttp-based Subsonic clients
        // too, not just browsers — external players got a 302 they couldn't
        // follow and reported "unable to load media". It also hands the
        // WebDAV credentials to every streaming client.
        // SECURITY: Presign disabled by default. To enable, set enable_webdav_presign=1
        // in feature_strings ONLY if you have a safe presign implementation that does not
        // embed credentials in the URL.
        const presignOn = await getFeatureString(env, "enable_webdav_presign", "0");
        const schemeAllowed = strategy === "always" || strategy === "webdav_only";
        if (presignOn === "1" && schemeAllowed) {
          try {
            const adapter = createWebDAVAdapter(env.DB, env);
            const presigned = await adapter.presign(selected.storage_uri, range);
            if (presigned) {
              const r = c.redirect(presigned.url, 302);
              r.headers.set("Cross-Origin-Resource-Policy", "cross-origin");
              return r;
            }
          } catch {
            // presign failure → fall through to in-Worker stream
          }
        }
      }
    }
  }

  switch (parsed.scheme) {
    case "r2":
      result = await createR2Adapter(env.MUSIC_BUCKET).stream(selected.storage_uri, range);
      break;
    case "url":
      result = await urlAdapter.stream(selected.storage_uri, range);
      break;
    case "webdav":
      result = await createWebDAVAdapter(env.DB, env).stream(selected.storage_uri, range);
      break;
    case "s3": {
      const { getS3Config } = await import("../../adapters/index");
      const { createS3Adapter } = await import("../../adapters/s3");
      const s3config = await getS3Config(env.DB, parsed.sourceId);
      if (!s3config) {
        return c.text(subsonicError(70, "S3 source not found or disabled"), 404, { "Content-Type": "application/xml; charset=UTF-8" });
      }
      result = await createS3Adapter(s3config).stream(selected.storage_uri, range);
      break;
    }
    case "subsonic": {
      if (!(await getFeature(env, "enable_subsonic_upstream"))) {
        return c.text(subsonicError(50, "Subsonic upstream sources are disabled"), 403, { "Content-Type": "application/xml; charset=UTF-8" });
      }
      const incomingChain = parseChain(c.req.query("esChain") || c.req.header("X-EdgeSonic-Chain"));
      result = await createSubsonicAdapter(env.DB, {
        instanceId: env.INSTANCE_ID,
        incomingChain,
      }, env).stream(selected.storage_uri, range);
      break;
    }
    default:
      return c.text(subsonicError(0, "Unsupported storage scheme"), 500, { "Content-Type": "application/xml; charset=UTF-8" });
  }

  if (!result.body || result.statusCode >= 400) {
    return c.body(null, result.statusCode as never);
  }

  const headers = new Headers();
  headers.set("Content-Type", normalizeStreamContentType(result.contentType, selected.suffix));
  if (result.contentLength) headers.set("Content-Length", String(result.contentLength));
  if (result.acceptRanges) headers.set("Accept-Ranges", "bytes");
  if (result.contentRange) headers.set("Content-Range", result.contentRange);

  // Raw bytes are cacheable by the requesting browser only. Transcoded output
  // takes the tryTranscodeStream path above and keeps its own no-store.
  const etag = instanceEtag(selected);
  applyPrivateCache(headers, AUDIO_MAX_AGE_SEC, etag);
  // Only a full response may 304 here; a range request needs its own bytes.
  if (result.statusCode === 200 && etagMatches(c, etag)) {
    // 304 must not carry body-descriptor headers (Content-Length / Content-
    // Range / Content-Type). See download.ts for the same rationale.
    const notModified = new Headers();
    notModified.set("Cache-Control", headers.get("Cache-Control") || `private, max-age=${AUDIO_MAX_AGE_SEC}`);
    notModified.set("ETag", etag);
    notModified.set("Accept-Ranges", "bytes");
    return new Response(null, { status: 304, headers: notModified });
  }

  return new Response(result.body, { status: result.statusCode, headers });
};


function normalizeStreamContentType(contentType: string, suffix?: string | null): string {
  const lower = contentType.split(";", 1)[0].trim().toLowerCase();
  if (lower && lower !== "application/octet-stream") return contentType;
  switch ((suffix || "").toLowerCase()) {
    case "flac": return "audio/flac";
    case "mp3": return "audio/mpeg";
    case "m4a": return "audio/mp4";
    case "aac": return "audio/aac";
    case "ogg": return "audio/ogg";
    case "opus": return "audio/opus";
    case "wav": return "audio/wav";
    default: return contentType;
  }
}

// Helper for the transcode branch above. Returns a Response on success, null
// on any fallback signal (engine disabled / unsupported profile / open fail).
async function tryTranscodeStream(
  env: Env,
  storageUri: string,
  format: string,
  maxBitRate: number,
  timeOffset: number,
  // Pass the instance only when the caller asked for Content-Length estimation
  // — keeps the calc opt-in and avoids broadcasting bit_rate noise.
  estimateInstance: { bit_rate: number | null; duration: number | null } | null,
  // (browser_pool). When provided, an unsupported engine call falls back to
  // a queued pre-bake instead of straight raw.
  ctx?: { instanceId: string; executionCtx: ExecutionContext<unknown>; origin: string },
): Promise<Response | null> {
  const profile = pickProfile(format, maxBitRate);
  if (!profile) return null;

  const built = await buildTranscodeEngine(env);
  if (!built) return null;

  // return null so the caller serves raw. The next identical request will
  // see the pre-baked instance once song_instances registration lands.
  if (built.kind === "browser_pool" && built.engine instanceof BrowserPoolEngine && ctx) {
    const engine = built.engine;
    ctx.executionCtx.waitUntil((async () => {
      try {
        const sourceUri = `${ctx.origin}/rest/stream?id=${encodeURIComponent(ctx.instanceId)}&format=raw`;
        // The engine sequences insert → patch upload URL → wake the pool, so
        // a pushed task always carries a usable upload target. This path runs
        // on ordinary playback, so it is the one that would hit the race most.
        await engine.enqueueTranscodeTask(
          sourceUri, ctx.instanceId, profile,
          async (id) => {
            const token = await signUploadToken(env, id);
            return `${ctx.origin}/edgesonic/work/upload?id=${encodeURIComponent(id)}&token=${encodeURIComponent(token)}`;
          },
        );
      } catch {
        // pre-bake failure is non-fatal — the request still falls back to raw
      }
    })());
    return null;
  }

  const source = await openSourceForTranscode(env, storageUri);
  if (!source) return null;

  const input: TranscodeInput = { body: source.body, contentType: source.contentType, jobKey: storageUri };
  let out;
  try {
    out = await built.engine.transcode(input, profile);
  } catch {
    return null; // any engine failure → upstream caller falls back to raw
  }

  const headers = new Headers();
  headers.set("Content-Type", out.contentType);
  headers.set("Cache-Control", "no-store");
  headers.set("X-EdgeSonic-Engine", built.kind);
  headers.set("X-EdgeSonic-Transcoded", "1");
  headers.set("X-EdgeSonic-Profile", profile.id);

  if (timeOffset > 0) {
    // See findings.md decision 2. We accept the param so clients don't error
    // out, but the engine started the stream at t=0. The header lets advanced
    // clients log the discrepancy.
    headers.set("X-EdgeSonic-TimeOffset-Ignored", "1");
  }

  if (estimateInstance && (estimateInstance.duration || 0) > 0) {
    // kbps → bytes/sec is *1000/8 = *125. Use the *target* bitrate (the one
    // we're transcoding to) when known, otherwise fall back to the source
    // instance bitrate. Lossless flac (bitrate=0) skips the estimate.
    const bps = profile.bitrate > 0
      ? profile.bitrate * 125
      : (estimateInstance.bit_rate || 0) * 125;
    const estimated = Math.max(0, Math.floor((estimateInstance.duration || 0) * bps));
    if (estimated > 0) headers.set("Content-Length", String(estimated));
  }

  return new Response(out.body, { status: 200, headers });
}

// ============================================================================
// GET /rest/getCoverArt
// ----------------------------------------------------------------------------
// Query param:
//  size — numeric pixel hint (64 / 96 / 128 / 192 / 256 / 384 / 512). When
//        present and allowed, the cached R2 key becomes covers/<id>_s<size>
//        so different size requests stay separate in client caches. The
//        server does **not** actually resize the image — the underlying
//        bytes are the original.
// ============================================================================
const getCoverArtHandler = async (c: Context) => {
  const id = c.req.query("id");
  if (!id) return c.body(null, 400 as never);

  const prefix = id.substring(0, 3);
  const entityId = id.substring(3);
  const queries = createQueries((c.env as Env).DB);
  const env = c.env as Env;

  const size = parseCoverSize(c.req.query("size"));

  let coverKey: string | null = null;
  if (prefix === "al-" || (prefix !== "ar-" && prefix !== "pl-" && prefix !== "pc-")) {
    // Clients pass whatever id they have: an album id (with or without the
    // "al-" prefix scan-era ids already carry), or a song id — Subsonic servers
    // conventionally answer either, resolving a song to its album's artwork.
    let albumId = prefix === "al-" ? entityId : id;
    let requestedSongId: string | null = null;
    let album = await queries.getAlbum(albumId);
    if (!album && prefix === "al-") { albumId = id; album = await queries.getAlbum(albumId); }
    if (!album) {
      const songId = prefix === "al-" ? entityId : id;
      const song = await env.DB
        .prepare(`SELECT album_id, cover_r2_key FROM ${VISIBLE_SONGS} WHERE id = ?`)
        .bind(songId)
        .first<{ album_id: string; cover_r2_key: string | null }>();
      if (song) {
        // A track can carry its own artwork — compilations and singles
        // collected into one album. Prefer it, extracting on first request,
        // and fall through to the album's picture when the file has none.
        coverKey = song.cover_r2_key ?? null;
        if (!coverKey) {
          const { resolveSongCover } = await import("../../utils/covers");
          try { coverKey = await resolveSongCover(env, songId); } catch { coverKey = null; }
        }
        requestedSongId = songId;
        albumId = song.album_id;
        album = await queries.getAlbum(albumId);
      }
    }
    if (!coverKey && !album) return c.body(null, 404 as never);
    coverKey = coverKey ?? album!.cover_r2_key ?? null;
    if (!coverKey) {
      const { resolveAlbumCover } = await import("../../utils/covers");
      try {
        coverKey = await resolveAlbumCover(env, albumId, requestedSongId);
      } catch {
        coverKey = null; // source unreachable → behave as "no cover"
      }
    }
  } else if (prefix === "ar-") {
    const artist = await queries.getArtist(entityId);
    coverKey = artist?.image_r2_key ?? null;
  } else if (prefix === "pl-") {
    // Playlists and podcast channels advertise their own coverArt ids; without
    // these branches every such request fell through to a 404.
    const row = await env.DB.prepare("SELECT cover_r2_key FROM playlists WHERE id = ?")
      .bind(entityId).first<{ cover_r2_key: string | null }>();
    coverKey = row?.cover_r2_key ?? null;
  } else if (prefix === "pc-") {
    const row = await env.DB.prepare("SELECT image_url FROM podcast_channels WHERE id = ?")
      .bind(entityId).first<{ image_url: string | null }>();
    if (!row?.image_url) return c.body(null, 404 as never);
    // Channel art lives on the publisher's server; mirror it into R2 on first
    // request so later hits are served locally like every other cover.
    const mirrored = `covers/pc-${entityId}`;
    const existing = await env.MUSIC_BUCKET.head(mirrored);
    if (existing) {
      coverKey = mirrored;
    } else {
      try {
        const upstream = await fetch(row.image_url);
        if (!upstream.ok) return c.body(null, 404 as never);
        const bytes = new Uint8Array(await upstream.arrayBuffer());
        await env.MUSIC_BUCKET.put(mirrored, bytes, {
          httpMetadata: { contentType: resolveImageMime(upstream.headers.get("Content-Type"), bytes) },
        });
        coverKey = mirrored;
      } catch {
        return c.body(null, 404 as never);
      }
    }
  }

  if (!coverKey) return c.body(null, 404 as never);

  // ---- size handling: real thumbnail via Cloudflare Images ----------------
  // Serve the negotiated (cover, size, format) from R2; a cold slot is
  // transformed once and cached. Vary:Accept keeps per-format responses
  // correct; the ETag is stable per slot so an immutable cache never
  // revalidates within the max-age window.
  if (size) {
    const fmt = negotiateCoverFormat(c.req.header("Accept"));
    const sizedKey = `${coverKey}_s${size}.${fmt.ext}`;
    const etag = `"${sizedKey}"`;
    if (etagMatches(c, etag)) {
      const nm = new Headers();
      applyPrivateCache(nm, COVER_MAX_AGE_SEC, etag, true);
      nm.set("Vary", "Accept");
      return new Response(null, { status: 304, headers: nm });
    }

    const cached = await env.MUSIC_BUCKET.get(sizedKey);
    if (cached) {
      const headers = new Headers();
      headers.set("Content-Type", fmt.mime);
      headers.set("Vary", "Accept");
      headers.set("X-EdgeSonic-Cover-Size", String(size));
      headers.set("X-EdgeSonic-Cover-Cache", "hit");
      applyPrivateCache(headers, COVER_MAX_AGE_SEC, etag, true);
      return new Response(cached.body, { headers });
    }

    const original = await env.MUSIC_BUCKET.get(coverKey);
    if (!original) return c.body(null, 404 as never);
    try {
      const result = await env.IMAGES
        .input(original.body)
        .transform({ width: size, height: size, fit: "scale-down" })
        .output({ format: fmt.mime, quality: 80 });
      const buf = new Uint8Array(await result.response().arrayBuffer());
      const contentType = result.contentType() || fmt.mime;
      await env.MUSIC_BUCKET.put(sizedKey, buf, { httpMetadata: { contentType } });
      const headers = new Headers();
      headers.set("Content-Type", contentType);
      headers.set("Vary", "Accept");
      headers.set("X-EdgeSonic-Cover-Size", String(size));
      headers.set("X-EdgeSonic-Cover-Cache", "miss");
      applyPrivateCache(headers, COVER_MAX_AGE_SEC, etag, true);
      return new Response(buf, { headers });
    } catch {
      // Transformations disabled/unsupported input: serve the original bytes
      // uncached rather than 500 or poisoning the sized slot with a full copy.
      const fallback = await env.MUSIC_BUCKET.get(coverKey);
      if (!fallback) return c.body(null, 404 as never);
      const headers = new Headers();
      fallback.writeHttpMetadata(headers);
      headers.set("X-EdgeSonic-Cover-Cache", "bypass");
      applyPrivateCache(headers, COVER_MAX_AGE_SEC, fallback.httpEtag);
      return new Response(fallback.body, { headers });
    }
  }

  // ---- legacy path (no size) ----------------------------------------------
  const object = await env.MUSIC_BUCKET.get(coverKey);
  if (!object) return c.body(null, 404 as never);

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  applyPrivateCache(headers, COVER_MAX_AGE_SEC, object.httpEtag);
  if (etagMatches(c, object.httpEtag)) {
    const nm = new Headers();
    nm.set("Cache-Control", headers.get("Cache-Control") || `private, max-age=${COVER_MAX_AGE_SEC}`);
    nm.set("ETag", object.httpEtag);
    return new Response(null, { status: 304, headers: nm });
  }
  // The artwork itself decides the media type. A stored value can be absent,
  // bogus ("PNG", "-->"), or plausible but wrong — a PNG saved as image/jpeg
  // because the tag said so — and clients that trust the header then fail to
  // decode it. The sized path above re-encodes, so only this one is affected.
  const stored = headers.get("Content-Type");
  const bytes = new Uint8Array(await object.arrayBuffer());
  const actual = resolveImageMime(stored, bytes);
  if (actual !== stored) {
    headers.set("Content-Type", actual);
    // Correct the stored copy once so later reads need no re-typing.
    c.executionCtx?.waitUntil?.(
      env.MUSIC_BUCKET.put(coverKey, bytes, { httpMetadata: { contentType: actual } })
        .then(() => undefined)
        .catch(() => undefined),
    );
  }
  return new Response(bytes, { headers });
};

// ============================================================================
// Route registration — Subsonic clients hit both /rest/<name> and the legacy
// `.view` suffix; both GET and POST are valid per spec.
// ============================================================================
function register(path: string, handler: (c: Context) => Promise<Response> | Response) {
  for (const p of [`/${path}`, `/${path}.view`]) {
    mediaRoutes.get(p, handler);
    mediaRoutes.post(p, handler);
  }
}

register("stream", streamHandler);
for (const path of ["/streamFile", "/streamFile.view"]) {
  mediaRoutes.get(path, permissionMiddleware("download"), (c) => streamStoredFile(c.env as Env, {
    source: c.req.query("source"),
    path: c.req.query("path"),
    range: c.req.header("Range"),
  }));
}
register("getCoverArt", getCoverArtHandler);
