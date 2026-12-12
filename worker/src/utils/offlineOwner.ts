// SPDX-License-Identifier: AGPL-3.0-or-later

export async function offlineOwnerId(db: D1Database, username: string, sessionId: string, create = false): Promise<string | null> {
  if (!await db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'offline_owners'").first()) {
    await db.prepare(`CREATE TABLE IF NOT EXISTS offline_owners (
      username TEXT PRIMARY KEY NOT NULL REFERENCES users(username) ON DELETE CASCADE,
      id TEXT NOT NULL UNIQUE
    )`).run();
  }

  // Recheck the cookie session in the same query so a deleted account cannot read its replacement's ID.
  const current = db.prepare(`
    SELECT o.id FROM offline_owners AS o JOIN sessions AS s ON s.username = o.username
    WHERE o.username = ? AND s.id = ? AND s.expires_at > unixepoch()
  `).bind(username, sessionId);
  const existing = await current.first<{ id: string }>();
  if (existing || !create) return existing?.id ?? null;

  await db.prepare(`
    INSERT INTO offline_owners (username, id)
    SELECT username, ? FROM sessions WHERE username = ? AND id = ? AND expires_at > unixepoch()
    ON CONFLICT(username) DO NOTHING
  `).bind(crypto.randomUUID(), username, sessionId).run();
  return (await current.first<{ id: string }>())?.id ?? null;
}
