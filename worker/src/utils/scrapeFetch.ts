// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

// Shared scrape primitives. Both /tag/scrape (song search + lyrics) and
// /edgesonic/artistScrape (artist search + bio + cover) use these so we
// don't duplicate the UA / timeout code across endpoints.

export const SCRAPE_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0 Safari/537.36";

export const SCRAPE_FETCH_TIMEOUT_MS = 8000;

// Fetch with an abort timer + a real-browser UA. Errors bubble up as the
// underlying fetch failure so callers can wrap them with upstream context.
export async function timedFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), SCRAPE_FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, {
      ...init,
      signal: ctrl.signal,
      headers: { "User-Agent": SCRAPE_UA, ...(init.headers || {}) },
    });
  } finally {
    clearTimeout(timer);
  }
}