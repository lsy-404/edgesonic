// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
export type ReportKind = "week" | "month" | "year";
export type TrendBucket = { bucket: string; plays: number };
export interface RankedArtist { id: string | null; artist: string; coverArt: string | null; plays: number }
export interface RankedAlbum { id: string | null; album: string; artist: string; coverArt: string | null; plays: number }
export interface RankedTrack { id: string | null; title: string; artist: string; album: string; coverArt: string | null; plays: number; playable: boolean }
export const DAY_MS = 86400000;

export function periodOf(date: Date, kind: ReportKind) {
  if (kind !== "week") return date.toISOString().slice(0, kind === "month" ? 7 : 4);
  const monday = date.getTime() - ((date.getUTCDay() + 6) % 7) * DAY_MS;
  return new Date(monday).toISOString().slice(0, 10);
}

export function reportPeriod(period: string) {
  if (!/^[1-9]\d{3}(-(0[1-9]|1[0-2])(-\d{2})?)?$/.test(period)) return null;
  const [year, month = 1, day = 1] = period.split("-").map(Number);
  const kind: ReportKind = period.length === 10 ? "week" : period.length === 7 ? "month" : "year";
  const start = Date.UTC(year, month - 1, day) / DAY_MS;
  if (periodOf(new Date(start * DAY_MS), kind) !== period) return null;
  function shift(offset: number) {
    if (kind === "week") return start + offset * 7;
    return kind === "month" ? Date.UTC(year, month - 1 + offset, 1) / DAY_MS : Date.UTC(year + offset, 0, 1) / DAY_MS;
  }
  return { kind, start, end: shift(1), previous: shift(-1) };
}
