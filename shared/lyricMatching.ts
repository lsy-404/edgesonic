// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

function folded(stem: string) {
  return stem.normalize("NFKC").toLowerCase().trim();
}

function withoutTrack(stem: string) {
  return folded(stem).replace(/^(?:\[\d{1,3}\]|\d{1,3}(?:[.、_\s-]+))\s*/, "");
}

function compact(value: string) {
  return value.replace(/[^\p{L}\p{N}]+/gu, "");
}

function artistTitle(stem: string) {
  const parts = withoutTrack(stem).split(/\s*[-–—_]\s*/).map(compact);
  return parts.length === 2 && parts.every(Boolean) ? parts : null;
}

// Each lookup is scoped to one directory and one lyric format. Audio variants share a stem.
export function matchLyricFiles(audioNames: readonly string[], lyricNames: readonly string[]): Map<string, string> {
  const stems = new Set(audioNames.map(name => name.replace(/\.[^.]+$/, "")));
  const lyrics = new Map(lyricNames.map(name => [name, name.replace(/\.[^.]+$/, "")]));
  const matches = new Map<string, string>();
  const used = new Set<string>();

  function matchBy(keyOf: (stem: string) => string, titleOnly = false) {
    if (matches.size === lyrics.size || used.size === stems.size) return;
    const audio = new Map<string, string | null>();
    const files = new Map<string, string | null>();
    for (const stem of stems) {
      const key = keyOf(stem);
      if (key) audio.set(key, audio.has(key) ? null : stem);
    }
    for (const [name, stem] of lyrics) {
      const key = keyOf(stem);
      if (key) files.set(key, files.has(key) ? null : name);
    }
    for (const [key, name] of files) {
      const stem = audio.get(key);
      if (!stem || !name || used.has(stem) || matches.has(name)) continue;
      if (titleOnly && artistTitle(stem) && artistTitle(lyrics.get(name)!)) continue;
      matches.set(name, stem);
      used.add(stem);
    }
  }

  matchBy(value => value);
  matchBy(folded);
  matchBy(value => compact(withoutTrack(value)));
  matchBy(value => artistTitle(value)?.sort().join("\u0000") ?? "");
  matchBy(value => artistTitle(value)?.[1] ?? compact(withoutTrack(value)), true);
  return matches;
}
