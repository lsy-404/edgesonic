// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import type { McpServer } from "@modelcontextprotocol/server";
import { memorySkillFiles, SkillsExtension, type SkillCatalog } from "@modelcontextprotocol/server/ext/skills";

const LIBRARY_SKILL = `---
name: library-curation
description: Curate an EdgeSonic music library over MCP - find tracks, fill missing lyrics and artwork, review duplicates, upload and organize files. Use when asked to check, tidy, import or tag music in EdgeSonic.
---

# EdgeSonic library curation

Tools appear only when the grant includes the matching scope and the account has the permission.

## Find and inspect
- \`search_library\` returns song, album and artist IDs. \`get_metadata\`, \`get_album\` and \`get_song_files\` read details.
- \`list_files\` browses R2 or WebDAV paths; paths are logical entries, not object keys.

## Fill missing metadata
1. Call \`list_missing_metadata\` with the fields you care about (title, artist, album, lyrics, cover) and page with \`limit\`/\`offset\` until \`nextOffset\` is null. Collect every page before editing, otherwise edits shift later pages.
2. A result with \`status: 503\` and \`details.ready: false\` means the index is still building: repeat the same page. On \`409\`, restart at offset 0.
3. For each track, \`search_metadata_candidates\` then \`resolve_metadata_candidate\`. Confirm the version (live, instrumental, remaster) matches before applying.
4. Apply only the confirmed missing fields with \`update_metadata\`: lyrics in \`tags.lyrics\`, artwork as the candidate \`coverUrl\` (send \`tags: {}\` for artwork alone). Check \`files[].written\` and \`reason\` separately from catalog success.
5. Use \`batch_update_metadata\` only when the same patch is correct for every listed song.

## Duplicates
\`list_duplicate_candidates\` groups suspected duplicates with confidence and audio comparison. Review each group; originals, live versions and instrumentals are not duplicates. Never delete as part of a review - report the groups instead.

## Upload and organize
- \`create_upload\` returns a ticket: PUT the original bytes with the same bearer token and exact Content-Length, then \`finish_upload\`, then \`submit_upload_metadata\` with locally parsed tags. Pass \`profiles\` such as \`["mp3-128k"]\` for a playback copy.
- \`organize_files\` previews by default; set \`dryRun: false\` only after the preview looks right.
- \`move_file\`, \`copy_file\`, \`move_folder\` and \`create_folder\` work on logical R2 paths and refuse conflicts.
- \`delete_file\` and \`delete_folder\` move items to the trash and need the separately granted \`mcp:delete\`.

## Listening and collections
- Browse with \`get_artist\`, \`list_albums\`, \`list_genres\`, \`get_lyrics\` and \`get_similar_songs\`; \`get_starred\`, \`list_playlists\`, \`get_playlist\` and \`get_listening_history\` read your own collection.
- With \`mcp:write\`: \`star_items\`, \`set_rating\`, \`create_playlist\`, \`update_playlist\` and \`remove_playlist\`. Read the playlist first and remove songs by zero-based index.
- \`list_api_endpoints\` shows every other endpoint this grant reaches (Subsonic reads, play queue, bookmarks, shares, smart playlists); call them with \`call_api\`, passing repeated Subsonic parameters as arrays.

## Report
Summarize what was imported, changed, failed to write back, and what still needs a human decision.
`;

const ADMIN_SKILL = `---
name: server-administration
description: Administer an EdgeSonic server over MCP - manage accounts, levels, activation and activation codes, the permission matrix, and any other management endpoint. Use when asked to add or change users, grant access, issue invite codes or change server settings.
---

# EdgeSonic server administration

These tools need the \`mcp:admin\` grant and an administrator account. Every call runs as the signed-in administrator, so the server applies the same rules as the web settings: admin-tier accounts can only be changed by a super admin, nobody can promote themselves or change their own activation, and demo mode locks account changes.

## Accounts
- \`list_users\` and \`get_user\` read accounts. Levels: 0 guest, 1 user, 2 admin, 3 super admin.
- \`update_user\` changes level, enabled state or email. Disabling an account (\`enabled: false\`) blocks sign-in without deleting data.
- \`set_user_activation\` sets \`permanent\`, \`until\` (Unix seconds) or \`disabled\`.
- \`revoke_user_access\` signs an account out everywhere (\`sessions\`) or removes its Subsonic passwords and API keys (\`credentials\`).

## Activation codes
- \`create_activation_code\`: \`permanent\`; \`duration\` with \`durationDays\`; or \`window\` with \`windowStart\`/\`windowEnd\` in Unix seconds. Set \`maxUses\` for shared invites and a \`note\` saying who it is for.
- \`list_activation_codes\` shows uses and state; \`revoke_activation_code\` stops further redemption.

## Permissions
\`list_permissions\` reads the matrix per level. \`update_permissions\` takes entries \`{ level, name, enabled }\` for levels 0-2. Level 3 always has everything and hard-locked permissions stay off.

## Any other endpoint
1. \`list_api_endpoints\` (optionally with a \`prefix\` such as \`/edgesonic/features\`) lists what \`call_api\` can reach.
2. \`call_api\` with \`method\`, \`path\`, \`query\` and a JSON \`body\`. Replace \`:name\` path segments with values.
3. Read before writing: fetch the current state with a GET, change one thing, then read it back.

Sign-in, credential, OAuth grant and stored-secret endpoints are deliberately unreachable. Confirm destructive operations (deleting users, maintenance resets, purges) with the person before calling them, and report exactly what changed.
`;

const catalogs = new Map<boolean, Promise<SkillCatalog>>();

function catalog(admin: boolean): Promise<SkillCatalog> {
  let ready = catalogs.get(admin);
  if (!ready) {
    const files: Record<string, string> = { "library-curation/SKILL.md": LIBRARY_SKILL };
    if (admin) files["server-administration/SKILL.md"] = ADMIN_SKILL;
    ready = SkillsExtension.load(memorySkillFiles(files), { prefix: "edgesonic", strict: true, cacheHint: { ttlMs: 60 * 60 * 1000, cacheScope: "private" } });
    ready.catch(() => catalogs.delete(admin));
    catalogs.set(admin, ready);
  }
  return ready;
}

export async function attachSkills(server: McpServer, admin: boolean): Promise<void> {
  (await catalog(admin)).attach(server);
}
