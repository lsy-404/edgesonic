// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

const DATABASE = "edgesonic-offline-library";
const COLLECTIONS = "collections";
const AUDIO = "audio";
const USAGE = "usage";
export const OFFLINE_MAX_BYTES = 1024 * 1024 * 1024;
export const OFFLINE_MAX_TRACK_BYTES = 256 * 1024 * 1024;
export const OFFLINE_MAX_COLLECTION_TRACKS = 2000;

export type OfflineKind = "album" | "playlist";
export type OfflineFailure = "unavailable" | "busy" | "capacity" | "trackTooLarge" | "downloadFailed" | "accessDenied" | "invalidMedia" | "tooManyTracks";
export interface OfflineTrack {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
}
export interface OfflineSelection {
  kind: OfflineKind;
  id: string;
  title: string;
  tracks: OfflineTrack[];
}
export interface OfflineCollection extends OfflineSelection {
  owner: string;
  key: string;
  pending: string[];
  updatedAt: number;
  failure: OfflineFailure | null;
}
interface StoredAudio {
  owner: string;
  id: string;
  blob: Blob;
}
interface OwnerUsage {
  owner: string;
  bytes: number;
}

function deviceBytes(usage: OwnerUsage[]): number {
  return usage.reduce((total, row) => total + row.bytes, 0);
}

export interface OfflineCatalog {
  collections: OfflineCollection[];
  savedTracks: Set<string>;
  bytes: number;
}

export class OfflineError extends Error {
  constructor(public readonly kind: OfflineFailure) {
    super(kind);
  }
}

let connection: Promise<IDBDatabase> | undefined;
function database(): Promise<IDBDatabase> {
  if (!connection) {
    connection = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new OfflineError("unavailable"));
        return;
      }
      const request = indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore(COLLECTIONS, { keyPath: ["owner", "key"] }).createIndex("owner", "owner");
        db.createObjectStore(AUDIO, { keyPath: ["owner", "id"] }).createIndex("owner", "owner");
        db.createObjectStore(USAGE, { keyPath: "owner" });
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new OfflineError("unavailable"));
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          connection = undefined;
        };
        resolve(db);
      };
    }).catch((error) => {
      connection = undefined;
      throw error;
    });
  }
  return connection;
}

function resultOf<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function afterRequests(requests: IDBRequest[], callback: () => void): void {
  if (requests.length === 0) {
    callback();
    return;
  }
  let remaining = requests.length;
  for (const request of requests) {
    request.onsuccess = () => {
      remaining--;
      if (remaining === 0) callback();
    };
  }
}

async function write(
  operation: (tx: IDBTransaction, fail: (error: OfflineError) => void) => void,
): Promise<void> {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([COLLECTIONS, AUDIO, USAGE], "readwrite");
    let reason: OfflineError | undefined;
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(reason ?? tx.error ?? new OfflineError("unavailable"));
    const fail = (error: OfflineError) => {
      reason = error;
      tx.abort();
    };
    try {
      operation(tx, fail);
    } catch (error) {
      tx.abort();
      reject(error);
    }
  });
}

export function offlineCollectionKey(kind: OfflineKind, id: string): string {
  return `${kind}:${id}`;
}

export async function readOfflineCatalog(owner: string): Promise<OfflineCatalog> {
  const db = await database();
  const tx = db.transaction([COLLECTIONS, AUDIO, USAGE]);
  const [collections, keys, usage] = await Promise.all([
    resultOf(tx.objectStore(COLLECTIONS).index("owner").getAll(owner)) as Promise<OfflineCollection[]>,
    resultOf(tx.objectStore(AUDIO).index("owner").getAllKeys(owner)) as Promise<[string, string][]>,
    resultOf(tx.objectStore(USAGE).get(owner)) as Promise<OwnerUsage | undefined>,
  ]);
  return {
    collections: collections.sort((a, b) => b.updatedAt - a.updatedAt),
    savedTracks: new Set(keys.map(([, id]) => id)),
    bytes: usage?.bytes ?? 0,
  };
}

export async function readDeviceOfflineUsage(): Promise<number> {
  const db = await database();
  return deviceBytes(await resultOf(db.transaction(USAGE).objectStore(USAGE).getAll()));
}

export async function writeOfflineCollection(owner: string, key: string, next?: OfflineCollection): Promise<void> {
  if (next && (owner !== next.owner || key !== next.key)) throw new OfflineError("accessDenied");
  await write((tx) => {
    const collections = tx.objectStore(COLLECTIONS);
    const audio = tx.objectStore(AUDIO);
    const usage = tx.objectStore(USAGE);
    const records = collections.index("owner").getAll(owner);
    const used = usage.get(owner);
    afterRequests([records, used], () => {
      const existing = records.result as OfflineCollection[];
      const current = existing.find((collection) => collection.key === key);
      if (next) collections.put(next);
      else collections.delete([owner, key]);
      if (!current) return;

      const preserved = new Set((next?.tracks ?? []).map((track) => track.id));
      for (const collection of existing) {
        if (collection.key === key) continue;
        for (const track of collection.tracks) preserved.add(track.id);
      }
      const removed = new Set(current.tracks.map((track) => track.id).filter((id) => !preserved.has(id)));
      if (!removed.size) return;
      const blobs = [...removed].map((id) => audio.get([owner, id]));
      afterRequests(blobs, () => {
        let bytes = used.result?.bytes ?? 0;
        for (const request of blobs) {
          const record = request.result as StoredAudio | undefined;
          if (!record) continue;
          bytes -= record.blob.size;
          audio.delete([owner, record.id]);
        }
        if (bytes > 0) usage.put({ owner, bytes });
        else usage.delete(owner);
      });
    });
  });
}

export async function recordOfflineTrack(
  owner: string, key: string, id: string, blob: Blob,
): Promise<number> {
  let bytes = 0;
  await write((tx, fail) => {
    const audio = tx.objectStore(AUDIO);
    const collections = tx.objectStore(COLLECTIONS);
    const usage = tx.objectStore(USAGE);
    const previous = audio.get([owner, id]);
    const current = collections.get([owner, key]);
    const totals = usage.getAll();
    afterRequests([previous, current, totals], () => {
      const collection = current.result as OfflineCollection | undefined;
      if (!collection?.pending.includes(id)) {
        fail(new OfflineError("accessDenied"));
        return;
      }
      const oldAudio = previous.result as StoredAudio | undefined;
      const delta = blob.size - (oldAudio?.blob.size ?? 0);
      if (deviceBytes(totals.result) + delta > OFFLINE_MAX_BYTES) {
        fail(new OfflineError("capacity"));
        return;
      }
      audio.put({ owner, id, blob } satisfies StoredAudio);
      bytes = (totals.result.find((row: OwnerUsage) => row.owner === owner)?.bytes ?? 0) + delta;
      usage.put({ owner, bytes });
      collection.pending = collection.pending.filter((item) => item !== id);
      collection.failure = null;
      collection.updatedAt = Date.now();
      collections.put(collection);
    });
  });
  return bytes;
}

export async function readOfflineTrack(owner: string, key: string, id: string): Promise<Blob | null> {
  const db = await database();
  const tx = db.transaction([COLLECTIONS, AUDIO]);
  const [collection, record] = await Promise.all([
    resultOf(tx.objectStore(COLLECTIONS).get([owner, key])) as Promise<OfflineCollection | undefined>,
    resultOf(tx.objectStore(AUDIO).get([owner, id])) as Promise<StoredAudio | undefined>,
  ]);
  return collection?.tracks.some((track) => track.id === id) ? record?.blob ?? null : null;
}

export async function readOfflineAudioSize(owner: string, id: string): Promise<number> {
  const db = await database();
  const record: StoredAudio | undefined = await resultOf(db.transaction(AUDIO).objectStore(AUDIO).get([owner, id]));
  return record?.blob.size ?? 0;
}
