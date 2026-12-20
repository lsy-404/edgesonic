// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

import { parseStorageUri } from "../adapters";
import { encodePath, parseMultistatus, stripTrailingSlash } from "../endpoints/storage/scan";
import { srcBaseUrl, type SourceRow } from "./slices";
import { splitEntryPath } from "./storageObjects";
import { findR2EntryByUri } from "./storageResolver";

export async function listWebdavFolder(src: SourceRow, path: string) {
  const baseUrl = srcBaseUrl(src);
  const basePath = stripTrailingSlash(new URL(baseUrl).pathname);
  const url = baseUrl + "/" + (path ? encodePath(path) + "/" : "");
  const resp = await fetch(url, {
    method: "PROPFIND",
    headers: {
      Authorization: `Basic ${btoa(`${src.username || ""}:${src.password || ""}`)}`,
      Depth: "1",
      "Content-Type": "application/xml",
    },
    body: `<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getcontenttype/><d:getlastmodified/></d:prop></d:propfind>`,
  });
  if (!resp.ok && resp.status !== 207) {
    throw new Error(`PROPFIND failed: HTTP ${resp.status}`);
  }

  return parseMultistatus(await resp.text(), basePath)
    .filter((e) => e.path !== path && e.path !== "");
}

export interface MediaFolder {
  track: string;
  names: string[];
  hasOtherAlbums(albumId: string): Promise<boolean>;
  read(name: string, limit: number): Promise<Uint8Array | null>;
}

export async function mediaFolder(env: Env, storageUri: string, scannedNames?: string[]): Promise<MediaFolder | null> {
  const uri = parseStorageUri(storageUri);
  if (uri.scheme === "r2") {
    const audio = await findR2EntryByUri(env.DB, storageUri);
    if (audio?.kind !== "file") return null;
    const { parentPath, displayName } = splitEntryPath(audio.path);
    const rows = await env.DB.prepare(
      `SELECT e.path, o.physical_key FROM storage_entries e
       JOIN storage_objects o ON o.id = e.object_id
       WHERE e.source_id = ? AND e.parent_id IS ? AND e.kind = 'file'`,
    ).bind(audio.source_id, audio.parent_id).all<{ path: string; physical_key: string }>();
    const keys = new Map<string, string>();
    for (const entry of rows.results) {
      const file = splitEntryPath(entry.path);
      if (file.parentPath === parentPath) keys.set(file.displayName, entry.physical_key);
    }
    return {
      track: displayName,
      names: [...keys.keys()],
      async hasOtherAlbums(albumId) {
        return !!await env.DB.prepare(
          `SELECT 1 FROM storage_entries e
           JOIN song_instances si ON si.id = e.instance_id
           JOIN song_masters sm ON sm.id = si.master_id
           WHERE e.source_id = ? AND e.parent_id IS ? AND si.missing = 0
             AND sm.album_id NOT IN (?, 'pending-uploads') LIMIT 1`,
        ).bind(audio.source_id, audio.parent_id, albumId).first();
      },
      async read(name, limit) {
        const key = keys.get(name);
        if (!key) return null;
        const object = await env.MUSIC_BUCKET.get(key);
        if (!object) return null;
        return readLimited(object.body, object.size, limit);
      },
    };
  }
  if (uri.scheme !== "webdav") return null;
  const src = await env.DB.prepare(
    "SELECT id, base_url, username, password, root_path FROM storage_sources WHERE id = ? AND type = 'webdav' AND enabled = 1",
  ).bind(uri.sourceId).first<SourceRow>();
  if (!src) return null;
  const { parentPath, displayName } = splitEntryPath(uri.path);
  const prefix = parentPath ? parentPath + "/" : "";
  const names = scannedNames ?? (await listWebdavFolder(src, parentPath))
    .filter(entry => !entry.isDir && entry.path.startsWith(prefix) && !entry.path.slice(prefix.length).includes("/"))
    .map(entry => entry.path.slice(prefix.length));
  return {
    track: displayName,
    names,
    async hasOtherAlbums(albumId) {
      const base = `webdav://${src.id}/${prefix}`;
      return !!await env.DB.prepare(
        `SELECT 1 FROM song_instances si JOIN song_masters sm ON sm.id = si.master_id
         WHERE si.source_id = ? AND si.missing = 0 AND sm.album_id NOT IN (?, 'pending-uploads')
           AND substr(si.storage_uri, 1, length(?)) = ?
           AND instr(substr(si.storage_uri, length(?) + 1), '/') = 0 LIMIT 1`,
      ).bind(src.id, albumId, base, base, base).first();
    },
    async read(name, limit) {
      if (!name || name.includes("/") || name === ".." || name === ".") return null;
      const response = await fetch(srcBaseUrl(src) + "/" + encodePath(prefix + name), {
        headers: { Authorization: `Basic ${btoa(`${src.username || ""}:${src.password || ""}`)}` },
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        return null;
      }
      return readLimited(response.body, Number(response.headers.get("Content-Length")), limit);
    },
  };
}

async function readLimited(body: ReadableStream<Uint8Array>, size: number, maxBytes: number): Promise<Uint8Array | null> {
  if (size > maxBytes) {
    await body.cancel();
    return null;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          return null;
        }
        chunks.push(value);
      }
    }
  } catch {
    return null;
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  if (total === 0) return null;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) { out.set(c, pos); pos += c.byteLength; }
  return out;
}
