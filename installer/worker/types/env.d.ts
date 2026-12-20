// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

interface Env {
  // Comma-separated, exact-match allowlist of cross-origin callers permitted
  // to read this Worker's /cf and /r2 responses (e.g. a separately-hosted
  // fork of the frontend). The wizard's own same-origin calls never need
  // this. No wildcards — see CONTRACT.md §3. Read at request time so it can
  // be updated (Worker var or secret) without touching source.
  ALLOWED_ORIGINS?: string;
  // Static build output (installer/dist), bound via [assets] in wrangler.toml.
  ASSETS: Fetcher;
}
