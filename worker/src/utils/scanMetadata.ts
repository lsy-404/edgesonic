// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

export const AUDIO_EXT = new Set(["mp3", "flac", "m4a", "aac", "ogg", "opus", "wav", "ape", "wma", "aiff", "alac", "dsf"]);

export function extOf(path: string): string {
  const i = path.lastIndexOf(".");
  return i >= 0 ? path.substring(i + 1).toLowerCase() : "";
}

// Heuristic: .../Artist/Album/NN Title.ext; fall back gracefully for flat layouts.
export function guessFromPath(relPath: string): { artist: string; album: string; title: string; track: number | null } {
  const segs = relPath.split("/").filter(Boolean);
  const file = segs.pop() || relPath;
  const stem = file.replace(/\.[^.]+$/, "");
  const m = /^(\d{1,3})[\s._-]+(.+)$/.exec(stem);
  const track = m ? parseInt(m[1], 10) : null;
  const title = (m ? m[2] : stem).trim() || stem;
  const album = segs.length >= 1 ? segs[segs.length - 1] : "Unknown Album";
  const artist = segs.length >= 2 ? segs[segs.length - 2] : "Unknown Artist";
  return { artist, album, title, track };
}
