// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

// Shared types for the metadata scrape pipeline.
//
// Each provider in lib/scrape/{netease,qmusic,kugou}.ts normalises its
// upstream response into ScrapeResult[]; the aggregator (lib/scrape/index.ts)
// fans out to enabled sources in priority order and merges results.
//
// The Worker proxy (POST /rest/scrapeMetadata) is shape-agnostic and forwards
// the raw upstream JSON; normalisation happens client-side so each provider
// owns its own parsing rules and stays easy to debug in the browser console.

export type ScrapeSource = "lrc" | "netease" | "qmusic" | "kugou" | "kuwo" | "migu";

export interface ScrapeResult {
  /** Which provider this row came from. */
  source: ScrapeSource;
  /** Provider-specific upstream identifier (used to fetch lyric/detail later). */
  songId: string;
  /** Display fields — the parts users actually want to apply. */
  title: string;
  artist: string;
  albumArtist?: string;
  album?: string;
  year?: number;
  /** Optional remote cover URL. The scraper only carries it; the tag editor downloads + writes. */
  coverUrl?: string;
  /** Optional inline lyrics (already fetched). NetEase often inlines, others don't. */
  lyrics?: string;
  /** Original upstream payload — kept so caller can debug / submit verbatim. */
  raw?: unknown;
}

export interface ScrapeError {
  source: ScrapeSource;
  error: string;
}

export interface SearchResponse {
  /** Results globally ranked by query/metadata match score. */
  results: ScrapeResult[];
  /** Per-source errors (one row per source that failed). */
  errors: ScrapeError[];
}
