// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

import { computed, ref, shallowRef, watch } from "vue";
import { currentOfflineOwner, offlineOwner, parseXmlAttrs } from "../api";
import {
  OFFLINE_MAX_BYTES, OFFLINE_MAX_COLLECTION_TRACKS, OFFLINE_MAX_TRACK_BYTES, OfflineError, offlineCollectionKey,
  readDeviceOfflineUsage, readOfflineAudioSize, readOfflineCatalog, readOfflineTrack, recordOfflineTrack,
  writeOfflineCollection, type OfflineCatalog, type OfflineCollection, type OfflineFailure, type OfflineKind,
  type OfflineSelection, type OfflineTrack,
} from "./offlineMediaDb";

export type { OfflineCollection, OfflineFailure, OfflineKind, OfflineSelection, OfflineTrack } from "./offlineMediaDb";

interface OfflineDownloadAccess {
  verify: (signal: AbortSignal) => Promise<boolean>;
  downloadUrl: (id: string) => string;
}
type SelectionProvider = (signal: AbortSignal) => Promise<OfflineSelection>;
export interface OfflinePlaybackReference {
  owner: string;
  key: string;
}
interface OfflineTransfer {
  owner: string;
  key: string;
  title: string;
  total: number;
  completed: number;
  received: number;
  length: number | null;
  currentTrack: string;
}

const EMPTY: OfflineCatalog = { collections: [], savedTracks: new Set(), bytes: 0 };
const catalog = shallowRef<{ owner: string; data: OfflineCatalog } | null>(null);
const channel = typeof window !== "undefined" && typeof window.BroadcastChannel === "function"
  ? new window.BroadcastChannel("edgesonic-offline") : null;
export const offlineCatalogSnapshot = computed(() => catalog.value?.owner === offlineOwner.value ? catalog.value : null);
export const offlineCatalog = computed(() => offlineCatalogSnapshot.value?.data ?? EMPTY);
export const offlineTransfer = ref<OfflineTransfer | null>(null);
export const offlineError = ref<{ key: string; failure: OfflineFailure } | null>(null);
let activeController: AbortController | null = null;
let catalogRevision = 0;

export async function refreshOfflineCatalog(): Promise<void> {
  const owner = currentOfflineOwner();
  if (!owner) return;
  const request = ++catalogRevision;
  try {
    const next = await readOfflineCatalog(owner);
    if (request === catalogRevision && currentOfflineOwner() === owner) {
      catalog.value = { owner, data: next };
    }
  } catch {
    if (request === catalogRevision && currentOfflineOwner() === owner) {
      offlineError.value = { key: "", failure: "unavailable" };
    }
  }
}

watch(offlineOwner, () => {
  activeController?.abort();
  catalogRevision++;
  catalog.value = null;
  offlineError.value = null;
  offlineTransfer.value = null;
  if (currentOfflineOwner()) void refreshOfflineCatalog();
}, { flush: "sync" });

if (channel) channel.onmessage = () => { void refreshOfflineCatalog(); };

export function makeOfflineSelection(
  kind: OfflineKind, id: string, title: string, tracks: ReadonlyArray<OfflineTrack>,
): OfflineSelection {
  return {
    kind, id, title,
    tracks: tracks.filter((track) => !!track.id).map(({ id, title, artist, album, duration }) => ({
      id, title, artist, album, duration: Number.isFinite(duration) ? duration : 0,
    })),
  };
}

export async function reloadOfflineSelection(
  selection: Pick<OfflineSelection, "kind" | "id">,
  fetchXml: (path: string, params: Record<string, string>, signal: AbortSignal) => Promise<string>,
  signal: AbortSignal,
): Promise<OfflineSelection> {
  const album = selection.kind === "album";
  const xml = await fetchXml(album ? "getAlbum" : "getPlaylist", { id: selection.id }, signal);
  const root = parseXmlAttrs(xml, album ? "album" : "playlist")[0];
  if (!root?.id || /status=["']failed["']/.test(xml)) throw new OfflineError("downloadFailed");
  const tracks = parseXmlAttrs(xml, album ? "song" : "entry").map((entry) => ({
    id: entry.id || "",
    title: entry.title || "",
    artist: entry.artist || "",
    album: entry.album || (album ? root.name || "" : ""),
    duration: Number(entry.duration) || 0,
  }));
  if (!tracks.some((track) => track.id) && Number(root.songCount) > 0) throw new OfflineError("downloadFailed");
  return makeOfflineSelection(selection.kind, selection.id, root.name || "", tracks);
}

function ensureOwner(owner: string, signal?: AbortSignal): void {
  signal?.throwIfAborted();
  if (!owner || currentOfflineOwner() !== owner) throw new OfflineError("accessDenied");
}

function failureOf(error: unknown): OfflineFailure {
  if (error instanceof OfflineError) return error.kind;
  if (error instanceof DOMException && error.name === "QuotaExceededError") return "capacity";
  return "downloadFailed";
}

async function withOfflineWrite(run: () => Promise<void>): Promise<void> {
  if (!navigator.locks) throw new OfflineError("unavailable");
  await navigator.locks.request("edgesonic-offline-library", { ifAvailable: true }, async (lock) => {
    if (!lock) throw new OfflineError("busy");
    await run();
  });
}

const AUDIO_MIME: Record<string, string> = {
  mp3: "audio/mpeg", flac: "audio/flac", ogg: "audio/ogg", opus: "audio/ogg",
  m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav", aiff: "audio/aiff",
  alac: "audio/mp4", ape: "audio/ape", dsf: "audio/dsd", wma: "audio/x-ms-wma",
};

function responseAudioType(response: Response): string {
  const contentType = (response.headers.get("Content-Type") || "").split(";", 1)[0].trim().toLowerCase();
  if (contentType.startsWith("audio/")) return contentType;
  if (contentType === "application/ogg") return "audio/ogg";
  if (contentType && contentType !== "application/octet-stream") return "";
  const filename = response.headers.get("Content-Disposition") ?? "";
  const suffix = /\.([a-z0-9]+)["']?$/i.exec(filename)?.[1].toLowerCase();
  return suffix ? AUDIO_MIME[suffix] ?? "" : "";
}

async function downloadAudio(
  owner: string,
  id: string,
  access: OfflineDownloadAccess,
  signal: AbortSignal,
  progress: (bytes: number, total: number | null) => void,
): Promise<Blob> {
  const [usage, previous, space] = await Promise.all([
    readDeviceOfflineUsage(),
    readOfflineAudioSize(owner, id),
    navigator.storage?.estimate?.().catch(() => null) ?? null,
  ]);
  const appSpace = OFFLINE_MAX_BYTES - usage + previous;
  const browserSpace = space?.quota === undefined || space.usage === undefined
    ? Infinity : Math.max(0, space.quota - space.usage);
  const headroom = Math.min(appSpace, browserSpace);
  if (headroom <= 0) throw new OfflineError("capacity");
  const url = new URL(access.downloadUrl(id), location.origin);
  if (url.origin !== location.origin) throw new OfflineError("invalidMedia");
  ensureOwner(owner, signal);
  const response = await fetch(url, {
    signal,
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    headers: { "X-EdgeSonic-Offline-Owner": owner },
  });
  const mime = responseAudioType(response);
  const contentLength = Number(response.headers.get("Content-Length"));
  const total = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : null;
  function problem(): OfflineFailure | null {
    if (response.status === 401 || response.status === 403) return "accessDenied";
    if (response.status !== 200 || !response.body) return "downloadFailed";
    if (!mime || (typeof Audio === "function" && !new Audio().canPlayType(mime))) return "invalidMedia";
    if (total !== null && total > OFFLINE_MAX_TRACK_BYTES) return "trackTooLarge";
    if (total !== null && total > headroom) return "capacity";
    return null;
  }
  const reject = problem();
  if (reject) {
    await response.body?.cancel().catch(() => {});
    throw new OfflineError(reject);
  }
  let received = 0;
  let lastUpdate = 0;
  const stream = response.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      ensureOwner(owner, signal);
      received += chunk.byteLength;
      if (received > OFFLINE_MAX_TRACK_BYTES) throw new OfflineError("trackTooLarge");
      if (received > headroom) throw new OfflineError("capacity");
      const now = performance.now();
      if (now - lastUpdate >= 100) {
        progress(received, total);
        lastUpdate = now;
      }
      controller.enqueue(chunk);
    },
  }));
  const blob = await new Response(stream, { headers: { "Content-Type": mime } }).blob();
  if (blob.size === 0 || (total !== null && response.headers.get("Content-Encoding") === null && total !== blob.size)) {
    throw new OfflineError("downloadFailed");
  }
  progress(blob.size, total);
  ensureOwner(owner, signal);
  return blob;
}

export async function saveOfflineCollection(
  requested: OfflineSelection,
  access: OfflineDownloadAccess,
  action: "save" | "continue" | "update",
  reload?: SelectionProvider,
): Promise<void> {
  const owner = currentOfflineOwner();
  const key = offlineCollectionKey(requested.kind, requested.id);
  if (!owner || activeController) return;
  const controller = new AbortController();
  activeController = controller;
  const { signal } = controller;
  offlineError.value = null;
  offlineTransfer.value = {
    owner, key, title: requested.title, total: 0, completed: 0, received: 0, length: null, currentTrack: "",
  };
  void navigator.storage?.persist?.().catch(() => false);

  try {
    await withOfflineWrite(async () => {
      const verified = await access.verify(signal);
      ensureOwner(owner, signal);
      if (!verified) throw new OfflineError("accessDenied");
      const stored = await readOfflineCatalog(owner);
      const existing = stored.collections.find((collection) => collection.key === key);
      const selection = action === "continue" && existing ? existing : reload ? await reload(signal) : requested;
      if (offlineCollectionKey(selection.kind, selection.id) !== key) throw new OfflineError("downloadFailed");
      const tracks = new Map(selection.tracks.map((track) => [track.id, track]));
      if (selection.tracks.length > OFFLINE_MAX_COLLECTION_TRACKS) throw new OfflineError("tooManyTracks");
      if (tracks.size === 0 && action !== "update") throw new OfflineError("invalidMedia");
      const pending = action === "continue" && existing ? existing.pending.slice()
        : [...tracks.keys()].filter((id) => action === "update" || !stored.savedTracks.has(id));
      const manifest: OfflineCollection = {
        ...makeOfflineSelection(selection.kind, selection.id, selection.title, selection.tracks),
        owner, key, pending, failure: null, updatedAt: Date.now(),
      };
      ensureOwner(owner, signal);
      await writeOfflineCollection(owner, key, manifest);
      const progress = offlineTransfer.value;
      if (!progress) return;
      progress.title = selection.title;
      progress.total = tracks.size;
      progress.completed = tracks.size - pending.length;
      await refreshOfflineCatalog();
      let failure: OfflineFailure | null = null;
      for (const id of pending.slice()) {
        ensureOwner(owner, signal);
        progress.currentTrack = tracks.get(id)?.title ?? "";
        progress.received = 0;
        progress.length = null;
        try {
          const blob = await downloadAudio(owner, id, access, signal, (bytes, total) => {
            progress.received = bytes;
            progress.length = total;
          });
          const bytes = await recordOfflineTrack(owner, key, id, blob);
          manifest.pending = manifest.pending.filter((item) => item !== id);
          progress.completed++;
          if (catalog.value?.owner === owner) {
            catalogRevision++;
            const { collections, savedTracks } = catalog.value.data;
            catalog.value = {
              owner,
              data: {
                bytes,
                savedTracks: new Set(savedTracks).add(id),
                collections: collections.map((row) => row.key === key ? { ...manifest } : row),
              },
            };
          }
          channel?.postMessage("changed");
        } catch (error) {
          if (signal.aborted) throw error;
          const currentFailure = failureOf(error);
          failure = currentFailure;
          if (currentFailure === "capacity" || currentFailure === "accessDenied" || currentFailure === "unavailable") break;
        }
      }
      ensureOwner(owner, signal);
      if (failure) {
        manifest.failure = failure;
        await writeOfflineCollection(owner, key, manifest);
        offlineError.value = { key, failure };
      }
    });
  } catch (error) {
    if (!signal.aborted && currentOfflineOwner() === owner) {
      offlineError.value = { key, failure: failureOf(error) };
    }
  } finally {
    if (activeController === controller) {
      activeController = null;
      offlineTransfer.value = null;
    }
    if (currentOfflineOwner() === owner) {
      await refreshOfflineCatalog();
      channel?.postMessage("changed");
    }
  }
}

export function stopOfflineSave(key: string): void {
  if (offlineTransfer.value?.key === key) activeController?.abort();
}

export async function removeOfflineCollection(key: string): Promise<void> {
  const owner = currentOfflineOwner();
  if (!owner) return;
  offlineError.value = null;
  try {
    await withOfflineWrite(async () => {
      ensureOwner(owner);
      await writeOfflineCollection(owner, key);
    });
    await refreshOfflineCatalog();
    channel?.postMessage("changed");
  } catch (error) {
    if (currentOfflineOwner() === owner) offlineError.value = { key, failure: failureOf(error) };
  }
}

export async function offlinePlaybackBlob(reference: OfflinePlaybackReference, id: string): Promise<Blob | null> {
  if (currentOfflineOwner() !== reference.owner) return null;
  try {
    const blob = await readOfflineTrack(reference.owner, reference.key, id);
    return currentOfflineOwner() === reference.owner ? blob : null;
  } catch {
    return null;
  }
}
