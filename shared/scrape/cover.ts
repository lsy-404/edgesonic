// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

const MAX_COVER_BYTES = 200_000;
const COVER_HOSTS = ["lrc.leisiyu.dev", "music.126.net", "y.qq.com"];
const COVER_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

function sniffImageMime(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
  if (bytes.length >= 6) {
    const signature = String.fromCharCode(...bytes.subarray(0, 6));
    if (signature === "GIF87a" || signature === "GIF89a") return "image/gif";
  }
  if (bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" &&
      String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") return "image/webp";
  return undefined;
}

export async function readBoundedImage(url: string, signal: AbortSignal, fetcher: typeof fetch) {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return undefined; }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port || !COVER_HOSTS.some((host) => parsed.hostname === host || parsed.hostname.endsWith(`.${host}`))) {
    return undefined;
  }

  let response: Response;
  const options = { signal, redirect: "error", credentials: "omit" } as const;
  try { response = await fetcher(parsed.toString(), options); }
  catch { return undefined; }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  const mime = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const declaredSize = Number(response.headers.get("content-length"));
  if (!COVER_MIME_TYPES.has(mime) || (Number.isFinite(declaredSize) && declaredSize > MAX_COVER_BYTES)) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }

  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_COVER_BYTES) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    return undefined;
  }
  if (size === 0) return undefined;
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  if (sniffImageMime(bytes) !== mime) return undefined;
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return { data: btoa(binary), mime };
}
