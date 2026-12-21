// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

// NetEase fallback for GET /rest/getLyrics and /rest/getLyricsBySongId when the
// library has no lyrics. Every failure yields null: a missing lyric must not
// break either endpoint.

import * as netease from "../../../shared/scrape/netease";
import { proxyFetch } from "../../../shared/scrape/transport";
import { splitWordTimedLyrics, type RichLyrics } from "./richLyrics";

const FETCH_TIMEOUT_MS = 6000;

const transport: netease.ProxyFn = Object.assign(
  async (request: Parameters<netease.ProxyFn>[0]) => ({
    ok: true,
    data: await proxyFetch(request.source, request.intent, request, AbortSignal.timeout(FETCH_TIMEOUT_MS)),
  }),
  { allowDirectFallback: false },
);

const normalize = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");

export interface ExternalLyrics {
  lrc: string;
  rich: RichLyrics | null;
}

export async function fetchExternalLyrics(
  artist: string | null | undefined,
  title: string | null | undefined,
): Promise<ExternalLyrics | null> {
  const wantedTitle = normalize(title || "");
  if (!wantedTitle) return null;
  const wantedArtist = normalize(artist || "");
  try {
    const songs = await netease.search(`${title} ${artist || ""}`.trim(), transport);
    const match = songs.find((song) => {
      if (normalize(song.title) !== wantedTitle) return false;
      if (!wantedArtist) return true;
      return song.artist.split(", ").map(normalize)
        .some((name) => name && (wantedArtist.includes(name) || name.includes(wantedArtist)));
    });
    if (!match) return null;
    const lyrics = (await netease.fetchLyric(match.songId, transport)).trim();
    return lyrics ? splitWordTimedLyrics(lyrics) : null;
  } catch {
    return null;
  }
}
