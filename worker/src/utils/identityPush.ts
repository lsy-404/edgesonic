// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

// Local changes to an account's authorization are reported to the identity
// service, which applies them (and projects tier and activation into the shared
// users table) and echoes the resulting event back to the receiver.
import { ServiceAccessError } from "./accessAuthority";
import { authorizeAccess, invalidateAuthority, subjectFor } from "./identityAuthority";

export type PushEnv = { DB: D1Database; ACCESS?: Fetcher; SSO_ISSUER?: string; SSO_CLIENT_ID?: string; ID_INBOUND_KEY?: string };

export type GrantTerms =
  | { validity: "permanent" }
  | { validity: "duration"; durationDays: number }
  | { validity: "window"; windowStart: number; windowEnd: number };

export type IdentityChange =
  | { action: "revoke" }
  | { action: "grant"; serviceIdentity: string; expiresAt?: number | null }
  | { action: "redeem"; serviceIdentity: string; code: string; terms: GrantTerms };

export type PushResult = { ok: true } | { ok: false; error: string };

const tiers: Record<number, string> = { 1: "user", 2: "admin" };
const messages: Record<string, string> = {
  already_permanent: "Account is already permanently activated",
  access_denied: "Access to this service is denied",
  unknown_account: "Account is not linked to the identity service",
  tier_change_required: "Redemption would change the account's tier",
  identity_unavailable: "Identity service is unavailable",
};

export const identityMessage = (error: string): string => messages[error] ?? "Identity service rejected the change";

/** The identity account an EdgeSonic user's authorization lives under; null when pushing is not configured or the user is not linked. */
export async function identityRoute(env: PushEnv, username: string): Promise<string | null> {
  if (!env.ID_INBOUND_KEY || !env.SSO_CLIENT_ID || !env.SSO_ISSUER) return null;
  return subjectFor(env, username);
}

export async function pushIdentityChange(env: PushEnv, subject: string, change: IdentityChange): Promise<PushResult> {
  const wire: Record<string, unknown> = { subject, action: change.action };
  if (change.action !== "revoke") wire.service_identity = change.serviceIdentity;
  if (change.action === "grant" && change.expiresAt != null) wire.expires_at = change.expiresAt;
  if (change.action === "redeem") {
    wire.code = change.code;
    wire.terms = change.terms;
  }
  const url = `${env.SSO_ISSUER!.trim().replace(/\/$/, "")}/services/${encodeURIComponent(`oidc:${env.SSO_CLIENT_ID}`)}/events`;
  try {
    const response = await fetch(url, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.ID_INBOUND_KEY}` },
      body: JSON.stringify({ jti: crypto.randomUUID(), iat: Math.floor(Date.now() / 1000), changes: [wire] }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { ok: false, error: "identity_unavailable" };
    }
    const body = await response.json<{ results?: Array<{ status?: string; error?: string }> }>();
    const result = body.results?.[0];
    if (result?.status !== "applied") return { ok: false, error: result?.error ?? "identity_unavailable" };
    await invalidateAuthority(env, subject);
    return { ok: true };
  } catch {
    return { ok: false, error: "identity_unavailable" };
  }
}

/** Sets a user's level; tier changes of an admitted account go through the identity service, which writes users.level. */
export async function applyLevelChange(env: PushEnv, username: string, level: number, previous: number | undefined, now: number): Promise<PushResult> {
  if (previous === level) return { ok: true };
  const writeLocal = () => env.DB.prepare("UPDATE users SET level = ?, updated_at = ? WHERE username = ?").bind(level, now, username).run();
  const tier = tiers[level];
  const subject = tier ? await identityRoute(env, username) : null;
  if (!tier || !subject) {
    await writeLocal();
    return { ok: true };
  }
  // The identity service always admits super-admins and rejects tier grants for them.
  if (previous === 3) {
    await writeLocal();
    return pushIdentityChange(env, subject, { action: "grant", serviceIdentity: tier });
  }
  let expiresAt: number | null;
  try {
    expiresAt = (await authorizeAccess(env, { subject }))?.expiresAt ?? null;
  } catch (error) {
    if (!(error instanceof ServiceAccessError)) throw error;
    if (error.code !== "service_access_denied") return { ok: false, error: "identity_unavailable" };
    // An account without access has no entitlement to carry the tier.
    await writeLocal();
    return { ok: true };
  }
  return pushIdentityChange(env, subject, { action: "grant", serviceIdentity: tier, expiresAt });
}
