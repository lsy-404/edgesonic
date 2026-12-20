// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

// Local copy of the identity service's authorization for each account. ID
// pushes every change; the pull through ACCESS only loads an account that has
// no usable cached entry.
import {
  authorizeServiceAccess,
  ServiceAccessError,
  type AccessAuthorization,
  type AccessServiceIdentity,
  type AccessSubject,
} from "./accessAuthority";

export type AuthorityEnv = { DB: D1Database; ACCESS?: Fetcher; SSO_ISSUER?: string };

export interface AuthorityClaims {
  allowed: boolean;
  serviceIdentity: string | null;
  expiresAt: number | null;
}

interface AuthorityRow {
  allowed: number;
  service_identity: string | null;
  expires_at: number | null;
}

const identities: readonly string[] = ["user", "admin"];

export function isServiceIdentity(value: unknown): value is AccessServiceIdentity {
  return typeof value === "string" && identities.includes(value);
}

export async function subjectFor(env: { DB: D1Database; SSO_ISSUER?: string }, username: string): Promise<string | null> {
  const issuer = env.SSO_ISSUER?.trim().replace(/\/$/, "");
  if (!issuer) return null;
  const row = await env.DB.prepare("SELECT subject FROM oidc_identities WHERE issuer = ? AND username = ? LIMIT 1")
    .bind(issuer, username).first<{ subject: string }>();
  return row?.subject ?? null;
}

function admission(claims: AuthorityClaims): AccessAuthorization {
  if (!claims.allowed || !isServiceIdentity(claims.serviceIdentity)) throw new ServiceAccessError("service_access_denied");
  return { allowed: true, expiresAt: claims.expiresAt, serviceIdentity: claims.serviceIdentity };
}

const upsert = "INSERT INTO access_authority (subject, allowed, service_identity, expires_at, event_ts, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
  + " ON CONFLICT(subject) DO UPDATE SET allowed = excluded.allowed, service_identity = excluded.service_identity,"
  + " expires_at = excluded.expires_at, event_ts = MAX(access_authority.event_ts, excluded.event_ts), updated_at = excluded.updated_at";

/** A pushed claim replaces the cached one unless a newer event already did. */
export function applyPushedClaims(env: { DB: D1Database }, subject: string, claims: AuthorityClaims, eventTs: number, now: number): D1PreparedStatement {
  return env.DB.prepare(`${upsert} WHERE excluded.event_ts >= access_authority.event_ts`)
    .bind(subject, claims.allowed ? 1 : 0, claims.allowed ? claims.serviceIdentity : null, claims.allowed ? claims.expiresAt : null, eventTs, now);
}

/** Drops the cached claim so the next request loads the identity service's current answer. */
export async function invalidateAuthority(env: { DB: D1Database }, subject: string): Promise<void> {
  await env.DB.prepare("DELETE FROM access_authority WHERE subject = ?").bind(subject).run();
}

async function loadCold(env: AuthorityEnv & { ACCESS: Fetcher }, identity: AccessSubject, subject: string, now: number): Promise<AccessAuthorization> {
  const store = (claims: AuthorityClaims) => env.DB.prepare(`${upsert} WHERE access_authority.expires_at IS NOT NULL AND access_authority.expires_at <= ?`)
    .bind(subject, claims.allowed ? 1 : 0, claims.serviceIdentity, claims.expiresAt, 0, now, now).run();
  try {
    const authorization = await authorizeServiceAccess(env.ACCESS, identity);
    if (authorization) await store(authorization);
    return authorization as AccessAuthorization;
  } catch (error) {
    if (error instanceof ServiceAccessError && error.code === "service_access_denied") {
      await store({ allowed: false, serviceIdentity: null, expiresAt: null });
    }
    throw error;
  }
}

/** The account's current admission: the pushed claim when cached, otherwise one pull from ID. Null when no authority is bound. */
export async function authorizeAccess(env: AuthorityEnv, identity: AccessSubject): Promise<AccessAuthorization | null> {
  const access = env.ACCESS;
  if (!access) return null;
  const subject = "subject" in identity ? identity.subject : await subjectFor(env, identity.username);
  if (!subject) return authorizeServiceAccess(access, identity);
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare("SELECT allowed, service_identity, expires_at FROM access_authority WHERE subject = ?")
    .bind(subject).first<AuthorityRow>();
  if (row && (row.expires_at === null || row.expires_at > now)) {
    return admission({ allowed: row.allowed === 1, serviceIdentity: row.service_identity, expiresAt: row.expires_at });
  }
  return loadCold({ ...env, ACCESS: access }, identity, subject, now);
}
