// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

// Receiver for the identity service's entitlement events (RFC 8935 push of RFC 8417 tokens).
import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload } from "jose";
import { projectPushedClaims } from "./accessProjection";
import { applyPushedClaims, isServiceIdentity, type AuthorityClaims } from "./identityAuthority";

const CLAIMS_CHANGE = "https://schemas.openid.net/secevent/caep/event-type/token-claims-change";
const MAX_BODY_BYTES = 16 * 1024;
const MAX_SKEW_SEC = 300;
const DISCOVERY_TTL_MS = 60 * 60 * 1000;

type EventsEnv = { DB: D1Database; PUSH_KEY?: string; SSO_ISSUER?: string; SSO_CLIENT_ID?: string };

class EventError extends Error {
  constructor(public readonly err: string, description: string, public readonly status = 400) {
    super(description);
  }
}

let discovered: { issuer: string; keys: ReturnType<typeof createRemoteJWKSet>; at: number } | null = null;

async function issuerKeys(issuer: string): Promise<ReturnType<typeof createRemoteJWKSet>> {
  if (discovered && discovered.issuer === issuer && Date.now() - discovered.at < DISCOVERY_TTL_MS) return discovered.keys;
  const response = await fetch(`${issuer}/.well-known/openid-configuration`, { headers: { Accept: "application/json" } });
  if (!response.ok) throw new EventError("unavailable", "issuer discovery failed", 503);
  const metadata = await response.json<{ issuer?: unknown; jwks_uri?: unknown }>();
  if (metadata.issuer !== issuer || typeof metadata.jwks_uri !== "string") throw new EventError("unavailable", "issuer discovery mismatch", 503);
  const jwksUri = new URL(metadata.jwks_uri);
  if (jwksUri.protocol !== "https:" || jwksUri.origin !== new URL(issuer).origin) throw new EventError("unavailable", "issuer jwks_uri mismatch", 503);
  discovered = { issuer, keys: createRemoteJWKSet(jwksUri), at: Date.now() };
  return discovered.keys;
}

async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

async function authenticated(request: Request, key: string | undefined): Promise<boolean> {
  const presented = /^Bearer (\S{16,512})$/.exec(request.headers.get("Authorization") || "")?.[1];
  if (!key || !presented) return false;
  const [left, right] = await Promise.all([digest(presented), digest(key)]);
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left[index] ^ right[index];
  return difference === 0;
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

async function verify(token: string, issuer: string, audience: string, now: number): Promise<{ payload: JWTPayload; subject: string; claims: AuthorityClaims; eventTs: number }> {
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, await issuerKeys(issuer), { issuer, audience, algorithms: ["RS256"], typ: "secevent+jwt", requiredClaims: ["iat", "jti"] }));
  } catch (error) {
    if (error instanceof EventError) throw error;
    if (error instanceof errors.JWTClaimValidationFailed) {
      if (error.claim === "iss") throw new EventError("invalid_issuer", "unexpected issuer");
      if (error.claim === "aud") throw new EventError("invalid_audience", "unexpected audience");
      throw new EventError("invalid_request", `invalid ${error.claim}`);
    }
    if (error instanceof errors.JOSEError && !(error instanceof errors.JWKSTimeout)) throw new EventError("invalid_key", "signature verification failed");
    throw new EventError("unavailable", "key set unavailable", 503);
  }
  if (typeof payload.jti !== "string" || payload.jti.length > 128 || !integer(payload.iat) || Math.abs(now - payload.iat) > MAX_SKEW_SEC) {
    throw new EventError("invalid_request", "token outside the accepted time window");
  }
  const events = payload.events as Record<string, unknown> | undefined;
  const event = events && typeof events === "object" ? events[CLAIMS_CHANGE] as Record<string, unknown> | undefined : undefined;
  const subject = event?.subject as { format?: unknown; iss?: unknown; sub?: unknown } | undefined;
  const claims = event?.claims as { allowed?: unknown; service_identity?: unknown; expires_at?: unknown } | undefined;
  if (!event || Object.keys(events!).length !== 1 || !subject || subject.format !== "iss_sub" || subject.iss !== issuer
    || typeof subject.sub !== "string" || !subject.sub || subject.sub.length > 200 || !integer(event.event_timestamp) || !claims
    || typeof claims.allowed !== "boolean" || !(claims.expires_at === null || integer(claims.expires_at))
    || !(claims.service_identity === null || typeof claims.service_identity === "string")
    || (claims.allowed && !isServiceIdentity(claims.service_identity))) {
    throw new EventError("invalid_request", "unsupported event");
  }
  return {
    payload, subject: subject.sub, eventTs: event.event_timestamp,
    claims: { allowed: claims.allowed, serviceIdentity: claims.service_identity, expiresAt: claims.expires_at as number | null },
  };
}

/** `POST /identity/events`: the identity service reports an account's changed authorization. */
export async function handleIdentityEvent(request: Request, env: EventsEnv): Promise<Response> {
  const noStore = { "Cache-Control": "no-store" };
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...noStore, Allow: "POST" } });
  if (!await authenticated(request, env.PUSH_KEY)) return new Response(null, { status: 401, headers: { ...noStore, "WWW-Authenticate": "Bearer" } });
  try {
    const issuer = env.SSO_ISSUER?.trim().replace(/\/$/, "");
    const audience = env.SSO_CLIENT_ID?.trim();
    if (!issuer || !audience) throw new EventError("unavailable", "identity service is not configured", 503);
    if (!(request.headers.get("Content-Type") || "").toLowerCase().startsWith("application/secevent+jwt")) {
      throw new EventError("invalid_request", "expected application/secevent+jwt");
    }
    const token = (await request.text()).trim();
    if (!token || token.length > MAX_BODY_BYTES) throw new EventError("invalid_request", "invalid token size");
    const now = Math.floor(Date.now() / 1000);
    const event = await verify(token, issuer, audience, now);
    try {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM identity_event_jti WHERE seen_at < ?").bind(now - 2 * MAX_SKEW_SEC),
        env.DB.prepare("INSERT INTO identity_event_jti (jti, seen_at) VALUES (?, ?)").bind(event.payload.jti, now),
        applyPushedClaims(env, event.subject, event.claims, event.eventTs, now),
        ...projectPushedClaims(env, issuer, event.subject, event.claims, event.eventTs, now),
      ]);
    } catch (error) {
      if (!/UNIQUE constraint failed/i.test(error instanceof Error ? error.message : String(error))) throw error;
    }
    return new Response(null, { status: 202, headers: noStore });
  } catch (error) {
    if (error instanceof EventError) {
      if (error.status === 503) return new Response(null, { status: 503, headers: noStore });
      return Response.json({ err: error.err, description: error.message }, { status: error.status, headers: noStore });
    }
    console.warn(JSON.stringify({ event: "identity_event_failed", reason: error instanceof Error ? error.name : "unknown" }));
    return new Response(null, { status: 503, headers: noStore });
  }
}
