// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
// Run: pnpm exec tsx test/frontend/files_playback.test.ts

import { readFileSync } from "node:fs";
import { join } from "node:path";

let failures = 0;
function assert(condition: unknown, message: string) {
  if (condition) console.log(`  ✓ ${message}`);
  else { failures++; console.error(`  ✗ ${message}`); }
}

const root = join(__dirname, "..", "..");
const files = readFileSync(join(root, "web", "src", "views", "Files.vue"), "utf8");
const player = readFileSync(join(root, "web", "src", "stores", "player.ts"), "utf8");

console.log("File-page playback:");
assert(files.includes('import { usePlayerStore, type Track } from "../stores/player";'), "uses the shared player store");
assert(files.includes("const isPlayableAudio = (file: FileEntry)"), "recognizes playable file entries");
assert(files.includes("async function playFile(f: FileEntry)"), "defines a file playback handler");
assert(files.includes("function toFileTrack(f: FileEntry): Track"), "builds a direct track for unscanned files");
assert(files.includes('restUrl("streamFile"'), "uses the authenticated player stream endpoint");
assert(files.includes("player.setQueue([directTrack], 0);"), "starts direct playback without waiting for a library lookup");
assert(files.includes('storageFetch("files/resolve", { uri: f.uri })'), "resolves the direct file to its catalog song after playback starts");
assert(files.includes("player.hydrateTrack(directTrack.id, details)"), "attaches catalog metadata without interrupting the direct stream");
assert(files.includes("v-if=\"isPlayableAudio(f)\"") && files.includes("@click.stop=\"playFile(f)\""), "audio rows expose a direct play button");
assert(files.includes("v-if=\"isPlayableAudio(ctxFile)\"") && files.includes("playFile(ctxFile!)"), "the context menu also exposes playback");
assert(!files.includes("streamUrl(f.uri"), "does not expose a raw storage URI to the player");
assert(player.includes("if (track.streamUrl) {") && player.includes("targetEl.src = track.streamUrl;"), "direct file streams attach before an asynchronous cache lookup");
assert(player.includes("function hydrateTrack(trackId: string, details: Partial<Track>)"), "player can hydrate a direct track with a catalog identity");

const localeKeys = ["play"];
for (const locale of ["en", "zh-CN"]) {
  const messages = JSON.parse(readFileSync(join(root, "web", "src", "locales", `${locale}.json`), "utf8"));
  for (const key of localeKeys) assert(typeof messages.files?.[key] === "string", `${locale} provides files.${key}`);
}

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL PASS");
process.exit(failures ? 1 : 0);
