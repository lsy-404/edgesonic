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

// Byte-level copy between storage adapters, shared by the crossCopy endpoint
// and the R2 release job.

import { getS3Config, type StorageAdapter, type StreamResult } from "../adapters/index";
import { createR2Adapter } from "../adapters/r2";
import { createS3Adapter } from "../adapters/s3";
import { createSubsonicAdapter } from "../adapters/subsonic";
import { urlAdapter } from "../adapters/url";
import { createWebDAVAdapter } from "../adapters/webdav";
import { r2TrashBlocksDirectRead } from "./storageTrash";

export class CopyError extends Error {
  constructor(readonly status: 400 | 404 | 502, message: string) {
    super(message);
  }
}

export interface CopyDestination {
  uri: string;
  put: NonNullable<StorageAdapter["put"]>;
}

export async function adapterForUri(env: Env, uri: string): Promise<StorageAdapter> {
  const colon = uri.indexOf("://");
  if (colon < 0) throw new CopyError(400, "Invalid srcUri: missing scheme");
  const scheme = uri.slice(0, colon);
  switch (scheme) {
    case "r2":
      if (await r2TrashBlocksDirectRead(env.DB, uri.slice(colon + 3))) throw new CopyError(404, "Source file not found");
      return createR2Adapter(env.MUSIC_BUCKET);
    case "webdav":
      return createWebDAVAdapter(env.DB, env);
    case "s3": {
      const config = await getS3Config(env.DB, uri.slice(colon + 3).split("/")[0]);
      if (!config) throw new CopyError(404, "S3 source not found or disabled");
      return createS3Adapter(config);
    }
    case "url":
      return urlAdapter;
    case "subsonic":
      return createSubsonicAdapter(env.DB, {}, env);
    default:
      throw new CopyError(400, `Unknown source scheme: ${scheme}`);
  }
}

export async function openCopySource(env: Env, srcUri: string): Promise<StreamResult & { body: ReadableStream<Uint8Array> }> {
  const stream = await (await adapterForUri(env, srcUri)).stream(srcUri);
  if (!stream.body || stream.statusCode >= 400) {
    throw new CopyError(502, `Source stream failed with status ${stream.statusCode}`);
  }
  return stream as StreamResult & { body: ReadableStream<Uint8Array> };
}

// destPath is relative to the source root (WebDAV) or to the bucket prefix (S3).
export async function remoteDestination(
  env: Env,
  source: { id: string; type: "webdav" | "s3" },
  destPath: string,
): Promise<CopyDestination> {
  if (source.type === "webdav") {
    return { uri: `webdav://${source.id}/${destPath}`, put: createWebDAVAdapter(env.DB, env).put! };
  }
  const config = await getS3Config(env.DB, source.id);
  if (!config) throw new CopyError(404, `Destination source not found or disabled: ${source.id}`);
  const prefix = config.prefix.replace(/^\/+|\/+$/g, "");
  return {
    uri: `s3://${source.id}/${prefix ? `${prefix}/` : ""}${destPath}`,
    put: createS3Adapter(config).put!,
  };
}

// S3 rejects chunked uploads, so known lengths go through FixedLengthStream.
export async function copyStream(source: StreamResult & { body: ReadableStream<Uint8Array> }, destination: CopyDestination): Promise<void> {
  const body = source.contentLength && destination.uri.startsWith("s3://")
    ? source.body.pipeThrough(new FixedLengthStream(source.contentLength))
    : source.body;
  await destination.put(destination.uri, body, source.contentType);
}

// Reads one byte to learn the stored size and ETag without downloading the object.
export async function probeStoredObject(env: Env, uri: string): Promise<{ size: number; etag: string | null } | null> {
  const stream = await (await adapterForUri(env, uri)).stream(uri, "bytes=0-0");
  await stream.body?.cancel().catch(() => {});
  if (!stream.body || stream.statusCode >= 400) return null;
  const total = stream.contentRange?.match(/\/(\d+)$/)?.[1];
  const size = total ? Number(total) : stream.statusCode === 200 ? stream.contentLength : null;
  return size === null || !Number.isFinite(size) ? null : { size, etag: stream.etag ?? null };
}
