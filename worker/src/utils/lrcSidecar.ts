// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <https://www.gnu.org/licenses/>.

import { matchLyricFiles } from "../../../shared/lyricMatching";
import { isAudioSuffix } from "./demoMode";
import { mediaFolder } from "./mediaFolder";
import { parseSidecarToRich, serializeRich, type RichLyrics } from "./richLyrics";

const LRC_MAX_BYTES = 100 * 1024;
const SIDECAR_EXTS = [".ttml", ".krc", ".elrc", ".lrc"];

async function readSidecars(
  env: Env,
  storageUri: string,
  mode: "plain" | "rich" | "both",
  scannedNames?: string[],
) {
  let lrc: string | null = null;
  let rich: RichLyrics | null = null;
  const folder = await mediaFolder(env, storageUri, scannedNames).catch(() => null);
  if (!folder) return { lrc, rich };
  const stem = folder.track.replace(/\.[^.]+$/, "");
  const audio = folder.names.filter(name => isAudioSuffix(name.slice(name.lastIndexOf(".") + 1)) || /\.(ape|dsf)$/i.test(name));
  if (!audio.includes(folder.track)) audio.push(folder.track);
  for (const ext of SIDECAR_EXTS) {
    if (ext !== ".lrc" && (mode === "plain" || rich)) continue;
    const candidates = folder.names.filter(name => name.toLowerCase().endsWith(ext));
    if (!candidates.length) continue;
    const matched = matchLyricFiles(audio, candidates);
    const name = [...matched].find(([, track]) => track === stem)?.[0];
    if (!name) continue;
    const bytes = await folder.read(name, LRC_MAX_BYTES).catch(() => null);
    if (!bytes) continue;
    if (ext === ".lrc" && mode !== "rich") lrc = new TextDecoder().decode(bytes).trim() || null;
    if (mode !== "plain" && !rich) rich = await parseSidecarToRich(name, bytes);
    if (rich && mode === "rich") break;
  }
  return { lrc, rich };
}

export async function fetchLrcSidecar(env: Env, storageUri: string): Promise<string | null> {
  return (await readSidecars(env, storageUri, "plain")).lrc;
}

export async function fetchSidecarRich(env: Env, storageUri: string): Promise<RichLyrics | null> {
  return (await readSidecars(env, storageUri, "rich")).rich;
}

export async function importLrcOnScan(
  db: D1Database,
  env: Env,
  storageUri: string,
  masterId: string,
  scannedNames?: string[],
): Promise<boolean> {
  const { lrc, rich } = await readSidecars(env, storageUri, "both", scannedNames);
  let filled = false;
  const now = Math.floor(Date.now() / 1000);
  if (lrc) {
    const result = await db.prepare(
      "UPDATE song_masters SET lyrics = ?, updated_at = ? WHERE id = ? AND (lyrics IS NULL OR lyrics = '')",
    ).bind(lrc, now, masterId).run();
    filled = result.meta.changes > 0;
  }
  if (rich) {
    await db.prepare(
      "UPDATE song_masters SET lyrics_rich = ?, updated_at = ? WHERE id = ? AND (lyrics_rich IS NULL OR lyrics_rich = '')",
    ).bind(serializeRich(rich), now, masterId).run();
  }
  return filled;
}
