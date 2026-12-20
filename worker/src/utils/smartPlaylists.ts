// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import type { SmartPlaylistRules, SmartPlaylistSort } from "../../../shared/smartPlaylists";
import { SONG_SEARCH_ROW_COLS, SONG_ROW_JOINS, type SongSearchRow } from "../db/queries";
import type { Playlist } from "../types/entities";

export interface SmartPlaylistRow {
  id: string;
  owner: string;
  name: string;
  rules: string;
  created_at: number;
  updated_at: number;
}

export function validateSmartPlaylistRules(value: unknown): SmartPlaylistRules | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const keys = ["starred", "ratingMin", "playCountMin", "playCountMax", "lastPlayedWithinDays", "lastPlayedBeforeDays", "addedWithinDays", "genre", "sort", "descending", "limit"];
  if (Object.keys(v).some((key) => !keys.includes(key))) return null;
  if (!["title", "added", "lastPlayed", "playCount", "rating", "random"].includes(v.sort as string) || typeof v.descending !== "boolean") return null;
  const integer = (key: string, min: number, max: number) => v[key] === undefined || (Number.isInteger(v[key]) && (v[key] as number) >= min && (v[key] as number) <= max);
  if (!integer("limit", 1, 1000) || v.limit === undefined || !integer("ratingMin", 1, 5) || !integer("playCountMin", 0, 1000000) || !integer("playCountMax", 0, 1000000) || !integer("lastPlayedWithinDays", 1, 36500) || !integer("lastPlayedBeforeDays", 1, 36500) || !integer("addedWithinDays", 1, 36500)) return null;
  if (v.starred !== undefined && typeof v.starred !== "boolean") return null;
  if (v.genre !== undefined && (typeof v.genre !== "string" || !v.genre.trim() || v.genre.length > 200)) return null;
  if (typeof v.playCountMin === "number" && typeof v.playCountMax === "number" && v.playCountMin > v.playCountMax) return null;
  return v as unknown as SmartPlaylistRules;
}

export async function ensureSmartPlaylists(db: D1Database): Promise<void> {
  if (await db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_smart_playlists_owner'").first()) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS smart_playlists (id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE, name TEXT NOT NULL, rules TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()))`).run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_smart_playlists_owner ON smart_playlists(owner, updated_at DESC)").run();
}

export function prepareSmartPlaylistQuery(db: D1Database, username: string, rules: SmartPlaylistRules, summary = false): D1PreparedStatement {
  const conditions = ["EXISTS (SELECT 1 FROM song_instances available WHERE available.master_id = sm.id AND available.missing = 0)"];
  const sorts: Record<SmartPlaylistSort, string> = {
    title: "COALESCE(sm.sort_title, sm.title) COLLATE NOCASE",
    added: "sm.created_at",
    lastPlayed: "COALESCE(an.play_date, 0)",
    playCount: "COALESCE(an.play_count, 0)",
    rating: "COALESCE(an.rating, 0)",
    random: "RANDOM()",
  };
  const direction = rules.descending ? "DESC" : "ASC";
  const values: (string | number)[] = [];
  const requiresMatch = rules.starred || rules.ratingMin !== undefined || (rules.playCountMin ?? 0) > 0
    || rules.lastPlayedWithinDays !== undefined;
  const usesAnnotations = requiresMatch || rules.starred === false || rules.playCountMax !== undefined
    || rules.lastPlayedBeforeDays !== undefined || ["lastPlayed", "playCount", "rating"].includes(rules.sort);
  const annotations = usesAnnotations
    ? `${requiresMatch ? "JOIN" : "LEFT JOIN"} annotations an
         ON an.item_id = sm.id AND an.item_type = 'song' AND an.user_id = ?` : "";
  if (usesAnnotations) values.push(username);
  const now = Math.floor(Date.now() / 1000);
  const add = (sql: string, value: string | number) => { conditions.push(sql); values.push(value); };
  if (rules.starred !== undefined) conditions.push(rules.starred ? "an.starred = 1" : "COALESCE(an.starred, 0) = 0");
  if (rules.ratingMin !== undefined) add("an.rating >= ?", rules.ratingMin);
  if (rules.playCountMin) add("an.play_count >= ?", rules.playCountMin);
  if (rules.playCountMax !== undefined) add("COALESCE(an.play_count, 0) <= ?", rules.playCountMax);
  if (rules.lastPlayedWithinDays !== undefined) add("an.play_date >= ?", now - rules.lastPlayedWithinDays * 86400);
  if (rules.lastPlayedBeforeDays !== undefined) add("(an.play_date IS NULL OR an.play_date < ?)", now - rules.lastPlayedBeforeDays * 86400);
  if (rules.addedWithinDays !== undefined) add("sm.created_at >= ?", now - rules.addedWithinDays * 86400);
  if (rules.genre !== undefined) add("LOWER(COALESCE(sm.genre, '')) = LOWER(?)", rules.genre.trim());
  values.push(rules.limit);
  // Match the ordering of the (created_at, id) index even for bulk imports with identical timestamps.
  const tie = rules.sort === "added" ? direction : "ASC";
  const selection = `SELECT sm.id, sm.duration, ${sorts[rules.sort]} AS sort_key
    FROM song_masters sm ${annotations}
    WHERE ${conditions.join(" AND ")}
    ORDER BY sort_key ${direction}, sm.id ${tie} LIMIT ?`;
  const query = summary
    ? `SELECT COUNT(*) AS song_count, COALESCE(SUM(duration), 0) AS duration FROM (${selection})`
    : `WITH page AS MATERIALIZED (${selection})
       SELECT ${SONG_SEARCH_ROW_COLS} FROM page JOIN song_masters sm ON sm.id = page.id
       ${SONG_ROW_JOINS} ORDER BY page.sort_key ${direction}, page.id ${tie}`;
  return db.prepare(query).bind(...values);
}

export async function querySmartPlaylist(db: D1Database, username: string, rules: SmartPlaylistRules): Promise<SongSearchRow[]> {
  return (await prepareSmartPlaylistQuery(db, username, rules).all<SongSearchRow>()).results;
}

export function smartPlaylistAsPlaylist(row: SmartPlaylistRow, songs: Array<{ duration: number | null }>): Playlist {
  return { id: row.id, owner: row.owner, name: row.name, public: 0, comment: null, song_count: songs.length, duration: songs.reduce((total, song) => total + (song.duration ?? 0), 0), cover_r2_key: null, created_at: row.created_at, updated_at: row.updated_at };
}

export async function getSmartPlaylist(db: D1Database, username: string, id: string): Promise<SmartPlaylistRow | null> {
  return db.prepare("SELECT * FROM smart_playlists WHERE id = ? AND owner = ?").bind(id, username).first<SmartPlaylistRow>();
}
