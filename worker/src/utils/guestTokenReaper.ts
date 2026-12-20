// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

// Hourly sweep invoked from the scheduled handler. guest_tokens only ever
// accumulates (INSERT on issue, SELECT on use) — without a reaper the table
// grows forever even though every expired row is useless. This keeps the
// index small and the auth-time lookup cheap. Runs unconditionally each tick
// (cheap single DELETE) so cadence gating isn't worth the complexity.
export async function reapExpiredGuestTokens(env: Env): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare("DELETE FROM guest_tokens WHERE expires_at < ?")
    .bind(now)
    .run();
}