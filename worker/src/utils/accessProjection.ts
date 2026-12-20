// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

// Mirrors the identity service's admission into the local users row: the
// service identity sets the level (user 1, admin 2) and the grant expiry sets
// the activation window. Level 3 (local administrator) is never touched.
import { credentialExpiryFor, type ActivationState } from "./activation";
import type { AuthorityClaims } from "./identityAuthority";

const LEVELS: Record<string, number> = { user: 1, admin: 2 };

export interface ProjectedUser {
  username: string;
  level: number;
  activation_status?: string | null;
  activated_until?: number | null;
}

interface Target {
  level: number;
  status: "permanent" | "active_until";
  until: number | null;
}

function targetFor(claims: AuthorityClaims): Target | null {
  const level = claims.allowed && claims.serviceIdentity ? LEVELS[claims.serviceIdentity] : undefined;
  if (level === undefined) return null;
  return { level, status: claims.expiresAt === null ? "permanent" : "active_until", until: claims.expiresAt };
}

function credentialExpiry(target: Target): number | null {
  const state: ActivationState = { enabled: true, active: true, status: target.status, until: target.until };
  return credentialExpiryFor(state);
}

// Each statement carries its own "something differs" condition, so an
// unchanged account costs no row write.
function statements(db: D1Database, target: Target, owner: { sql: string; binds: unknown[] }, now: number, guard?: { sql: string; binds: unknown[] }): D1PreparedStatement[] {
  const extra = guard ? ` AND ${guard.sql}` : "";
  const extraBinds = guard?.binds ?? [];
  return [
    db.prepare(
      `UPDATE users SET level = ?, activation_status = ?, activated_until = ?, updated_at = ?
        WHERE ${owner.sql} AND level < 3
          AND (level IS NOT ? OR activation_status IS NOT ? OR activated_until IS NOT ?)${extra}`,
    ).bind(target.level, target.status, target.until, now, ...owner.binds, target.level, target.status, target.until, ...extraBinds),
    db.prepare(
      `UPDATE subsonic_credentials SET expires_at = ?
        WHERE username IN (SELECT username FROM users WHERE ${owner.sql} AND level < 3) AND expires_at IS NOT ?${extra}`,
    ).bind(credentialExpiry(target), ...owner.binds, credentialExpiry(target), ...extraBinds),
  ];
}

/** Applies an admission to a loaded user; returns the user as it stands afterwards. */
export async function projectAccess<T extends ProjectedUser>(
  env: { DB: D1Database },
  user: T,
  claims: AuthorityClaims,
): Promise<T> {
  const target = targetFor(claims);
  if (!target || user.level >= 3) return user;
  const unchanged = user.level === target.level && user.activation_status === target.status
    && (user.activated_until ?? null) === target.until;
  if (unchanged) return user;
  await env.DB.batch(statements(env.DB, target, { sql: "username = ?", binds: [user.username] }, Math.floor(Date.now() / 1000)));
  return { ...user, level: target.level, activation_status: target.status, activated_until: target.until };
}

/** Statements for a pushed claim, applied only while the cached authority still carries this event. */
export function projectPushedClaims(
  env: { DB: D1Database },
  issuer: string,
  subject: string,
  claims: AuthorityClaims,
  eventTs: number,
  now: number,
): D1PreparedStatement[] {
  const target = targetFor(claims);
  if (!target) return [];
  return statements(
    env.DB,
    target,
    { sql: "username IN (SELECT username FROM oidc_identities WHERE issuer = ? AND subject = ?)", binds: [issuer, subject] },
    now,
    { sql: "EXISTS (SELECT 1 FROM access_authority WHERE subject = ? AND event_ts = ?)", binds: [subject, eventTs] },
  );
}
