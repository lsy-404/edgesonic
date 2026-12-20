// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
export type SmartPlaylistSort = "title" | "added" | "lastPlayed" | "playCount" | "rating" | "random";

export interface SmartPlaylistRules {
  starred?: boolean;
  ratingMin?: number;
  playCountMin?: number;
  playCountMax?: number;
  lastPlayedWithinDays?: number;
  lastPlayedBeforeDays?: number;
  addedWithinDays?: number;
  genre?: string;
  sort: SmartPlaylistSort;
  descending: boolean;
  limit: number;
}

export const SMART_PLAYLIST_PRESETS: Record<"neverPlayed" | "forgottenFavorites" | "recentlyAdded", SmartPlaylistRules> = {
  neverPlayed: { playCountMax: 0, sort: "added", descending: true, limit: 100 },
  forgottenFavorites: { starred: true, lastPlayedBeforeDays: 90, sort: "lastPlayed", descending: false, limit: 100 },
  recentlyAdded: { addedWithinDays: 30, sort: "added", descending: true, limit: 100 },
};

export function isSmartPlaylistId(id: string): boolean {
  return /^smart-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
}
