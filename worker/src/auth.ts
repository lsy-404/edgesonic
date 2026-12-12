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
import { mcpPrincipal } from "./mcp/context";
import { isMcpOperationAllowed } from "./mcp/operations";
import { createMiddleware } from "hono/factory";
import { pbkdf2 } from "@noble/hashes/pbkdf2.js";
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import { rateLimitDeviceId } from "./middleware/rate_limit";
import { md5 } from "./utils/md5";
import { getServerRelayPolicy, parseChain } from "./utils/features";
import { hasPermission } from "./utils/permissions";
import { resolveActivation, clampExpiryToActivation, clampTtlToActivation, isGuestAccessEnabled, type ActivationState } from "./utils/activation";
import { ensureSubsonicMasterPasswordNoticeColumn } from "./utils/schema_patch";
import { resolveSsoPolicy } from "./utils/ssoPolicy";
import { authorizeServiceAccess } from "./utils/accessAuthority";
import { SERVER_TYPE, SERVER_VERSION } from "./utils/xml";
import { isStudioRelayRoute, studioRelayContext } from "./studio/relay";
import type { User } from "./types/entities";

export type AuthMethod = "session" | "subsonic_cred" | "apikey" | "guest";

export const SESSION_COOKIE = "edgesonic_session";
export const SESSION_TTL_SEC = 7 * 24 * 60 * 60; // 7 days
export const SESSION_RENEW_THRESHOLD_SEC = 3 * 24 * 60 * 60; // renew when < 3 days left
export const GUEST_USERNAME = "guest";

function parseSessionCookie(cookieHeader: string): string | null {
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === SESSION_COOKIE && v) return v;
  }
  return null;
}

// Shared with the login route so both login and the authMiddleware emit
// identical cookie attributes. Workers terminate TLS in production; the
// Secure flag is appended by the caller when the request arrived over HTTPS.
export function buildSessionCookieHeader(token: string, maxAgeSec: number): string {
  return [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    `Max-Age=${maxAgeSec}`,
    "HttpOnly",
    "SameSite=Lax",
  ].join("; ");
}

// Cookie-based session lookup used by the authMiddleware when the request
// arrives without Subsonic signed params (the SPA's same-origin fetches
// after the httpOnly-cookie login; see /edgesonic/auth/login). Returns the
// same shape as findSubsonicCredentialByPassword so the caller can drop the
// result straight into the authMethod === "session" path.
async function findSessionByCookie(
  db: D1Database,
  cookieToken: string,
): Promise<{
  credential: string;
  id: string;
  kind: "session";
  authSource: "local" | "sso";
  streamProxyStrategy: string;
  username: string;
  expiresAt: number;
  user: User;
} | null> {
  const row = await db
    .prepare(`SELECT
      sessions.id AS session_id,
      sessions.token AS session_token,
      sessions.username AS session_username,
      sessions.auth_source AS session_auth_source,
      sessions.expires_at AS session_expires_at,
      users.*
    FROM sessions
    JOIN users ON users.username = sessions.username
    WHERE sessions.token = ? AND sessions.expires_at > ?`)
    .bind(cookieToken, Math.floor(Date.now() / 1000))
    .first<Record<string, unknown> & {
      session_id: string;
      session_token: string;
      session_username: string;
      session_auth_source: "local" | "sso";
      session_expires_at: number;
    }>();
  if (!row) return null;
  const userFields = Object.fromEntries(
    Object.entries(row).filter(([key]) => !key.startsWith("session_")),
  );
  return {
    credential: row.session_token,
    id: row.session_id,
    kind: "session",
    authSource: row.session_auth_source === "sso" ? "sso" : "local",
    streamProxyStrategy: "always",
    username: row.session_username,
    expiresAt: row.session_expires_at,
    user: {
      ...userFields,
      password: (row.master_password ?? row.password) as string,
    } as unknown as User,
  };
}

// ============================================================================
// Path Classification
// ============================================================================

//   /rest/*     Subsonic protocol → existing token+salt / apikey / guestToken
//   /tag/*       Tag management   → web session ONLY
//   /storage/* Storage management → web session ONLY
//  /edgesonic/* EdgeSonic private → web session ONLY (login path skips auth)
// The non-rest buckets uniformly require authMethod === "session" so a leaked
// subsonic_credentials / apiKey cannot reach management surfaces.

const NO_AUTH_PATHS = new Set([
  // clients can use /rest/ping to verify credentials. Most Subsonic servers
  // (including the reference music-tag-web instance) require auth on ping;
  // clients that ping without credentials to test connectivity will get a
  // 401 error code, which is the expected behaviour. Only the OpenSubsonic
  // extension probe stays public (clients check it before authenticating).
  "/rest/getOpenSubsonicExtensions",
  "/rest/getOpenSubsonicExtensions.view",
  // for every other request, so it has to live outside the auth filter.
  "/edgesonic/auth/login",
  "/edgesonic/auth/logout",
  "/edgesonic/auth/sso/start",
  "/edgesonic/auth/sso/callback",
  "/edgesonic/auth/sso/device/start",
  "/edgesonic/auth/sso/device/poll",
  "/edgesonic/auth/sso/logout",
  "/edgesonic/auth/sso/logout-complete",
  "/edgesonic/auth/sso/refresh",
  "/edgesonic/auth/guest",
  "/edgesonic/auth/demo-login",
  // build version and isolate start time (non-sensitive); the SPA polls it
  // every 5 minutes including AFTER the session has expired so the "refresh
  // me" banner still appears on stale tabs.
  "/edgesonic/version",
]);

const GUEST_ALLOWED_PATHS = new Set([
  "/rest/stream",
  "/rest/getCoverArt",
  "/rest/getArtists",
  "/rest/getArtist",
  "/rest/getAlbum",
  "/rest/getSong",
  "/rest/getIndexes",
  "/rest/getMusicFolders",
  "/rest/getGenres",
  "/rest/getSongsByGenre",
  "/rest/getAlbumList2",
  "/rest/search3",
  // clients to call. External fetch fallback only writes to D1, never to files.
  "/rest/getLyrics",
  "/rest/getLyricsBySongId",
  "/edgesonic/auth/me",
]);

// Inside /rest/* there are still a handful of endpoints that must reject
// non-session credentials (changePassword, share/podcast/radio CUD, download).
// Everything else management-shaped now lives outside /rest/* so the prefix
// check handles it implicitly.
// Paths an inactive (activation expired/disabled) session may always reach:
// the activation surface itself plus identity/logout (logout is NO_AUTH).
const INACTIVE_ALLOWED_PATHS = new Set([
  "/edgesonic/activation/me",
  "/edgesonic/activation/redeem",
  "/edgesonic/auth/me",
]);

// When the guest account is enabled, an inactive session additionally keeps
// guest-grade browsing plus read-only access to its own data.
const INACTIVE_ALLOWED_REST_PATHS = new Set([
  ...GUEST_ALLOWED_PATHS,
  "/rest/ping",
  "/rest/getPlaylists",
  "/rest/getPlaylist",
  "/rest/getStarred",
  "/rest/getStarred2",
  "/rest/getUser",
  "/rest/getBookmarks",
  "/rest/getPlayQueue",
  "/rest/getShares",
]);

const REST_SESSION_ONLY_PATHS = new Set([
  "/rest/changePassword",
  "/rest/changePassword.view",
  // download (R2/WebDAV-backed binary, large bandwidth potential)
  "/rest/download",
  "/rest/createShare",
  "/rest/createShare.view",
  "/rest/updateShare",
  "/rest/updateShare.view",
  "/rest/deleteShare",
  "/rest/deleteShare.view",
  "/rest/createInternetRadioStation",
  "/rest/createInternetRadioStation.view",
  "/rest/updateInternetRadioStation",
  "/rest/updateInternetRadioStation.view",
  "/rest/deleteInternetRadioStation",
  "/rest/deleteInternetRadioStation.view",
  "/rest/createPodcastChannel",
  "/rest/createPodcastChannel.view",
  "/rest/deletePodcastChannel",
  "/rest/deletePodcastChannel.view",
  "/rest/deletePodcastEpisode",
  "/rest/deletePodcastEpisode.view",
  "/rest/refreshPodcasts",
  "/rest/refreshPodcasts.view",
  "/rest/downloadPodcastEpisode",
  "/rest/downloadPodcastEpisode.view",
]);

// ============================================================================
// SHA-256 Hash (for master password verification)
// ============================================================================
export async function sha256(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const WEB_PASSWORD_KDF = "pbkdf2-sha256";
const WEB_PASSWORD_ITERATIONS = 210_000;

function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += String.fromCharCode(byte);
  return btoa(out);
}

function base64ToBytes(value: string): Uint8Array | null {
  try {
    const raw = atob(value);
    return Uint8Array.from(raw, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let different = 0;
  for (let i = 0; i < a.length; i++) different |= a[i] ^ b[i];
  return different === 0;
}

function deriveWebPassword(password: string, salt: Uint8Array, iterations: number): Uint8Array {
  return pbkdf2(nobleSha256, new TextEncoder().encode(password), salt, { c: iterations, dkLen: 32 });
}

export async function hashWebPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const digest = deriveWebPassword(password, salt, WEB_PASSWORD_ITERATIONS);
  return `${WEB_PASSWORD_KDF}$${WEB_PASSWORD_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(digest)}`;
}

export async function verifyWebPassword(password: string, stored: string): Promise<{ valid: boolean; legacy: boolean }> {
  const [scheme, iterationsRaw, saltRaw, digestRaw, ...extra] = stored.split("$");
  if (scheme !== WEB_PASSWORD_KDF || extra.length !== 0) {
    return { valid: (await sha256(password)) === stored, legacy: true };
  }
  const iterations = Number(iterationsRaw);
  const salt = base64ToBytes(saltRaw || "");
  const digest = base64ToBytes(digestRaw || "");
  if (!Number.isInteger(iterations) || iterations < 100_000 || iterations > 1_000_000 || !salt || !digest || digest.length !== 32) {
    return { valid: false, legacy: false };
  }
  const derived = deriveWebPassword(password, salt, iterations);
  return { valid: equalBytes(derived, digest), legacy: false };
}

// ============================================================================
// Subsonic Credential Lookup (token/salt auth)
// ============================================================================
// Only checks subsonic_credentials. Session tokens cannot be used as password
// or salt in any form. Sessions must use HTTP-only cookie authentication.
// Credential authenticity is checked before ACCESS decides current admission.
// A lapsed activation expiry is still rejected later when ACCESS is absent.
async function liveCredentials(
  db: D1Database,
  username: string,
): Promise<{ results: Array<{ id: string; password: string; stream_proxy_strategy: string | null; last_used: number | null }> }> {
  return await db.prepare(
    "SELECT id, password, stream_proxy_strategy, last_used FROM subsonic_credentials WHERE username = ?",
  ).bind(username).all<{ id: string; password: string; stream_proxy_strategy: string | null; last_used: number | null }>();
}

async function markCredentialUsed(db: D1Database, username: string, password: string, lastUsed: number | null): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const cutoff = now - 60;
  if (lastUsed !== null && lastUsed >= cutoff) return;
  await db.prepare(
    "UPDATE subsonic_credentials SET last_used = ? WHERE username = ? AND password = ? AND (last_used IS NULL OR last_used < ?)",
  ).bind(now, username, password, cutoff).run();
}

async function findSubsonicCredential(
  db: D1Database,
  username: string,
  token: string,
  salt: string,
): Promise<{ credential: string; id: string; kind: "subsonic_cred"; streamProxyStrategy: string } | null> {
  const creds = await liveCredentials(db, username);

  for (const cred of creds.results) {
    if (md5(cred.password + salt) === token) {
      await markCredentialUsed(db, username, cred.password, cred.last_used);
      const strat = cred.stream_proxy_strategy;
      const strategy = (strat === "always" || strat === "never" || strat === "r2_only" || strat === "webdav_only")
        ? strat
        : "always";
      return { credential: cred.password, id: cred.id, kind: "subsonic_cred", streamProxyStrategy: strategy };
    }
  }

  return null;
}

async function renewSessionIfNeeded(db: D1Database, token: string, expiresAt: number, activation?: ActivationState, accessExpiresAt?: number | null): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const shouldRenew = expiresAt < now + SESSION_RENEW_THRESHOLD_SEC;
  const mustClamp = typeof accessExpiresAt === "number" && expiresAt > accessExpiresAt;
  if (!shouldRenew && !mustClamp) return;
  // Keep the sliding window within whichever current authority expires first.
  let renewed = activation
    ? clampExpiryToActivation(activation, now + SESSION_TTL_SEC)
    : now + SESSION_TTL_SEC;
  if (typeof accessExpiresAt === "number") renewed = Math.min(renewed, accessExpiresAt);
  if (renewed <= expiresAt && !mustClamp) return;
  await db
    .prepare("UPDATE sessions SET expires_at = ? WHERE token = ? AND expires_at > ? AND (expires_at < ? OR (? IS NOT NULL AND expires_at > ?))")
    .bind(renewed, token, now, now + SESSION_RENEW_THRESHOLD_SEC, accessExpiresAt ?? null, accessExpiresAt ?? null)
    .run();
}

function decodeSubsonicPassword(rawPassword: string): string {
  if (!rawPassword.startsWith("enc:")) return rawPassword;

  const hex = rawPassword.substring(4);
  if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length % 2 !== 0) return rawPassword;

  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.substring(i * 2, i * 2 + 2), 16);
  }
  return new TextDecoder().decode(bytes);
}

// Only check subsonic_credentials table. Session-based authentication must use
// the HTTP-only session cookie, not Subsonic password parameters.
async function findSubsonicCredentialByPassword(
  db: D1Database,
  username: string,
  password: string,
): Promise<{ credential: string; id: string; kind: "subsonic_cred"; streamProxyStrategy: string } | null> {
  const creds = await liveCredentials(db, username);
  for (const cred of creds.results) {
    if (cred.password === password) {
      await markCredentialUsed(db, username, cred.password, cred.last_used);
      const strat = cred.stream_proxy_strategy;
      const strategy = (strat === "always" || strat === "never" || strat === "r2_only" || strat === "webdav_only")
        ? strat
        : "always";
      return { credential: cred.password, id: cred.id, kind: "subsonic_cred", streamProxyStrategy: strategy };
    }
  }

  return null;
}

// ============================================================================
// User Lookup (by username)
// ============================================================================
export async function lookupUser(db: D1Database, username: string): Promise<User | null> {
  // SELECT * so optional columns (activation_status / activated_until) come
  // along when present and simply stay undefined on a not-yet-migrated
  // database — no per-request schema self-heal needed on this hot path.
  const row = await db
    .prepare("SELECT * FROM users WHERE username = ?")
    .bind(username)
    .first<Record<string, unknown>>();
  if (!row) return null;
  return {
    ...row,
    password: (row.master_password ?? row.password) as string,
  } as unknown as User;
}

// /edgesonic/auth/login path lives next to the rest of the auth-management
// endpoints. The middleware below still has to skip the new path.

// ============================================================================
// Main Auth Middleware (Subsonic API)
// ============================================================================
export const authMiddleware = createMiddleware<{
  Bindings: Env;
  Variables: { user: User; authMethod: AuthMethod; authSource?: "cookie" | "query" | "relay"; sessionAuthSource?: "local" | "sso"; streamProxyStrategy?: string; rateLimitDeviceId?: string; sessionId?: string };
}>(async (c, next) => {
  const path = new URL(c.req.url).pathname;

  // client; returning a Subsonic XML error body there breaks the SPA's
  // JSON.parse with "Unexpected token '<'". Format the error per request
  // path: XML for /rest/*, JSON for the management buckets. Mirrors the same
  // policy already used by permissionMiddleware below.
  const isMgmt = path.startsWith("/edgesonic/") || path.startsWith("/tag/") || path.startsWith("/storage/");
  // BEFORE this auth middleware in index.ts) converts to JSON when the
  // client sends f=json, keeping a single XML→JSON conversion point.
  const authFail = (code: number, message: string, status: 401 | 403 | 503) =>
    isMgmt
      ? c.json({ ok: false, error: message }, status)
      : c.text(subsonicError(code, message), status, {
          "Content-Type": "application/xml; charset=UTF-8",
        });

  const mcp = mcpPrincipal(c.env);
  if (mcp) {
    if (!isMcpOperationAllowed(c.req.method, path, mcp.scopes)) return authFail(50, "Operation not allowed for MCP", 403);
    c.set("user", mcp.user);
    c.set("authMethod", "session");
    c.set("streamProxyStrategy", "never");
    c.set("rateLimitDeviceId", await rateLimitDeviceId("mcp", mcp.user.username));
    return next();
  }
  // --- Studio gateway relay (studio/gateway.ts) ---
  // Only a service-binding call can reach this: the gateway already mapped
  // the subject to an enabled, activated SSO user and dispatches with a
  // per-call env copy carrying the relay symbol. It acts as that user's SSO
  // session, limited to the relay allowlist. Chain headers were stripped by
  // the gateway and are ignored here. streamProxyStrategy "never" keeps
  // /rest/stream on the in-Worker byte path instead of a presigned 302.
  const relay = studioRelayContext(c.env);
  if (relay) {
    if (!isStudioRelayRoute(c.req.method, path)) {
      return authFail(50, "Operation not allowed for relay", 403);
    }
    c.set("user", relay.user);
    c.set("authMethod", "session");
    c.set("authSource", "relay");
    c.set("sessionAuthSource", "sso");
    c.set("streamProxyStrategy", "never");
    c.set("rateLimitDeviceId", await rateLimitDeviceId("relay", relay.subject));
    return next();
  }

  // --- Anti-loop proxy chain guard (DESIGN.md §3.2) ---
  // Another EdgeSonic proxying us appends its INSTANCE_ID to esChain. The
  // chain guard only ever fires on /rest/* (proxied Subsonic calls), so we
  // keep the XML shape there; a management path would never carry esChain.
  // OpenSubsonic #254: the standard X-OpenSubsonic-Path header carries the
  // same comma-separated UUID chain as our proprietary esChain / X-EdgeSonic-Chain
  // (both use INSTANCE_ID as the server_uuid), so we accept any of the three.
  const chain = parseChain(
    c.req.query("esChain") || c.req.header("X-EdgeSonic-Chain") || c.req.header("X-OpenSubsonic-Path"),
  );
  if (chain.length > 0) {
    const xmlHeaders = { "Content-Type": "application/xml; charset=UTF-8" };
    if (chain.includes(c.env.INSTANCE_ID)) {
      // Our own server_uuid already in the path → routing loop; abort per #254.
      return c.text(subsonicError(50, "Loop detected"), 403, xmlHeaders);
    }
    const maxDepth = parseInt(c.env.MAX_PROXY_DEPTH || "3", 10);
    if (chain.length > maxDepth) {
      return c.text(subsonicError(50, "Proxy chain too deep"), 403, xmlHeaders);
    }
    // Honour the declarative relay policy: a `deny` server refuses S2S relay.
    // Default derives from allow_being_proxied, so existing deployments are
    // unchanged (proxied-off ⇒ deny ⇒ rejected here).
    if ((await getServerRelayPolicy(c.env)) === "deny") {
      return c.text(subsonicError(50, "S2S relay denied (server_relay_policy=deny)"), 403, xmlHeaders);
    }
  }

  if (NO_AUTH_PATHS.has(path)) {
    return next();
  }

  const ssoPolicy = resolveSsoPolicy(c.env, c.req.url);
  if (ssoPolicy.failClosed) {
    return authFail(0, "Authentication is unavailable because SSO is not configured correctly", 503);
  }

  const q = c.req.query();
  let username = q.u;
  const token = q.t;
  const salt = q.s;
  const apiKey = q.apiKey;
  const guestToken = q.guestToken;
  const db = c.env.DB;

  // apiKeyAuthentication (OpenSubsonic extension): the key IS the
  // credential — api_keys.api_key is the D1 primary key, so it already
  // identifies exactly one account. Per spec a client using this extension
  // may omit `u` entirely; look the row up before the "Missing username"
  // check so that path works. A caller who sends `u` alongside `apiKey`
  // still gets cross-checked below (can't ride someone else's key under a
  // different claimed username).
  let apiKeyRow: { username: string } | null = null;
  if (apiKey) {
    apiKeyRow = await db
      .prepare("SELECT username FROM api_keys WHERE api_key = ?")
      .bind(apiKey)
      .first<{ username: string }>();
    if (apiKeyRow && !username) username = apiKeyRow.username;
  }

  // HttpOnly-cookie SPA session: the cookie carries the session token
  // after /edgesonic/auth/login. SPA fetches arrive either with no `u`
  // (preferred) or with `u` matching the cookie's owner (legacy). Third-party
  // Subsonic clients never carry our cookie, so this branch only costs a
  // D1 round-trip for requests that actually came from the SPA — and it's
  // skipped entirely when an apiKey path is in play.
  const cookieToken = parseSessionCookie(c.req.header("Cookie") || "");
  let cookieSession: Awaited<ReturnType<typeof findSessionByCookie>> = null;
  let cookieUsername: string | null = null;
  if (cookieToken && !apiKey) {
    cookieSession = await findSessionByCookie(db, cookieToken);
    if (cookieSession) {
      cookieUsername = cookieSession.username;
      // Only fill username from the cookie when the request didn't claim
      // one already; the cross-user mismatch case is rejected below in the
      // auth-method chain (cookieSession && cookieUsername !== username
      // falls through to auth-fail).
      if (!username && cookieUsername) username = cookieUsername;
    }
  }

  if (!username) {
    return authFail(40, "Missing username", 401);
  }

  const user = cookieSession && cookieUsername === username
    ? cookieSession.user
    : await lookupUser(db, username);
  if (!user || !user.enabled) {
    return authFail(40, "Wrong username or password", 401);
  }
  if (user.level === 0 && user.username !== GUEST_USERNAME) {
    return authFail(40, "Wrong username or password", 401);
  }

  // --- Authenticate (records which credential type succeeded) ---
  let authMethod: AuthMethod | null = null;
  let authSource: "cookie" | "query" | null = null;
  let rateLimitDeviceSource: string | null = null;

  if (apiKey) {
    if (apiKeyRow?.username === username) {
      authMethod = "apikey";
      authSource = "query";
      rateLimitDeviceSource = apiKey;
    }
  } else if (token && salt) {
    // Subsonic token auth: subsonic_credentials or web session token
    const cred = await findSubsonicCredential(db, username, token, salt);
    if (cred) {
      authMethod = cred.kind;
      authSource = "query";
      rateLimitDeviceSource = cred.id;
      c.set("streamProxyStrategy", cred.streamProxyStrategy);
    }
  } else if (q.p) {
    const password = decodeSubsonicPassword(q.p);
    const credentialCount = await db.prepare(
      "SELECT COUNT(*) AS count FROM subsonic_credentials WHERE username = ?",
    ).bind(username).first<{ count: number }>();
    if (path.startsWith("/rest/") && credentialCount?.count === 0 && (await verifyWebPassword(password, user.password)).valid) {
      await ensureSubsonicMasterPasswordNoticeColumn(c.env);
      await db.prepare(
        "UPDATE users SET subsonic_master_password_notice_at = ? WHERE username = ?",
      ).bind(Math.floor(Date.now() / 1000), username).run();
      console.log(`[auth-fail] path=${path} user=${username} reason=subsonic-master-password`);
      return authFail(40, "Wrong username or password", 401);
    }
    const cred = await findSubsonicCredentialByPassword(db, username, password);
    if (cred) {
      authMethod = cred.kind;
      authSource = "query";
      rateLimitDeviceSource = cred.id;
      c.set("streamProxyStrategy", cred.streamProxyStrategy);
    }
  } else if (cookieSession && cookieUsername === username) {
    // SPA cookie path: cookie already validated above. The strict equality
    // also rejects a request that arrives with `u=attacker` and the
    // victim's cookie — if the claimed username doesn't match the row the
    // cookie belongs to, we fall through to auth-fail.
    authMethod = "session";
    authSource = "cookie";
    rateLimitDeviceSource = cookieSession.id;
    c.set("sessionId", cookieSession.id);
    c.set("streamProxyStrategy", cookieSession.streamProxyStrategy);
  }

  if (apiKey && authMethod === "apikey") {
    authSource = "query";
    c.set("streamProxyStrategy", "always");
  }

  if (!authMethod) {
    console.log(`[auth-fail] path=${path} user=${username} hasApiKey=${!!apiKey} hasToken=${!!(token&&salt)} hasP=${!!q.p} ua=${c.req.header("User-Agent")?.slice(0,60)}`);
    return authFail(40, "Wrong username or password", 401);
  }

  // --- Guest (Level 0) Access Control ---
  if (user.level === 0) {
    authMethod = "guest";
    if (guestToken) {
      const tokenData = await db
        .prepare("SELECT * FROM guest_tokens WHERE token = ? AND expires_at > ?")
        .bind(guestToken, Math.floor(Date.now() / 1000))
        .first();
      if (!tokenData) {
        return authFail(50, "Guest access denied or token expired", 403);
      }
    } else if (GUEST_ALLOWED_PATHS.has(path)) {
      if (!c.env.ACCESS && ssoPolicy.mode !== "required" && !(await hasPermission(c.env, user, "browse"))) {
        return authFail(50, "Guest access is disabled", 403);
      }
    } else {
      return authFail(50, "Guest access not permitted", 403);
    }
  }

  if (authMethod === "session") {
    const sessionAuthSource = cookieSession?.authSource || "local";
    if ((ssoPolicy.mode === "disabled" && sessionAuthSource === "sso")
      || (ssoPolicy.mode === "required" && sessionAuthSource !== "sso")) {
      return authFail(40, "This session authentication source is not allowed", 401);
    }
    c.set("sessionAuthSource", sessionAuthSource);
  } else if (ssoPolicy.mode === "required" && authMethod !== "subsonic_cred" && authMethod !== "apikey" && authMethod !== "guest") {
    return authFail(50, "SSO authentication is required", 403);
  }

  // --- Credential-source guard ---
  // Built-in management APIs (/tag /storage /edgesonic) are browser-only and
  // require the HttpOnly cookie session. /rest/* remains protocol-compatible:
  // third-party clients can keep using token+salt / apiKey / plain password,
  // while same-origin browser requests may also authenticate by cookie.
  if (isMgmt && (authMethod !== "session" || authSource !== "cookie")) {
    return authFail(50, "This endpoint requires a browser cookie session", 403);
  }

  // Inside /rest/* a handful of management-shaped endpoints (changePassword,
  // share/podcast/radio CUD, download) still need a session credential, but it
  // may be either the browser cookie or the legacy web-session token+salt path
  // for REST compatibility.
  if (REST_SESSION_ONLY_PATHS.has(path) && authMethod !== "session") {
    return authFail(50, "This endpoint requires a web session credential", 403);
  }

  let accessExpiresAt: number | null | undefined;
  let accessGranted = false;
  if (authMethod !== "guest" || c.env.ACCESS || ssoPolicy.mode === "required") {
    try {
      let identity: { subject: string } | { username: string } | null = { username: user.username };
      if (authMethod === "session" && cookieSession?.authSource === "sso") {
        const ssoIssuer = (await db.prepare("SELECT sso_issuer FROM sessions WHERE id = ?")
          .bind(cookieSession.id).first<{ sso_issuer: string | null }>())?.sso_issuer ?? null;
        const mapping = ssoIssuer
          ? await db.prepare("SELECT subject FROM oidc_identities WHERE issuer = ? AND username = ? LIMIT 1")
            .bind(ssoIssuer, user.username).first<{ subject: string }>()
          : null;
        identity = mapping ? { subject: mapping.subject } : null;
      }
      if (!identity && c.env.ACCESS) return authFail(40, "Identity mapping is unavailable", 401);
      const authorization = identity ? await authorizeServiceAccess(c.env.ACCESS, identity) : null;
      if (!authorization && ssoPolicy.mode === "required") {
        return authFail(50, "Service authorization is unavailable", 503);
      }
      if (authorization) {
        accessGranted = true;
        user.accessGranted = true;
        accessExpiresAt = authorization.expiresAt;
      }
    } catch (error) {
      const denied = error instanceof Error && error.message === "service_access_denied";
      return authFail(50, denied ? "Access to this service is not granted" : "Service authorization is unavailable", denied ? 403 : 503);
    }
  }

  if (authMethod === "guest" && accessGranted && GUEST_ALLOWED_PATHS.has(path)
    && !(await hasPermission(c.env, user, "browse"))) {
    return authFail(50, "Guest access is disabled", 403);
  }

  // --- Activation enforcement ---
  // An active Access grant supersedes activation; otherwise inactive accounts
  // retain the existing freeze and guest-read-only behavior.
  const activation = accessGranted ? { enabled: false, active: true, status: "permanent" as const, until: null } : await resolveActivation(c.env, user);
  if (!accessGranted && !activation.active) {
    if (authMethod === "apikey" || authMethod === "subsonic_cred") {
      return authFail(40, "Account not activated", 401);
    }
    if (!INACTIVE_ALLOWED_PATHS.has(path)) {
      if (!(await isGuestAccessEnabled(c.env))) {
        return authFail(50, "Account not activated", 403);
      }
      if (isMgmt) {
        if (c.req.method !== "GET") {
          return authFail(50, "Account not activated", 403);
        }
      } else if (!INACTIVE_ALLOWED_REST_PATHS.has(path)) {
        return authFail(50, "Account not activated", 403);
      }
    }
  }

  c.set("user", user);
  c.set("authMethod", authMethod);
  if (authSource) c.set("authSource", authSource);
  if (rateLimitDeviceSource) {
    c.set("rateLimitDeviceId", await rateLimitDeviceId(authMethod, rateLimitDeviceSource));
  }

  // Sliding cookie renewal: every successful cookie-session request refreshes
  // the browser cookie's Max-Age so it stays alive as long as the user is
  // active, mirroring the server-side renewSessionIfNeeded. Without this the
  // cookie lapses at its fixed 7-day Max-Age even though the DB session was
  // renewed, and the next request after that arrives without a cookie → 401
  // → the SPA logs out. A post-deploy reload surfacing as "lost login" was
  // the symptom that exposed the gap.
  if (authMethod === "session" && authSource === "cookie" && cookieToken) {
    await renewSessionIfNeeded(db, cookieToken, cookieSession?.expiresAt ?? 0, accessGranted ? undefined : activation, accessExpiresAt);
    const isHttps = new URL(c.req.url).protocol === "https:";
    // The cookie's Max-Age is clamped to the activation window so the
    // browser-side lifetime never exceeds the server-side session's.
    const maxAge = accessGranted
      ? Math.max(0, Math.min(SESSION_TTL_SEC, accessExpiresAt === null ? SESSION_TTL_SEC : (accessExpiresAt ?? 0) - Math.floor(Date.now() / 1000)))
      : clampTtlToActivation(activation, SESSION_TTL_SEC);
    c.header("Set-Cookie", buildSessionCookieHeader(cookieToken, maxAge) + (isHttps ? "; Secure" : ""), { append: true });
  }
  return next();
});

// ============================================================================
// Permission Middleware
// ============================================================================
// The per-permission RPH sliding-window rate limit that used to live
// here was removed (: authorisation should just be "does this level
// have this permission", no per-permission hourly throttling). The enabled check
// now goes through the shared hasPermission() helper (utils/permissions.ts)
// so both this middleware and in-handler degradation checks (shares.ts /
// playlists.ts / now_playing.ts / users.ts) read from the same source
// PERMISSIONS_OVERRIDE env var first, D1 user_permissions as fallback.
export const permissionMiddleware = (requiredPermission: string) =>
  createMiddleware<{
    Bindings: Env;
    Variables: { user: User; authMethod: AuthMethod; authSource?: "cookie" | "query" | "relay"; sessionAuthSource?: "local" | "sso"; streamProxyStrategy?: string };
  }>(async (c, next) => {
    const user = c.get("user");
    const enabled = await hasPermission(c.env, user, requiredPermission);

    // Management routes (/edgesonic/, /tag/, /storage/) consume JSON; Subsonic
    // /rest/* routes expect XML. Use the request path to pick the right format.
    const reqPath = c.req.path;
    const isMgmt = reqPath.startsWith("/edgesonic/") || reqPath.startsWith("/tag/") || reqPath.startsWith("/storage/");

    if (!enabled) {
      if (isMgmt) return c.json({ ok: false, error: "Not authorized" }, 403);
      return c.text(subsonicError(50, "Not authorized"), 403, {
        "Content-Type": "application/xml; charset=UTF-8",
      });
    }

    return next();
  });

// ============================================================================
// Subsonic XML Error Helper
// ============================================================================
export function subsonicError(code: number, message: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<subsonic-response xmlns="http://subsonic.org/restapi" status="failed" version="1.16.1" type="${SERVER_TYPE}" serverVersion="${SERVER_VERSION}" openSubsonic="true">
  <error code="${code}" message="${escapeXml(message)}"/>
</subsonic-response>`;
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
