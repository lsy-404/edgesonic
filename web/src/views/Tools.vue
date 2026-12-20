
<script setup lang="ts">
// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { isSmartPlaylistId } from "../../../shared/smartPlaylists";
import { ref, computed, onMounted } from "vue";
import { useI18n } from "vue-i18n";
import { useAuth } from "../api";
import { mapConcurrent } from "../lib/concurrency";
import { canRebuildLibraryStats, type LibraryStatsResponse } from "../lib/libraryStats";
import Icon from "../components/Icon.vue";
import { normalizeForMatch } from "../lib/trackMatch";
import { FluentSwitch } from "@platform-kit/fluent/vue";
import { R2_IA_USD_PER_GB_MONTH, R2_STANDARD_RATES, r2StandardPricePerGb } from "../../../shared/r2Pricing";

const { t, locale } = useI18n();
const { isSuperAdmin, isAdmin, isUser, isGuest, hasPerm, username: currentUsername, edgesonicPost, edgesonicFetch, storagePost, rescanSongs, md5, signedParams, restUrl } = useAuth();
const canRepairLibraryStats = computed(() => canRebuildLibraryStats(isAdmin.value, hasPerm("maintenance_reclaim")));
const libraryStats = ref<LibraryStatsResponse | null>(null);
const libraryStatsLoading = ref(false);
const libraryStatsRebuilding = ref(false);
const libraryStatsUpdatedAt = computed(() => {
  const updatedAt = libraryStats.value?.updatedAt;
  return updatedAt ? new Date(updatedAt * 1000).toLocaleString() : t("tools.libraryStats.neverUpdated");
});

async function loadLibraryStats(showError = false) {
  if (libraryStatsLoading.value || libraryStatsRebuilding.value) return;
  libraryStatsLoading.value = true;
  try {
    const data = JSON.parse(await edgesonicFetch("stats/library")) as LibraryStatsResponse & { error?: string };
    if (!data.ok) throw new Error(data.error || "stats unavailable");
    libraryStats.value = data;
  } catch (error) {
    if (showError) showToast(t("tools.libraryStats.failed", { error: error instanceof Error ? error.message : String(error) }), "error");
  } finally {
    libraryStatsLoading.value = false;
  }
}

async function rebuildLibraryStats() {
  if (libraryStatsRebuilding.value || libraryStatsLoading.value || !canRepairLibraryStats.value) return;
  libraryStatsRebuilding.value = true;
  try {
    const data = JSON.parse(await edgesonicPost("stats/library/rebuild", {})) as LibraryStatsResponse & { error?: string };
    if (!data.ok) throw new Error(data.error || "stats rebuild failed");
    if (!data.ready) throw new Error(t("tools.libraryStats.notReady"));
    libraryStats.value = data;
    showToast(t("tools.libraryStats.rebuildDone"));
  } catch (error) {
    showToast(t("tools.libraryStats.failed", { error: error instanceof Error ? error.message : String(error) }), "error");
  } finally {
    libraryStatsRebuilding.value = false;
  }
}
const legacyR2Running = ref(false);
const legacyR2DeleteOld = ref(false);
const legacyR2Progress = ref<{ copied: number; indexed: number; deleted: number; errors: number } | null>(null);
const legacyR2Errors = ref<Array<{ key: string; error: string }>>([]);

async function runLegacyR2Migration() {
  if (legacyR2Running.value) return;
  legacyR2Running.value = true;
  legacyR2Errors.value = [];
  const totals = { copied: 0, indexed: 0, deleted: 0, errors: 0 };
  legacyR2Progress.value = { ...totals };
  let cursor: string | undefined;
  try {
    for (;;) {
      const data = JSON.parse(await storagePost("files/migrate-r2", { cursor, deleteLegacy: legacyR2DeleteOld.value })) as {
        copied?: number; indexed?: number; deleted?: number; errors?: Array<{ key: string; error: string }>;
        nextCursor: string | null; complete: boolean; error?: string;
      };
      if (data.error && data.nextCursor === undefined) throw new Error(data.error);
      totals.copied += data.copied ?? 0;
      totals.indexed += data.indexed ?? 0;
      totals.deleted += data.deleted ?? 0;
      totals.errors += data.errors?.length ?? 0;
      if (data.errors?.length) legacyR2Errors.value.push(...data.errors);
      legacyR2Progress.value = { ...totals };
      if (data.complete || !data.nextCursor) break;
      cursor = data.nextCursor;
    }
    showToast(totals.errors ? t("tools.legacyR2.doneWithErrors", { count: totals.errors }) : t("tools.legacyR2.done"), totals.errors ? "error" : "success");
    void loadStorageStats();
  } catch (error) {
    showToast(t("tools.legacyR2.failed", { error: error instanceof Error ? error.message : String(error) }), "error");
  } finally {
    legacyR2Running.value = false;
  }
}

interface StorageRow { source_type: string; count: number; bytes: number }
interface StorageStats { breakdown: StorageRow[]; r2CoverCount: number; r2CoverBytes: number; r2IaBytes: number; freeAllocationGb: number }
const storageStats = ref<StorageStats | null>(null);
const storageLoading = ref(false);
const freeAllocInput = ref(10);
const freeAllocSaving = ref(false);
const R2_RATE_CHANGE_AT = R2_STANDARD_RATES[0].from;
const r2PricePerGb = computed(() => r2StandardPricePerGb());
const r2RateChangePending = Date.now() < R2_RATE_CHANGE_AT;
const r2Row = computed(() => storageStats.value?.breakdown.find((r) => r.source_type === "r2") ?? { source_type: "r2", count: 0, bytes: 0 });
const r2TotalBytes = computed(() => r2Row.value.bytes + (storageStats.value?.r2CoverBytes ?? 0));
const r2Gb = computed(() => r2TotalBytes.value / 1024 ** 3);
const r2IaBytes = computed(() => Math.min(storageStats.value?.r2IaBytes ?? 0, r2TotalBytes.value));
const billableGb = computed(() => Math.max(0, (r2TotalBytes.value - r2IaBytes.value) / 1024 ** 3 - freeAllocInput.value));
const monthlyCost = computed(() => billableGb.value * r2PricePerGb.value + (r2IaBytes.value / 1024 ** 3) * R2_IA_USD_PER_GB_MONTH);

async function loadStorageStats() {
  storageLoading.value = true;
  try {
    const text = await edgesonicFetch("stats/storage");
    const data = JSON.parse(text) as { ok?: boolean } & Partial<StorageStats>;
    if (data.ok) {
      storageStats.value = { breakdown: data.breakdown ?? [], r2CoverCount: data.r2CoverCount ?? 0, r2CoverBytes: data.r2CoverBytes ?? 0, r2IaBytes: data.r2IaBytes ?? 0, freeAllocationGb: data.freeAllocationGb ?? 10 };
      freeAllocInput.value = storageStats.value.freeAllocationGb;
    }
  } catch { /* */ } finally { storageLoading.value = false; }
}

async function saveFreeAlloc() {
  freeAllocSaving.value = true;
  try { await edgesonicPost("features/updateString", { key: "r2_free_allocation_gb", value: String(freeAllocInput.value) }); } catch { /* */ } finally { freeAllocSaving.value = false; }
}

interface OrphanSong {
  masterId: string; title: string; albumId: string; artistId: string; createdAt: number;
  instanceCount: number; suffix: string | null; totalSize: number; tagScanned: number;
  missing: boolean; ghost: boolean;
}
const orphanSongs = ref<OrphanSong[]>([]);
const orphanLoading = ref(false);
const orphanSelected = ref<string[]>([]);
const orphanSelectedSet = computed(() => new Set(orphanSelected.value));
const orphanAllSelected = computed(() => orphanSongs.value.length > 0 && orphanSelected.value.length === orphanSongs.value.length);
const orphanRescanBusy = ref(false);
const orphanDeleteBusy = ref(false);
const orphanDeleteDone = ref(0);

async function loadOrphanSongs() {
  orphanLoading.value = true;
  try {
    const data = JSON.parse(await edgesonicFetch("maintenance/orphanSongs")) as { ok?: boolean; songs?: OrphanSong[] };
    orphanSongs.value = data.songs ?? [];
    const stillPresent = new Set(orphanSongs.value.map((s) => s.masterId));
    orphanSelected.value = orphanSelected.value.filter((id) => stillPresent.has(id));
  } catch {
    orphanSongs.value = [];
  } finally {
    orphanLoading.value = false;
  }
}

function toggleOrphanSelect(id: string) {
  const idx = orphanSelected.value.indexOf(id);
  if (idx >= 0) orphanSelected.value.splice(idx, 1);
  else orphanSelected.value.push(id);
}
function toggleOrphanAll() {
  orphanSelected.value = orphanAllSelected.value ? [] : orphanSongs.value.map((s) => s.masterId);
}

async function rescanSelectedOrphans() {
  if (!orphanSelected.value.length || orphanRescanBusy.value) return;
  orphanRescanBusy.value = true;
  try {
    const res = await rescanSongs(orphanSelected.value);
    showToast(res.ok ? t("tools.orphan.rescued", { n: res.dispatched ?? 0 }) : t("tools.orphan.rescanFailed", { error: res.error || "unknown" }), res.ok ? "success" : "error");
    orphanSelected.value = [];
    await loadOrphanSongs();
  } catch (e) {
    showToast(t("tools.orphan.rescanFailed", { error: e instanceof Error ? e.message : String(e) }), "error");
  } finally {
    orphanRescanBusy.value = false;
  }
}

async function deleteSelectedOrphans() {
  if (!orphanSelected.value.length || orphanDeleteBusy.value || orphanRescanBusy.value) return;
  const ids = [...orphanSelected.value];
  if (!confirm(t("tools.orphan.confirmDelete", { n: ids.length }))) return;
  orphanDeleteBusy.value = true;
  orphanDeleteDone.value = 0;
  try {
    let deleted = 0;
    // Each file can have several copies and separate storage operations within D1's request budget.
    for (let i = 0; i < ids.length; i += 2) {
      const masterIds = ids.slice(i, i + 2);
      const data = JSON.parse(await edgesonicPost("maintenance/orphanSongs/delete", { masterIds })) as
        { ok?: boolean; deleted?: number; error?: string };
      if (!data.ok) throw new Error(data.error || "unknown");
      deleted += data.deleted ?? 0;
      orphanDeleteDone.value += masterIds.length;
    }
    const failed = ids.length - deleted;
    const suffix = failed ? t("tools.orphan.deletedFailedSuffix", { n: failed }) : "";
    showToast(t("tools.orphan.deleted", { n: deleted, failed: suffix }), failed ? "error" : "success");
  } catch (e) {
    showToast(t("tools.orphan.deleteFailed", { error: e instanceof Error ? e.message : String(e) }), "error");
  } finally {
    await loadOrphanSongs();
    orphanDeleteBusy.value = false;
  }
}

function formatOrphanDate(unixSec: number): string {
  return new Date(unixSec * 1000).toLocaleString();
}

// ---- Peer sync (per-user, non-guest): favourites/playlists ↔ one peer ----
type SyncPlaylistScope = "own" | "own_public" | "custom";
const syncEnabled = ref(false);
const syncUrl = ref("");
const syncUsername = ref("");
const syncPassword = ref("");
const syncPasswordSet = ref(false);
const syncPlaylistScope = ref<SyncPlaylistScope>("own");
const syncPlaylistNamesInput = ref("");
const syncBusy = ref(false);
async function loadSyncConfig() {
  if (isGuest.value) return;
  try {
    const data = JSON.parse(await edgesonicFetch("sync/config")) as {
      ok: boolean; enabled?: boolean; url?: string; username?: string; passwordSet?: boolean;
      playlistScope?: SyncPlaylistScope; playlistNames?: string[];
    };
    if (!data.ok) return;
    syncEnabled.value = !!data.enabled;
    syncUrl.value = data.url || "";
    syncUsername.value = data.username || "";
    syncPasswordSet.value = !!data.passwordSet;
    syncPlaylistScope.value = data.playlistScope === "own_public" || data.playlistScope === "custom" ? data.playlistScope : "own";
    syncPlaylistNamesInput.value = Array.isArray(data.playlistNames) ? data.playlistNames.join(", ") : "";
  } catch { /* leave defaults */ }
}
async function saveSyncConfig(nextEnabled?: boolean) {
  if (syncBusy.value) return;
  syncBusy.value = true;
  try {
    const names = syncPlaylistNamesInput.value
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const body: Record<string, unknown> = {
      url: syncUrl.value.trim(),
      username: syncUsername.value.trim(),
      playlistScope: syncPlaylistScope.value,
      playlistNames: names,
    };
    if (syncPassword.value) body.password = syncPassword.value;
    if (typeof nextEnabled === "boolean") body.enabled = nextEnabled;
    const data = JSON.parse(await edgesonicPost("sync/config", body)) as { ok: boolean; error?: string };
    if (!data.ok) throw new Error(data.error || "save failed");
    if (typeof nextEnabled === "boolean") syncEnabled.value = nextEnabled;
    if (syncPassword.value) { syncPasswordSet.value = true; syncPassword.value = ""; }
    showToast(t("settings.common.sync.saved"));
  } catch (e) {
    showToast(`${t("settings.common.sync.saveFailed")}: ${e instanceof Error ? e.message : String(e)}`, "error");
  } finally {
    syncBusy.value = false;
  }
}

onMounted(() => {
  void loadStorageStats();
  void loadOrphanSongs();
  void loadLibraryStats();
  if (!isGuest.value) void loadSyncConfig();
});

const toast = ref({ show: false, msg: "", type: "success" });
function showToast(msg: string, type = "success") {
  toast.value = { show: true, msg, type };
  setTimeout(() => { toast.value.show = false; }, 3000);
}

type SectionKey = "libraryStats" | "migrate" | "peerSync" | "storage" | "orphanSongs";
const open = ref<Record<SectionKey, boolean>>({ libraryStats: false, migrate: false, peerSync: false, storage: false, orphanSongs: false });
function toggleSection(key: SectionKey) { open.value[key] = !open.value[key]; }
const migrateMode = ref<"clone" | "push">("clone");

interface CloneForm { url: string; username: string; password: string; }
const cloneForm = ref<CloneForm>({ url: "", username: "", password: "" });
const cloneMetadataEnabled = ref(false);
const cloneAudioEnabled = ref(false);
const cloneAudioMode = ref<"browser" | "worker">("browser");
const cloneStarredEnabled = ref(true);
const clonePlaylistsEnabled = ref(true);
const cloneUserMode = ref<"current" | "specified" | "all">("current");
const cloneTargetUsername = ref("");
const cloneProxyEnabled = ref(true);
const clonePlaylistOnly = ref(false);
const cloneStarredOnly = ref(false);
const CLONE_ENTRY_CHUNK = 300;
const cloneRunning = ref(false);
const cloneCancelRequested = ref(false);
const cloneFilterSongIds = ref<Set<string> | null>(null);

interface CloneProgress {
  total: number;
  done: number;
  failed: number;
  status: "idle" | "running" | "done" | "error" | "skipped";
  message: string;
}
function newCloneProgress(): CloneProgress {
  return { total: 0, done: 0, failed: 0, status: "idle", message: "" };
}
const cloneStages = ref({
  metadata: newCloneProgress(),
  audio: newCloneProgress(),
  playlists: newCloneProgress(),
  starred: newCloneProgress(),
  users: newCloneProgress(),
});
const cloneLog = ref<string[]>([]);
function cloneLogPush(line: string) {
  cloneLog.value.push(line);
  if (cloneLog.value.length > 500) cloneLog.value.splice(0, cloneLog.value.length - 500);
}

interface CloneCache { metadataDone: string[]; audioDone: string[] }
function cloneCacheKey(): string {
  return "edgesonic_clone_cache_" + md5(cloneForm.value.url.trim().toLowerCase());
}
function cloneSourceKey(): string {
  return md5(cloneForm.value.url.trim().toLowerCase());
}
function loadCloneCache(): { metadataDone: Set<string>; audioDone: Set<string> } {
  try {
    const raw = sessionStorage.getItem(cloneCacheKey());
    if (!raw) return { metadataDone: new Set(), audioDone: new Set() };
    const parsed = JSON.parse(raw) as CloneCache;
    return {
      metadataDone: new Set(parsed.metadataDone || []),
      audioDone: new Set(parsed.audioDone || []),
    };
  } catch {
    return { metadataDone: new Set(), audioDone: new Set() };
  }
}
let cloneCache = { metadataDone: new Set<string>(), audioDone: new Set<string>() };
let cloneCacheDirty = false;
let cloneCacheFlushTimer: ReturnType<typeof setTimeout> | null = null;
function saveCloneCacheNow() {
  cloneCacheDirty = false;
  try {
    sessionStorage.setItem(cloneCacheKey(), JSON.stringify({
      metadataDone: Array.from(cloneCache.metadataDone),
      audioDone: Array.from(cloneCache.audioDone),
    } satisfies CloneCache));
  } catch {
    // sessionStorage full/disabled — resume just won't work next time, not fatal.
  }
}
function markCloneCacheDirty() {
  cloneCacheDirty = true;
  if (cloneCacheFlushTimer) return;
  cloneCacheFlushTimer = setTimeout(() => {
    cloneCacheFlushTimer = null;
    if (cloneCacheDirty) saveCloneCacheNow();
  }, 1000);
}
const cloneCacheClearedAt = ref(0); // bump to re-render the "N cached" hint after clearing
function clearCloneCache() {
  if (cloneCacheFlushTimer) { clearTimeout(cloneCacheFlushTimer); cloneCacheFlushTimer = null; }
  try { sessionStorage.removeItem(cloneCacheKey()); } catch { /* ignore */ }
  cloneCache = { metadataDone: new Set(), audioDone: new Set() };
  cloneCacheDirty = false;
  cloneCacheClearedAt.value = Date.now();
  showToast(t("settings.common.clone.cacheCleared"));
}
const cloneCacheCounts = computed(() => {
  void cloneCacheClearedAt.value; // dependency: recompute after clearCloneCache()
  void cloneForm.value.url;
  const c = loadCloneCache();
  return { metadata: c.metadataDone.size, audio: c.audioDone.size };
});

const CLONE_METADATA_CONCURRENCY = 4;
const CLONE_AUDIO_CONCURRENCY = 3;

function cloneSignedParamsFor(username: string, password: string, extra?: Record<string, string>): URLSearchParams {
  const s = Array.from({ length: 10 }, () => Math.random().toString(36)[2]).join("");
  return new URLSearchParams({
    u: username,
    t: md5(password + s),
    s,
    v: "1.16.1",
    c: "EdgeSonicClone",
    f: "json",
    ...extra,
  });
}
function cloneSignedParams(extra?: Record<string, string>): URLSearchParams {
  return cloneSignedParamsFor(cloneForm.value.username, cloneForm.value.password, extra);
}

function cloneUpstreamUrlFor(username: string, password: string, path: string, params?: Record<string, string>): string {
  const base = cloneForm.value.url.replace(/\/+$/, "");
  return `${base}/rest/${path}?${cloneSignedParamsFor(username, password, params).toString()}`;
}
function cloneUpstreamUrl(path: string, params?: Record<string, string>): string {
  return cloneUpstreamUrlFor(cloneForm.value.username, cloneForm.value.password, path, params);
}

// Subsonic error code → short label. Table mirrors the canonical API codes.
const SUBSONIC_ERROR_CODES: Record<number, string> = {
  0: "Generic error",
  10: "Missing parameter",
  20: "Incompatible server version",
  30: "Not supported / trial expired",
  40: "Wrong username or password",
  50: "Not authorized",
  60: "Trial expired",
  70: "Data not found",
};

function extractSubsonicError(resp: any): { code: number; message: string } | null {
  if (!resp) return null;
  if (resp?._xml) {
    const m = /<error\s+code="(\d+)"\s+message="([^"]*)"/.exec(resp._xml)
      || /message="([^"]*)"\s+code="(\d+)"/.exec(resp._xml);
    if (m) {
      const code = Number(m[1] ?? m[2]);
      const message = m[2] ?? m[1] ?? "";
      return { code, message };
    }
    if (/status="failed"/.test(resp._xml)) {
      return { code: 0, message: "upstream returned status=failed (no error detail)" };
    }
    return null;
  }
  if (resp?.status === "failed" || resp?.status === "error") {
    const err = resp?.error;
    if (err && typeof err === "object") {
      const code = Number(err.code ?? 0);
      const message = String(err.message ?? "");
      return { code: Number.isFinite(code) ? code : 0, message };
    }
    if (typeof err === "string") {
      return { code: 0, message: err };
    }
    return { code: 0, message: "upstream returned status=failed (no error detail)" };
  }
  return null;
}

function subsonicErrorMessage(err: { code: number; message: string }): string {
  const label = SUBSONIC_ERROR_CODES[err.code] ?? `error ${err.code}`;
  return err.message ? `${label}: ${err.message}` : label;
}

async function cloneFetchJsonAs(username: string, password: string, path: string, params?: Record<string, string>): Promise<any> {
  const resp = cloneProxyEnabled.value
    ? await fetch("/edgesonic/clone/proxy", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          upstreamUrl: cloneForm.value.url,
          username, password,
          path,
          params: params || {},
          binary: false,
        }),
      })
    : await fetch(cloneUpstreamUrlFor(username, password, path, params));
  const text = await resp.text();
  let parsed: any;
  try {
    const json = JSON.parse(text);
    parsed = json?.["subsonic-response"] ?? json;
  } catch {
    parsed = { _xml: text };
  }
  const subErr = extractSubsonicError(parsed);
  if (subErr) {
    throw new Error(`upstream ${path}: ${subsonicErrorMessage(subErr)}`);
  }
  // HTTP-level failure (e.g. upstream offline, 502) with a non-Subsonic body —
  // surface it instead of letting stages treat it as "0 items found".
  if (!cloneProxyEnabled.value && !resp.ok && !parsed?._xml && !parsed?.status) {
    throw new Error(`upstream ${path}: HTTP ${resp.status}`);
  }
  return parsed;
}
async function cloneFetchJson(path: string, params?: Record<string, string>): Promise<any> {
  return cloneFetchJsonAs(cloneForm.value.username, cloneForm.value.password, path, params);
}

function parseXmlChildren(xml: string, tag: string): Record<string, string>[] {
  const items: Record<string, string>[] = [];
  const re = new RegExp(`<${tag}\\s+([^>]+?)\\s*/?>`, "g");
  let m;
  while ((m = re.exec(xml))) {
    const attrs: Record<string, string> = {};
    const attrRe = /(\w+)="([^"]*)"/g;
    let am;
    while ((am = attrRe.exec(m[1]))) attrs[am[1]] = am[2];
    items.push(attrs);
  }
  return items;
}

function jget(node: any, key: string): string | undefined {
  if (node && typeof node === "object") {
    const v = node[key];
    if (typeof v === "string" || typeof v === "number") return String(v);
    // Some Subsonic servers wrap scalars in { _value: ... } — handle both.
    if (v && typeof v === "object" && "_value" in v) return String((v as any)._value);
  }
  return undefined;
}

function normalizeSongNode(song: any, album: any, artist: any): {
  artist: { id: string; name: string; sortName?: string | null };
  album: { id: string; name: string; sortName?: string | null; year?: number | null; genre?: string | null };
  song: {
    id: string; albumId: string; artistId: string; albumArtistId?: string | null;
    title: string; sortTitle?: string | null;
    track?: number | null; disc?: number | null;
    duration?: number | null; genre?: string | null;
    compilation?: number | null;
  };
  albumArtist?: { id: string; name: string; sortName?: string | null };
} {
  const artistName = jget(song, "artist") || jget(album, "artist") || jget(artist, "name") || "Unknown Artist";
  const albumArtistName = jget(song, "albumArtist") || jget(album, "artist") || artistName;
  const artistId = jget(song, "artistId") || jget(artist, "id") || "ar-" + simpleHash(artistName);
  const albumId = jget(song, "albumId") || jget(album, "id") || "al-" + simpleHash(albumArtistName + " " + (jget(album, "name") || "Unknown Album"));
  const albumArtistId = (jget(song, "albumArtistId") || "ar-" + simpleHash(albumArtistName)) ?? null;

  return {
    artist: {
      id: artistId,
      name: artistName,
      sortName: artistName.toLowerCase(),
    },
    album: {
      id: albumId,
      name: jget(album, "name") || jget(song, "album") || "Unknown Album",
      sortName: (jget(album, "name") || jget(song, "album") || "Unknown Album").toLowerCase(),
      year: numOr(jget(album, "year") || jget(song, "year"), null),
      genre: jget(album, "genre") || jget(song, "genre") || null,
    },
    song: {
      id: jget(song, "id") || "sm-clone-" + simpleHash(artistName + (jget(song, "title") || "") + albumId),
      albumId,
      artistId,
      albumArtistId: albumArtistId === artistId ? null : albumArtistId,
      title: jget(song, "title") || "Unknown Title",
      sortTitle: (jget(song, "title") || "Unknown Title").toLowerCase(),
      track: numOr(jget(song, "track"), null),
      disc: numOr(jget(song, "discNumber"), null),
      duration: numOr(jget(song, "duration"), null),
      genre: jget(song, "genre") || null,
      compilation: jget(album, "isCompilation") === "true" ? 1 : 0,
    },
    albumArtist: albumArtistId && albumArtistId !== artistId
      ? { id: albumArtistId, name: albumArtistName, sortName: albumArtistName.toLowerCase() }
      : undefined,
  };
}

function numOr(v: string | undefined, fallback: number | null): number | null {
  if (v === undefined || v === null || v === "") return fallback;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

interface CloneSongRef {
  id?: string;
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  duration?: number | null;
  track?: number | null;
  disc?: number | null;
}

interface CloneStarredRef extends CloneSongRef {
  id: string;
  type: "song" | "album" | "artist";
  name?: string;
  year?: number | null;
  songCount?: number | null;
  starredAt?: number | null;
}

function cloneSongRefFromNode(node: any): CloneSongRef {
  return {
    id: jget(node, "id"),
    title: jget(node, "title"),
    artist: jget(node, "artist"),
    album: jget(node, "album"),
    albumArtist: jget(node, "albumArtist"),
    duration: numOr(jget(node, "duration"), null),
    track: numOr(jget(node, "track"), null),
    disc: numOr(jget(node, "discNumber") || jget(node, "disc"), null),
  };
}

function cloneStarredAt(node: any): number | null {
  const raw = jget(node, "starredAt") || jget(node, "starred");
  if (!raw) return null;
  const numeric = Number(raw);
  if (Number.isFinite(numeric)) return numeric > 10_000_000_000 ? Math.floor(numeric / 1000) : numeric;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
}

function simpleHash(input: string): string {
  // Reuse the project's md5 from api.ts for stable ids.
  return md5(input).substring(0, 10);
}

function sanitizePathPart(s: string, fallback: string): string {
  const cleaned = (s || "").replace(/[\/\\]+/g, "_").replace(/^\.+/, "").trim();
  return cleaned || fallback;
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

async function buildCloneFilterSet(): Promise<Set<string> | null> {
  if (!clonePlaylistOnly.value && !cloneStarredOnly.value) return null;
  const out = new Set<string>();

  if (clonePlaylistOnly.value) {
    const resp = await cloneFetchJson("getPlaylists");
    let playlists: any[] = [];
    if (resp?._xml) playlists = parseXmlChildren(resp._xml, "playlist");
    else {
      const raw = resp?.playlists?.playlist || [];
      playlists = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    }
    for (const p of playlists) {
      if (cloneCancelRequested.value) break;
      const id = jget(p, "id") || "";
      if (!id) continue;
      const detail = await cloneFetchJson("getPlaylist", { id });
      let entries: any[] = [];
      if (detail?._xml) entries = parseXmlChildren(detail._xml, "entry");
      else {
        const raw = detail?.playlist?.entry || detail?.entries?.entry || [];
        entries = Array.isArray(raw) ? raw : (raw ? [raw] : []);
      }
      for (const e of entries) {
        const sid = jget(e, "id") || e.id || "";
        if (sid) out.add(String(sid));
      }
    }
  }

  if (cloneStarredOnly.value) {
    const resp = await cloneFetchJson("getStarred2");
    let songs: any[] = [];
    if (resp?._xml) songs = parseXmlChildren(resp._xml, "song");
    else {
      const raw = resp?.starred2?.song || resp?.starred?.song || [];
      songs = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    }
    for (const s of songs) {
      const sid = jget(s, "id") || s.id || "";
      if (sid) out.add(String(sid));
    }
  }

  return out;
}

async function cloneMetadataStage() {
  const stage = cloneStages.value.metadata;
  // Writing metadata into the shared library is manage_users (admin) only.
  if (!cloneMetadataEnabled.value || !isAdmin.value) {
    stage.status = "skipped";
    stage.message = "disabled";
    return;
  }
  stage.status = "running";
  stage.message = "";
  const PAGE = 500;
  let offset = 0;
  const albumIds: { id: string; name: string; artist: string }[] = [];
  // year/genre live on the album-list entry itself (Subsonic AlbumID3), so
  // this same paginated walk doubles as the metadata lookup search3 below
  // needs — no per-album getAlbum call required just to learn them.
  const albumMeta = new Map<string, { name: string; artist: string; year?: string; genre?: string }>();
  while (!cloneCancelRequested.value) {
    const resp = await cloneFetchJson("getAlbumList2", { type: "alphabeticalByName", size: String(PAGE), offset: String(offset) });
    let arr: Record<string, string>[] = [];
    if (resp?._xml) {
      arr = parseXmlChildren(resp._xml, "album");
    } else {
      const albums = resp?.albumList2?.album || resp?.albums?.album || [];
      arr = Array.isArray(albums) ? albums : (albums ? [albums] : []);
    }
    if (arr.length === 0) break;
    for (const a of arr) {
      const id = jget(a, "id") || "";
      const name = jget(a, "name") || "Unknown Album";
      const artist = jget(a, "artist") || jget(a, "artistId") || "";
      albumIds.push({ id, name, artist });
      if (id) albumMeta.set(id, { name, artist, year: jget(a, "year"), genre: jget(a, "genre") });
    }
    if (arr.length < PAGE) break;
    offset += PAGE;
  }
  cloneLogPush(`metadata: ${albumIds.length} album(s) discovered, scanning for songs…`);

  interface MetaItem { s: any; albumNode: any; artist: string }

  // search3 with an empty query is the "list everything" convention
  // this app's own Songs tab already relies on (Navidrome-compatible) — one
  // paginated walk gets every song directly, each entry already carrying
  // albumId/artistId/track/genre/duration/…, instead of one getAlbum
  // round-trip per album. For a library of e.g. 2000 albums that's the
  // difference between ~4 requests and ~2000.
  async function collectViaSearch3(): Promise<MetaItem[]> {
    const out: MetaItem[] = [];
    const SONG_PAGE = 500;
    let songOffset = 0;
    while (!cloneCancelRequested.value) {
      const resp = await cloneFetchJson("search3", {
        query: "", songCount: String(SONG_PAGE), songOffset: String(songOffset),
        albumCount: "0", artistCount: "0",
      });
      let songs: any[] = [];
      if (resp?._xml) {
        songs = parseXmlChildren(resp._xml, "song");
      } else {
        const raw = resp?.searchResult3?.song || resp?.searchResult2?.song || [];
        songs = Array.isArray(raw) ? raw : (raw ? [raw] : []);
      }
      if (songs.length === 0) break;
      for (const s of songs) {
        const sid = jget(s, "id") || "";
        if (cloneFilterSongIds.value && sid && !cloneFilterSongIds.value.has(sid)) continue;
        const aid = jget(s, "albumId") || "";
        const am = albumMeta.get(aid);
        out.push({
          s,
          albumNode: { id: aid, name: am?.name || jget(s, "album"), artist: am?.artist || jget(s, "artist"), year: am?.year, genre: am?.genre },
          artist: jget(s, "artist") || am?.artist || "",
        });
      }
      if (songs.length < SONG_PAGE) break;
      songOffset += SONG_PAGE;
    }
    return out;
  }

  // Fallback for upstreams that don't honor the empty-query convention
  // (some strict spec-only servers return zero results instead of "all").
  // Detected by getting nothing back from search3 despite having just
  // discovered real albums above — not proactive, so well-behaved upstreams
  // never pay for both walks.
  async function collectViaGetAlbum(): Promise<MetaItem[]> {
    const out: MetaItem[] = [];
    await mapConcurrent(albumIds, CLONE_METADATA_CONCURRENCY, async (meta) => {
      try {
        const albumResp = await cloneFetchJson("getAlbum", { id: meta.id });
        let albumNode: any = meta;
        let songs: any[] = [];
        if (albumResp?._xml) {
          // XML fallback — parse <album .../> and <song .../> siblings.
          const albumMatch = /<album\s+([^>]+?)\s*\/?>/.exec(albumResp._xml);
          if (albumMatch) {
            const attrs: Record<string, string> = {};
            const attrRe = /(\w+)="([^"]*)"/g;
            let am;
            while ((am = attrRe.exec(albumMatch[1]))) attrs[am[1]] = am[2];
            albumNode = attrs;
          }
          songs = parseXmlChildren(albumResp._xml, "song");
        } else {
          albumNode = albumResp?.album || albumNode;
          const raw = albumResp?.album?.song || albumResp?.songs?.song || [];
          songs = Array.isArray(raw) ? raw : (raw ? [raw] : []);
        }
        const keptSongs = cloneFilterSongIds.value
          ? songs.filter((s) => {
              const sid = jget(s, "id") || "";
              return !sid || cloneFilterSongIds.value!.has(sid);
            })
          : songs;
        for (const s of keptSongs) out.push({ s, albumNode, artist: meta.artist });
      } catch (e: unknown) {
        cloneLogPush(`metadata: [FAIL] album ${meta.name} (scan) — ${e instanceof Error ? e.message : String(e)}`);
      }
    }, () => cloneCancelRequested.value);
    return out;
  }

  let items: MetaItem[] = albumIds.length ? await collectViaSearch3() : [];
  if (items.length === 0 && albumIds.length > 0) {
    cloneLogPush(`metadata: search3 returned no songs despite ${albumIds.length} album(s) — falling back to per-album scan`);
    items = await collectViaGetAlbum();
  }

  stage.total = items.length;
  cloneLogPush(`metadata: ${items.length} song(s) to upload`);

  await mapConcurrent(items, CLONE_METADATA_CONCURRENCY, async ({ s, albumNode, artist }) => {
    const sid = jget(s, "id") || "";
    // Metadata is intentionally re-upserted even when cached so the backend can
    // refresh the source-scoped remote-id -> local-id map used by audio,
    // playlists and starred items.
    const payload = normalizeSongNode(s, albumNode, { id: "", name: artist });
    try {
      const data = JSON.parse(await edgesonicPost("clone/upsertMaster", { ...payload, sourceKey: cloneSourceKey() }));
      if (!data.ok) throw new Error(data.error || "upsertMaster rejected");
      stage.done++;
      if (sid) { cloneCache.metadataDone.add(sid); markCloneCacheDirty(); }
    } catch (e: unknown) {
      stage.failed++;
      cloneLogPush(`metadata: [FAIL] ${payload.song.title} — ${e instanceof Error ? e.message : String(e)}`);
    }
  // mapConcurrent's isCancelled param was never wired up here — it only
  // stopped a lane from picking up the *next* item, but nothing was even
  // passing it, so the cancel button had no effect on this stage at all.
  }, () => cloneCancelRequested.value);
  stage.status = cloneCancelRequested.value ? "skipped" : "done";
  stage.message = cloneCancelRequested.value ? "cancelled" : "";
}

async function cloneAudioStage() {
  const stage = cloneStages.value.audio;
  // Fetching audio bytes into R2 is manage_users (admin) only.
  if (!cloneAudioEnabled.value || !isAdmin.value) {
    stage.status = "skipped";
    stage.message = "disabled";
    return;
  }
  stage.status = "running";
  // We re-walk getAlbumList2 / getAlbum to get song ids + paths so the
  // browser doesn't need a separate "list of cloned masters" round-trip.
  // The upsertMaster stage already inserted the rows, so ingestAudio's
  // masterId lookup will succeed.
  const PAGE = 500;
  let offset = 0;
  const albumMetas: { id: string; name: string; artist: string }[] = [];
  while (!cloneCancelRequested.value) {
    const resp = await cloneFetchJson("getAlbumList2", { type: "alphabeticalByName", size: String(PAGE), offset: String(offset) });
    let albums: any[] = [];
    if (resp?._xml) {
      albums = parseXmlChildren(resp._xml, "album");
    } else {
      const raw = resp?.albumList2?.album || resp?.albums?.album || [];
      albums = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    }
    if (albums.length === 0) break;
    for (const a of albums) {
      albumMetas.push({
        id: jget(a, "id") || "",
        name: jget(a, "name") || "Unknown Album",
        artist: jget(a, "artist") || "Unknown Artist",
      });
    }
    if (albums.length < PAGE) break;
    offset += PAGE;
  }

  // The per-album getAlbum walk used to be a plain sequential `for`
  // loop with stage.total only set after everything had been fetched —
  // then it became concurrent and grew stage.total live as each album
  // resolved, but a total that keeps climbing while the row already reads
  // "running" is just a different kind of confusing (is it done counting
  // or not?). Collect fully first (still concurrent, so still fast) and
  // set stage.total exactly once, to its real final value.
  const allSongs: { id: string; title: string; album: string; albumId: string; artist: string; suffix: string; contentType: string; size: number; path: string }[] = [];
  await mapConcurrent(albumMetas, CLONE_METADATA_CONCURRENCY, async (meta) => {
    if (cloneCancelRequested.value) return;
    const detail = await cloneFetchJson("getAlbum", { id: meta.id });
    let songs: any[] = [];
    if (detail?._xml) {
      songs = parseXmlChildren(detail._xml, "song");
    } else {
      const raw = detail?.album?.song || detail?.songs?.song || [];
      songs = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    }
    const keptSongs = cloneFilterSongIds.value
      ? songs.filter((s) => {
          const sid = jget(s, "id") || "";
          return !sid || cloneFilterSongIds.value!.has(sid);
        })
      : songs;
    for (const s of keptSongs) {
      allSongs.push({
        id: jget(s, "id") || "",
        title: jget(s, "title") || "Unknown Title",
        album: meta.name,
        albumId: meta.id,
        artist: jget(s, "artist") || meta.artist,
        suffix: (jget(s, "suffix") || jget(s, "format") || "mp3").toLowerCase(),
        contentType: jget(s, "contentType") || suffixToMime((jget(s, "suffix") || "mp3").toLowerCase()),
        size: numOr(jget(s, "size"), 0) || 0,
        path: jget(s, "path") || "",
      });
    }
  }, () => cloneCancelRequested.value);
  stage.total = allSongs.length;
  cloneLogPush(`audio: ${allSongs.length} song(s) to fetch`);

  await mapConcurrent(allSongs, CLONE_AUDIO_CONCURRENCY, async (s) => {
    // Resume cache — this song's bytes already landed in R2 in a
    // previous run of this same upstream URL, skip re-fetching/re-uploading.
    if (s.id && cloneCache.audioDone.has(s.id)) {
      stage.done++;
      return;
    }
    const filename = `${sanitizePathPart(s.title, "track")}.${s.suffix}`;
    const artistDir = sanitizePathPart(s.artist, "Unknown Artist");
    const albumDir = sanitizePathPart(s.album, "Unknown Album");
    // Derive the masterId consistently with normalizeSongNode so the
    // backend's FK lookup matches the row inserted in stage 1. We use
    // the upstream album id directly when present — upsertMaster stored
    // under that same albumId.
    const realAlbumId = s.albumId || ("al-" + simpleHash(s.artist + " " + s.album));
    const realMasterId = s.id || ("sm-clone-" + simpleHash(s.artist + s.title + realAlbumId));

    if (cloneAudioMode.value === "worker") {
      // Server-side path: the Worker fetches the upstream bytes itself and
      // writes straight to R2 — no bytes ever pass through this browser.
      try {
        const data = JSON.parse(await edgesonicPost("clone/fetchAudioToR2", {
          upstreamUrl: cloneForm.value.url,
          username: cloneForm.value.username,
          password: cloneForm.value.password,
          songId: s.id,
          masterId: realMasterId,
          sourceKey: cloneSourceKey(),
          suffix: s.suffix,
          contentType: s.contentType,
          artist: artistDir,
          album: albumDir,
          filename,
          originalPath: s.path,
          size: s.size,
        }));
        if (!data.ok) throw new Error(data.error || "fetchAudioToR2 rejected");
        stage.done++;
        if (s.id) { cloneCache.audioDone.add(s.id); markCloneCacheDirty(); }
        cloneLogPush(`audio: [OK] ${s.artist} — ${s.title} (${fmtBytes(data.size || s.size || 0)}, worker)`);
      } catch (e: unknown) {
        stage.failed++;
        cloneLogPush(`audio: [FAIL] ${s.artist} — ${s.title} — ${e instanceof Error ? e.message : String(e)}`);
      }
      return;
    }

    // Browser path (default, more stable on flaky upstreams): fetch the
    // bytes here, then re-upload to ingestAudio.
    try {
      const streamUrl = cloneUpstreamUrl("stream", { id: s.id });
      const resp = cloneProxyEnabled.value
        ? await fetch("/edgesonic/clone/proxy", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              upstreamUrl: cloneForm.value.url,
              username: cloneForm.value.username,
              password: cloneForm.value.password,
              path: "stream",
              params: { id: s.id },
              binary: true,
            }),
          })
        : await fetch(streamUrl);
      if (!resp.ok) throw new Error(`stream ${resp.status}`);
      const buf = await resp.arrayBuffer();
      if (buf.byteLength === 0) throw new Error("empty body");
      const qs = new URLSearchParams({
        masterId: realMasterId,
        sourceKey: cloneSourceKey(),
        suffix: s.suffix,
        contentType: s.contentType,
        artist: artistDir,
        album: albumDir,
        filename,
        originalPath: s.path,
        size: String(s.size || buf.byteLength),
      });
      // Reuse the session-signed edgesonicPost path but with a binary body.
      // edgesonicPost builds JSON; we need a raw PUT here, so sign manually.
      const sp = signedParamsCloneEdge();
      const uploadResp = await fetch(`${EDGESONIC_CLONE_BASE}/clone/ingestAudio?${sp.toString()}&${qs.toString()}`, {
        method: "POST",
        headers: { "Content-Type": s.contentType },
        body: buf,
      });
      const data = await uploadResp.json().catch(() => ({ ok: false, error: "non-json" }));
      if (!data.ok) throw new Error(data.error || "ingestAudio rejected");
      stage.done++;
      if (s.id) { cloneCache.audioDone.add(s.id); markCloneCacheDirty(); }
      cloneLogPush(`audio: [OK] ${s.artist} — ${s.title} (${fmtBytes(buf.byteLength)})`);
    } catch (e: unknown) {
      stage.failed++;
      cloneLogPush(`audio: [FAIL] ${s.artist} — ${s.title} — ${e instanceof Error ? e.message : String(e)}`);
    }
  }, () => cloneCancelRequested.value);
  stage.status = cloneCancelRequested.value ? "skipped" : "done";
}

function signedParamsCloneEdge(): URLSearchParams {
  // useAuth() exposes signedParams; we just re-import it here.
  return signedParams();
}

const EDGESONIC_CLONE_BASE = "/edgesonic";

function suffixToMime(suffix: string): string {
  switch (suffix.toLowerCase()) {
    case "mp3":  return "audio/mpeg";
    case "m4a":  return "audio/mp4";
    case "aac":  return "audio/aac";
    case "opus": return "audio/opus";
    case "ogg":  return "audio/ogg";
    case "flac": return "audio/flac";
    case "wav":  return "audio/wav";
    default:     return "application/octet-stream";
  }
}

async function upsertPlaylistChunked(
  playlist: { id: string; name: string; owner: string; public: boolean; comment: string | null },
  entries: CloneSongRef[],
): Promise<{ unmatched: number }> {
  const chunks: CloneSongRef[][] = [];
  for (let i = 0; i < entries.length; i += CLONE_ENTRY_CHUNK) {
    chunks.push(entries.slice(i, i + CLONE_ENTRY_CHUNK));
  }
  // Always issue at least one call so an empty playlist still gets a header.
  if (chunks.length === 0) chunks.push([]);
  let localPlaylist = { ...playlist };
  let unmatched = 0;
  for (let ci = 0; ci < chunks.length; ci++) {
    if (cloneCancelRequested.value) return { unmatched };
    const data = JSON.parse(await edgesonicPost("clone/upsertPlaylist", {
      playlist: localPlaylist,
      entries: chunks[ci],
      append: ci > 0,
      sourceKey: cloneSourceKey(),
    }));
    if (!data.ok) throw new Error(data.error || "upsertPlaylist rejected");
    if (typeof data.playlistId === "string") localPlaylist = { ...localPlaylist, id: data.playlistId };
    unmatched += Number(data.unmatched) || 0;
  }
  return { unmatched };
}

async function upsertStarredChunked(
  userId: string,
  items: CloneStarredRef[],
): Promise<{ unmatched: number }> {
  let unmatched = 0;
  for (let i = 0; i < items.length; i += CLONE_ENTRY_CHUNK) {
    if (cloneCancelRequested.value) return { unmatched };
    const chunk = items.slice(i, i + CLONE_ENTRY_CHUNK);
    const data = JSON.parse(await edgesonicPost("clone/upsertStarred", {
      userId,
      items: chunk,
      sourceKey: cloneSourceKey(),
    }));
    if (!data.ok) throw new Error(data.error || "upsertStarred rejected");
    unmatched += Number(data.unmatched) || 0;
  }
  return { unmatched };
}

async function clonePlaylistsStage(targetUser: string) {
  const stage = cloneStages.value.playlists;
  if (!clonePlaylistsEnabled.value || cloneUserMode.value === "all") {
    stage.status = "skipped";
    return;
  }
  stage.status = "running";
  const resp = await cloneFetchJson("getPlaylists");
  let playlists: any[] = [];
  if (resp?._xml) {
    playlists = parseXmlChildren(resp._xml, "playlist");
  } else {
    const raw = resp?.playlists?.playlist || [];
    playlists = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  }
  playlists = playlists.filter((p) => !isSmartPlaylistId(jget(p, "id") || ""));
  stage.total = playlists.length;
  cloneLogPush(`playlists: ${playlists.length} playlist(s) → ${targetUser}`);

  for (const p of playlists) {
    if (cloneCancelRequested.value) break;
    try {
      const id = jget(p, "id") || "";
      const name = jget(p, "name") || "Untitled";
      const isPublic = jget(p, "public") === "true";
      const comment = jget(p, "comment") || null;
      // Fetch the full playlist to get entry ids.
      const detail = await cloneFetchJson("getPlaylist", { id });
      let entries: CloneSongRef[] = [];
      if (detail?._xml) {
        const songs = parseXmlChildren(detail._xml, "entry");
        entries = songs.map(cloneSongRefFromNode).filter((s) => s.id || s.title);
      } else {
        const raw = detail?.playlist?.entry || detail?.entries?.entry || [];
        const arr = Array.isArray(raw) ? raw : (raw ? [raw] : []);
        entries = arr.map(cloneSongRefFromNode).filter((s) => s.id || s.title);
      }
      const result = await upsertPlaylistChunked({ id, name, owner: targetUser, public: isPublic, comment }, entries);
      stage.done++;
      cloneLogPush(`playlists: [OK] ${name} (${entries.length - result.unmatched}/${entries.length} entries matched${result.unmatched ? `, ${result.unmatched} missed` : ""})`);
    } catch (e: unknown) {
      stage.failed++;
      cloneLogPush(`playlists: [FAIL] ${jget(p, "name") || "?"} — ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  stage.status = cloneCancelRequested.value ? "skipped" : "done";
}

async function cloneStarredStage(targetUser: string) {
  const stage = cloneStages.value.starred;
  if (!cloneStarredEnabled.value || cloneUserMode.value === "all") {
    stage.status = "skipped";
    return;
  }
  stage.status = "running";
  const resp = await cloneFetchJson("getStarred2");
  const items: CloneStarredRef[] = [];
  if (resp?._xml) {
    for (const s of parseXmlChildren(resp._xml, "song")) items.push({ ...cloneSongRefFromNode(s), id: s.id, type: "song", starredAt: cloneStarredAt(s) });
    for (const a of parseXmlChildren(resp._xml, "album")) items.push({ ...cloneSongRefFromNode(a), id: a.id, type: "album", name: a.name, artist: a.artist, year: numOr(a.year, null), songCount: numOr(a.songCount, null), starredAt: cloneStarredAt(a) });
    for (const ar of parseXmlChildren(resp._xml, "artist")) items.push({ ...cloneSongRefFromNode(ar), id: ar.id, type: "artist", name: ar.name, starredAt: cloneStarredAt(ar) });
  } else {
    const sr = resp?.starred2 || resp?.starred || {};
    for (const bucket of ["song", "album", "artist"] as const) {
      const raw = sr[bucket] || [];
      const arr = Array.isArray(raw) ? raw : (raw ? [raw] : []);
      for (const n of arr) {
        const id = jget(n, "id");
        if (!id) continue;
        if (bucket === "song") items.push({ ...cloneSongRefFromNode(n), id, type: bucket, starredAt: cloneStarredAt(n) });
        else if (bucket === "album") items.push({ ...cloneSongRefFromNode(n), id, type: bucket, name: jget(n, "name"), artist: jget(n, "artist"), year: numOr(jget(n, "year"), null), songCount: numOr(jget(n, "songCount"), null), starredAt: cloneStarredAt(n) });
        else items.push({ ...cloneSongRefFromNode(n), id, type: bucket, name: jget(n, "name"), starredAt: cloneStarredAt(n) });
      }
    }
  }
  stage.total = items.length;
  cloneLogPush(`starred: ${items.length} item(s) → ${targetUser}`);

  if (items.length > 0) {
    try {
      const result = await upsertStarredChunked(targetUser, items);
      stage.done = items.length - result.unmatched;
      stage.failed = result.unmatched;
      cloneLogPush(`starred: [OK] ${items.length - result.unmatched}/${items.length} applied${result.unmatched ? `, ${result.unmatched} missed` : ""}`);
    } catch (e: unknown) {
      stage.failed = items.length;
      stage.status = "error";
      stage.message = e instanceof Error ? e.message : String(e);
      cloneLogPush(`starred: [FAIL] ${stage.message}`);
      return;
    }
  }
  stage.status = cloneCancelRequested.value ? "skipped" : "done";
}

async function cloneUserStarredAndPlaylists(username: string, password: string): Promise<void> {
  if (cloneStarredEnabled.value) try {
    const resp = await cloneFetchJsonAs(username, password, "getStarred2");
    const items: CloneStarredRef[] = [];
    if (resp?._xml) {
      for (const s of parseXmlChildren(resp._xml, "song")) items.push({ ...cloneSongRefFromNode(s), id: s.id, type: "song", starredAt: cloneStarredAt(s) });
      for (const a of parseXmlChildren(resp._xml, "album")) items.push({ ...cloneSongRefFromNode(a), id: a.id, type: "album", name: a.name, artist: a.artist, year: numOr(a.year, null), songCount: numOr(a.songCount, null), starredAt: cloneStarredAt(a) });
      for (const ar of parseXmlChildren(resp._xml, "artist")) items.push({ ...cloneSongRefFromNode(ar), id: ar.id, type: "artist", name: ar.name, starredAt: cloneStarredAt(ar) });
    } else {
      const sr = resp?.starred2 || resp?.starred || {};
      for (const bucket of ["song", "album", "artist"] as const) {
        const raw = sr[bucket] || [];
        const arr = Array.isArray(raw) ? raw : (raw ? [raw] : []);
        for (const n of arr) {
          const id = jget(n, "id");
          if (!id) continue;
          if (bucket === "song") items.push({ ...cloneSongRefFromNode(n), id, type: bucket, starredAt: cloneStarredAt(n) });
          else if (bucket === "album") items.push({ ...cloneSongRefFromNode(n), id, type: bucket, name: jget(n, "name"), artist: jget(n, "artist"), year: numOr(jget(n, "year"), null), songCount: numOr(jget(n, "songCount"), null), starredAt: cloneStarredAt(n) });
          else items.push({ ...cloneSongRefFromNode(n), id, type: bucket, name: jget(n, "name"), starredAt: cloneStarredAt(n) });
        }
      }
    }
    if (items.length > 0) {
      const result = await upsertStarredChunked(username, items);
      cloneLogPush(`users: [OK] ${username} — ${items.length - result.unmatched}/${items.length} starred item(s)${result.unmatched ? `, ${result.unmatched} missed` : ""}`);
    }
  } catch (e: unknown) {
    cloneLogPush(`users: [FAIL] ${username} (starred) — ${e instanceof Error ? e.message : String(e)}`);
  }

  // Only playlists this user actually owns — a public playlist owned by
  // someone else but visible to them would otherwise get reprocessed once
  // per user who can see it; it gets handled on its real owner's own turn
  // through this same loop instead.
  if (clonePlaylistsEnabled.value) try {
    const resp = await cloneFetchJsonAs(username, password, "getPlaylists");
    let playlists: any[] = [];
    if (resp?._xml) {
      playlists = parseXmlChildren(resp._xml, "playlist");
    } else {
      const raw = resp?.playlists?.playlist || [];
      playlists = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    }
    let count = 0;
    for (const p of playlists) {
      if (cloneCancelRequested.value) break;
      const owner = jget(p, "owner") || username;
      if (owner !== username) continue;
      const id = jget(p, "id") || "";
      if (isSmartPlaylistId(id)) continue;
      const name = jget(p, "name") || "Untitled";
      const isPublic = jget(p, "public") === "true";
      const comment = jget(p, "comment") || null;
      const detail = await cloneFetchJsonAs(username, password, "getPlaylist", { id });
      let entries: CloneSongRef[] = [];
      if (detail?._xml) {
        const songs = parseXmlChildren(detail._xml, "entry");
        entries = songs.map(cloneSongRefFromNode).filter((s) => s.id || s.title);
      } else {
        const raw = detail?.playlist?.entry || detail?.entries?.entry || [];
        const arr = Array.isArray(raw) ? raw : (raw ? [raw] : []);
        entries = arr.map(cloneSongRefFromNode).filter((s) => s.id || s.title);
      }
      const result = await upsertPlaylistChunked({ id, name, owner: username, public: isPublic, comment }, entries);
      count++;
      if (result.unmatched) cloneLogPush(`users: ! ${username}/${name} — ${result.unmatched} playlist item(s) not matched by name`);
    }
    if (count > 0) cloneLogPush(`users: [OK] ${username} — ${count} playlist(s)`);
  } catch (e: unknown) {
    cloneLogPush(`users: [FAIL] ${username} (playlists) — ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function cloneUsersStage() {
  const stage = cloneStages.value.users;
  // The all-users flow (provision every upstream account + their data) is
  // super-admin only and only runs in the "all" target mode.
  if (cloneUserMode.value !== "all" || !isSuperAdmin.value) {
    stage.status = "skipped";
    stage.message = "disabled";
    return;
  }
  stage.status = "running";
  const resp = await cloneFetchJson("getUsers");
  let users: any[] = [];
  if (resp?._xml) {
    users = parseXmlChildren(resp._xml, "user");
  } else {
    const raw = resp?.users?.user || [];
    users = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  }
  stage.total = users.length;
  cloneLogPush(`users: ${users.length} user(s)`);

  for (const u of users) {
    if (cloneCancelRequested.value) break;
    try {
      const username = jget(u, "username") || "";
      const password = jget(u, "password") || "";
      const level = (jget(u, "adminRole") === "true" || jget(u, "isAdmin") === "true") ? 3 : 1;
      const enabled = jget(u, "disabled") !== "true";
      if (!username || !password) {
        stage.failed++;
        cloneLogPush(`users: [FAIL] ${username || "?"} — missing username/password (upstream must expose password)`);
        continue;
      }
      const data = JSON.parse(await edgesonicPost("clone/upsertUser", {
        user: { username, password, level, enabled },
        credentials: [{ password, label: "cloned" }],
      }));
      if (!data.ok) throw new Error(data.error || "upsertUser rejected");
      stage.done++;
      cloneLogPush(`users: [OK] ${username}`);
      // clonePlaylistsStage/cloneStarredStage above only ever cover the
      // single admin identity used to authenticate this whole run — skip
      // it here so its starred/playlists don't get pulled (and upserted)
      // twice.
      if (username !== cloneForm.value.username && !cloneCancelRequested.value) {
        await cloneUserStarredAndPlaylists(username, password);
      }
    } catch (e: unknown) {
      stage.failed++;
      cloneLogPush(`users: [FAIL] ${jget(u, "username") || "?"} — ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  stage.status = cloneCancelRequested.value ? "skipped" : "done";
}

async function runClone() {
  if (!isUser.value || cloneRunning.value) return;
  if (!cloneForm.value.url || !cloneForm.value.username || !cloneForm.value.password) {
    showToast(t("settings.common.clone.missingFields"), "error");
    return;
  }
  // Mode permission guards — early UX feedback; the backend enforces the same.
  if (cloneUserMode.value === "specified") {
    if (!isAdmin.value) { showToast(t("settings.common.clone.needManageUsers"), "error"); return; }
    if (!cloneTargetUsername.value.trim()) { showToast(t("settings.common.clone.needTargetUser"), "error"); return; }
  }
  if (cloneUserMode.value === "all" && !isSuperAdmin.value) {
    showToast(t("settings.common.clone.needSuperAdmin"), "error");
    return;
  }
  cloneRunning.value = true;
  cloneCancelRequested.value = false;
  cloneLog.value = [];
  cloneFilterSongIds.value = null;
  // clone can fetch+re-upload audio bytes through this browser
  // (browser mode); pause the background metadata pool for the duration so
  // it doesn't compete for bandwidth.
  // Reload from sessionStorage (not just reuse the module-level var) in
  // case the URL field changed since last load — cache is scoped per URL.
  cloneCache = loadCloneCache();
  if (cloneCache.metadataDone.size || cloneCache.audioDone.size) {
    cloneLogPush(`resume: ${cloneCache.metadataDone.size} metadata + ${cloneCache.audioDone.size} audio item(s) cached from a previous run, will be skipped`);
  }
  for (const k of Object.keys(cloneStages.value) as Array<keyof typeof cloneStages.value>) {
    cloneStages.value[k] = newCloneProgress();
  }
  try {
    // Ping upstream with a tiny request first so that wrong credentials /
    // offline upstreams surface before the clone "completes 0 items" and
    // confuse the user. getAlbumList2 size=1 is cheap and exercises the
    // full auth path on every Subsonic-compatible server.
    try {
      await cloneFetchJson("getAlbumList2", { type: "alphabeticalByName", size: "1" });
    } catch (pingErr: unknown) {
      const msg = pingErr instanceof Error ? pingErr.message : String(pingErr);
      cloneLogPush(`ping: [FAIL] ${msg}`);
      const text = t("settings.common.clone.pingFailed", { error: msg });
      showToast(text, "error");
      return;
    }
    cloneLogPush(`ping: [OK] upstream reachable, credentials accepted`);

    cloneFilterSongIds.value = await buildCloneFilterSet();
    if (cloneFilterSongIds.value) {
      cloneLogPush(`filter: enabled, ${cloneFilterSongIds.value.size} song id(s) allowed by playlists/starred rules`);
    }
    const target = cloneUserMode.value === "specified" ? cloneTargetUsername.value.trim() : currentUsername.value;
    // Wrap each stage so a Subsonic-level error (status=failed) thrown from
    // cloneFetchJson aborts only that stage and marks it error, instead of
    // silently treating "0 items" as success. Users-stage may legitimately
    // hit 50 (not super-admin on upstream) — log + continue.
    const runStage = async (name: string, fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        const stg = cloneStages.value[name as keyof typeof cloneStages.value];
        if (stg) {
          stg.status = "error";
          stg.message = msg;
        }
        cloneLogPush(`${name}: [FAIL] aborted — ${msg}`);
        throw e;
      }
    };
    try {
      await runStage("metadata", cloneMetadataStage);
      await runStage("audio", cloneAudioStage);
      await runStage("playlists", clonePlaylistsStage.bind(null, target));
      await runStage("starred", cloneStarredStage.bind(null, target));
    } catch (e: unknown) {
      // A stage aborted on an upstream error — log it but keep going for
      // users-stage, which has independent value (and may also surface its
      // own upstream error below).
      const msg = e instanceof Error ? e.message : String(e);
      cloneLogPush(`clone: continuing to users stage despite error — ${msg}`);
    }
    try {
      await runStage("users", cloneUsersStage);
    } catch {
      // users-stage already logged via runStage; don't fail the whole run.
    }
    showToast(t("settings.common.clone.done"));
  } catch (e: unknown) {
    showToast(`${t("settings.common.clone.failed")}: ${e instanceof Error ? e.message : String(e)}`, "error");
  }
  // Flush whatever the debounce timer hasn't written yet — matters most on
  // cancel/error, where the run stops well before the 1s debounce would.
  saveCloneCacheNow();
  cloneRunning.value = false;
}

function cancelClone() {
  cloneCancelRequested.value = true;
}

const pushRunning = ref(false);
const pushCancelRequested = ref(false);
const pushStages = ref({
  starred: newCloneProgress(),
  playlists: newCloneProgress(),
});
const pushMatchCache = new Map<string, string | null>();

function scorePushCandidate(
  local: { titleN: string; artistN: string; duration: number | null },
  cand: any,
): number {
  const ct = normalizeForMatch(jget(cand, "title"));
  const ca = normalizeForMatch(jget(cand, "artist"));
  const cd = parseInt(jget(cand, "duration") || "", 10);
  if (!ct || !local.titleN) return 0;
  let score = 0;
  if (ct === local.titleN) score += 0.6;
  else if (ct.includes(local.titleN) || local.titleN.includes(ct)) score += 0.35;
  else return 0; // title is mandatory — artist/duration alone never qualify
  if (local.artistN && ca) {
    if (ca === local.artistN) score += 0.25;
    else if (ca.includes(local.artistN) || local.artistN.includes(ca)) score += 0.12;
  }
  if (local.duration !== null && Number.isFinite(cd) && Math.abs(cd - local.duration) <= 3) score += 0.15;
  return score;
}

const PUSH_MATCH_THRESHOLD = 0.75;

async function matchUpstreamSong(
  title: string | undefined,
  artist: string | undefined,
  duration: number | null,
): Promise<{ id: string; score: number } | null> {
  const titleN = normalizeForMatch(title);
  if (!titleN) return null;
  const artistN = normalizeForMatch(artist);
  const cacheKey = `${titleN}|${artistN}`;
  if (pushMatchCache.has(cacheKey)) {
    const cached = pushMatchCache.get(cacheKey);
    return cached ? { id: cached, score: 1 } : null;
  }
  const resp = await cloneFetchJson("search3", {
    query: titleN, songCount: "10", albumCount: "0", artistCount: "0",
  });
  let cands: any[] = [];
  if (resp?._xml) {
    cands = parseXmlChildren(resp._xml, "song");
  } else {
    const raw = resp?.searchResult3?.song || [];
    cands = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  }
  let best: any = null;
  let bestScore = 0;
  for (const cand of cands) {
    const sc = scorePushCandidate({ titleN, artistN, duration }, cand);
    if (sc > bestScore) { bestScore = sc; best = cand; }
  }
  const id = bestScore >= PUSH_MATCH_THRESHOLD ? (jget(best, "id") || null) : null;
  pushMatchCache.set(cacheKey, id);
  return id ? { id, score: bestScore } : null;
}

async function localFetchXml(path: string, params?: Record<string, string>): Promise<string> {
  const resp = await fetch(restUrl(path, params));
  return resp.text();
}

function upstreamOk(resp: any): boolean {
  if (resp?._xml) return /status="ok"/.test(resp._xml);
  return resp?.status === "ok";
}

async function upstreamCreatePlaylist(name: string, songIds: string[]): Promise<boolean> {
  const sp = cloneSignedParams({ name });
  for (const id of songIds) sp.append("songId", id);
  const base = cloneForm.value.url.replace(/\/+$/, "");
  const resp = await fetch(`${base}/rest/createPlaylist?${sp.toString()}`);
  const text = await resp.text();
  try {
    const json = JSON.parse(text);
    return (json?.["subsonic-response"] ?? json)?.status === "ok";
  } catch {
    return /status="ok"/.test(text);
  }
}

async function pushStarredStage() {
  const stage = pushStages.value.starred;
  stage.status = "running";
  const xml = await localFetchXml("getStarred2");
  const songs = parseXmlChildren(xml, "song");
  stage.total = songs.length;
  cloneLogPush(`push starred: ${songs.length} local starred song(s)`);
  for (const s of songs) {
    if (pushCancelRequested.value) break;
    try {
      const m = await matchUpstreamSong(s.title, s.artist, numOr(s.duration, null));
      if (!m) {
        stage.failed++;
        cloneLogPush(`push starred: ？ no confident match — ${s.artist || "?"} — ${s.title || "?"}`);
        continue;
      }
      const resp = await cloneFetchJson("star", { id: m.id });
      if (!upstreamOk(resp)) throw new Error("upstream star rejected");
      stage.done++;
      cloneLogPush(`push starred: [OK] ${s.title} → ${m.id}`);
    } catch (e: unknown) {
      stage.failed++;
      cloneLogPush(`push starred: [FAIL] ${s.title || "?"} — ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  stage.status = pushCancelRequested.value ? "skipped" : "done";
}

async function pushPlaylistsStage() {
  const stage = pushStages.value.playlists;
  stage.status = "running";

  // Same-name playlists upstream are skipped, not merged — merging would need
  // a diff against upstream entries and risks clobbering someone's edits.
  const upResp = await cloneFetchJson("getPlaylists");
  let upNames: string[] = [];
  if (upResp?._xml) {
    upNames = parseXmlChildren(upResp._xml, "playlist").map((p) => p.name || "");
  } else {
    const raw = upResp?.playlists?.playlist || [];
    const arr = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    upNames = arr.map((p: any) => jget(p, "name") || "");
  }
  const existing = new Set(upNames.map((n) => n.toLowerCase()).filter(Boolean));

  const xml = await localFetchXml("getPlaylists");
  const playlists = parseXmlChildren(xml, "playlist").filter((p) => !isSmartPlaylistId(p.id || ""));
  stage.total = playlists.length;
  cloneLogPush(`push playlists: ${playlists.length} local playlist(s)`);

  for (const p of playlists) {
    if (pushCancelRequested.value) break;
    const name = p.name || "Untitled";
    try {
      if (existing.has(name.toLowerCase())) {
        stage.done++;
        cloneLogPush(`push playlists: → ${name} already exists upstream, skipped`);
        continue;
      }
      const detailXml = await localFetchXml("getPlaylist", { id: p.id });
      const entries = parseXmlChildren(detailXml, "entry");
      const ids: string[] = [];
      let missed = 0;
      for (const e of entries) {
        if (pushCancelRequested.value) break;
        const m = await matchUpstreamSong(e.title, e.artist, numOr(e.duration, null));
        if (m) ids.push(m.id);
        else {
          missed++;
          cloneLogPush(`push playlists: ？ ${name}: no match — ${e.artist || "?"} — ${e.title || "?"}`);
        }
      }
      if (pushCancelRequested.value) break;
      if (ids.length === 0) {
        stage.failed++;
        cloneLogPush(`push playlists: [FAIL] ${name} — 0/${entries.length} matched, not created`);
        continue;
      }
      if (!(await upstreamCreatePlaylist(name, ids))) throw new Error("upstream createPlaylist rejected");
      stage.done++;
      cloneLogPush(`push playlists: [OK] ${name} (${ids.length}/${entries.length} matched${missed ? `, ${missed} missed` : ""})`);
    } catch (e: unknown) {
      stage.failed++;
      cloneLogPush(`push playlists: [FAIL] ${name} — ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  stage.status = pushCancelRequested.value ? "skipped" : "done";
}

async function runPush() {
  if (!isSuperAdmin.value || pushRunning.value || cloneRunning.value) return;
  if (!cloneForm.value.url || !cloneForm.value.username || !cloneForm.value.password) {
    showToast(t("settings.common.clone.missingFields"), "error");
    return;
  }
  pushRunning.value = true;
  pushCancelRequested.value = false;
  pushMatchCache.clear();
  for (const k of Object.keys(pushStages.value) as Array<keyof typeof pushStages.value>) {
    pushStages.value[k] = newCloneProgress();
  }
  try {
    await pushStarredStage();
    await pushPlaylistsStage();
    showToast(t("settings.common.clone.done"));
  } catch (e: unknown) {
    showToast(`${t("settings.common.clone.failed")}: ${e instanceof Error ? e.message : String(e)}`, "error");
  }
  pushRunning.value = false;
}

function cancelPush() {
  pushCancelRequested.value = true;
}

function cloneStatusClass(status: CloneProgress["status"]): string {
  switch (status) {
    case "running": return "info";
    case "done":    return "success";
    case "error":   return "error";
    case "skipped": return "muted";
    default:        return "muted";
  }
}
</script>

<template>
  <div class="tools">
    <div class="page-header">
      <div>
        <div class="mono-label">{{ t("tools.label") }}</div>
        <h1 class="page-title">{{ t("tools.title") }}</h1>
        <p class="page-description">{{ t("tools.intro") }}</p>
      </div>
    </div>

    <div v-if="!isUser" class="empty-state">
      <div class="empty-state-icon"><Icon name="lock" /></div>
      <div>{{ t("tools.signInRequired") }}</div>
    </div>

    <template v-else>
      <section v-if="hasPerm('participate_work')" class="settings-section card tool-mode-entry">
        <RouterLink to="/work" class="tool-mode-entry-link">
          <span>
            <span class="section-title">{{ t("tools.workMode") }}</span>
            <span class="tool-mode-entry-desc">{{ t("tools.workModeDesc") }}</span>
          </span>
          <span aria-hidden="true">→</span>
        </RouterLink>
      </section>

      <section v-if="hasPerm('dispatch_work') || hasPerm('manage_sources')" class="settings-section card tool-mode-entry">
        <RouterLink to="/tools/jobs" class="tool-mode-entry-link"><span><span class="section-title">{{ locale === 'zh-CN' ? '后台任务' : 'Background jobs' }}</span><span class="tool-mode-entry-desc">{{ locale === 'zh-CN' ? '查看工作队列、扫描和转码状态' : 'Review work queue, scans and transcodes' }}</span></span><span aria-hidden="true">→</span></RouterLink>
      </section>

      <section v-if="hasPerm('maintenance_cleanup')" class="settings-section card tool-mode-entry">
        <RouterLink to="/tools/diagnostics" class="tool-mode-entry-link">
          <span>
            <span class="section-title">{{ t("tools.diagnostics") }}</span>
            <span class="tool-mode-entry-desc">{{ t("tools.diagnosticsDesc") }}</span>
          </span>
          <span aria-hidden="true">→</span>
        </RouterLink>
      </section>

      <section v-if="hasPerm('stream')" class="settings-section card tool-mode-entry">
        <RouterLink to="/ktv" class="tool-mode-entry-link">
          <span>
            <span class="section-title">{{ t("ktv.hostTitle") }}</span>
            <span class="tool-mode-entry-desc">{{ t("tools.karaokeModeDesc") }}</span>
          </span>
          <span aria-hidden="true">→</span>
        </RouterLink>
      </section>

      <section v-if="canRepairLibraryStats" class="settings-section card" :class="{ open: open.libraryStats }">
        <button type="button" class="section-header" :aria-expanded="open.libraryStats" aria-controls="tools-panel-library-stats" @click="toggleSection('libraryStats')">
          <span class="section-heading"><span class="section-icon"><Icon name="library" size="18" /></span><span class="section-meta"><span class="section-title">{{ t("tools.sections.libraryStats") }}</span><span class="section-summary">{{ t("tools.libraryStats.description") }}</span></span></span>
          <Icon name="chevronDown" size="18" class="section-caret" />
        </button>
        <div id="tools-panel-library-stats" v-show="open.libraryStats" class="section-body">
          <div class="sub-block library-stats-card">
            <div v-if="libraryStatsLoading && !libraryStats" class="storage-loading">{{ t("tools.libraryStats.loading") }}</div>
            <div v-else-if="libraryStats && !libraryStats.ready" class="storage-loading muted">{{ t("tools.libraryStats.notReady") }}</div>
            <template v-else-if="libraryStats?.ready">
              <div class="library-stats-grid">
                <div><span class="mono-label">{{ t("dashboard.songs") }}</span><strong>{{ libraryStats.songs.toLocaleString() }}</strong></div>
                <div><span class="mono-label">{{ t("dashboard.albums") }}</span><strong>{{ libraryStats.albums.toLocaleString() }}</strong></div>
                <div><span class="mono-label">{{ t("dashboard.artists") }}</span><strong>{{ libraryStats.artists.toLocaleString() }}</strong></div>
              </div>
              <p class="feature-desc library-stats-updated">{{ t("tools.libraryStats.updatedAt", { date: libraryStatsUpdatedAt }) }}</p>
              <p v-if="libraryStats.stale" class="feature-desc library-stats-stale">{{ t("tools.libraryStats.stale") }}</p>
            </template>
            <div v-else-if="libraryStatsLoading" class="storage-loading">{{ t("tools.libraryStats.loading") }}</div>
            <div v-else class="storage-loading muted">{{ t("tools.libraryStats.noData") }}</div>
            <div class="tc-actions">
              <button class="btn-primary" :disabled="libraryStatsRebuilding || libraryStatsLoading" @click="rebuildLibraryStats">
                {{ libraryStatsRebuilding ? t("tools.libraryStats.rebuilding") : t("tools.libraryStats.rebuild") }}
              </button>
              <button class="btn-secondary btn-sm" :disabled="libraryStatsLoading || libraryStatsRebuilding" @click="loadLibraryStats(true)">{{ t("tools.libraryStats.refresh") }}</button>
            </div>
          </div>
        </div>
      </section>
      <!-- Sections mirror Settings.vue's .settings-section pattern
           (button header + v-show body, no transition) instead of the
           bespoke .tools-accordion this page used to have. -->

      <!-- ============ Subsonic migrate tool (clone + push, switch in middle) ============ -->
      <section class="settings-section card" :class="{ open: open.migrate }">
        <button type="button" class="section-header" :aria-expanded="open.migrate" aria-controls="tools-panel-migrate" @click="toggleSection('migrate')">
          <span class="section-heading"><span class="section-icon"><Icon name="repeat" size="18" /></span><span class="section-title">{{ t("tools.sections.migrate") }}</span></span>
          <Icon name="chevronDown" size="18" class="section-caret" />
        </button>
        <div id="tools-panel-migrate" v-show="open.migrate" class="section-body">
          <div class="seg">
            <button type="button" :class="['seg-btn', { active: migrateMode === 'clone' }]" @click="migrateMode = 'clone'">{{ t("tools.migrate.clonePull") }}</button>
            <button v-if="isSuperAdmin" type="button" :class="['seg-btn', { active: migrateMode === 'push' }]" @click="migrateMode = 'push'">{{ t("tools.migrate.pushWrite") }}</button>
          </div>

          <!-- Shared upstream credentials — both directions talk to the same server -->
          <div class="sub-block">
            <div class="sub-header"><span class="mono-label">{{ t("tools.migrate.upstream") }}</span></div>
            <div class="transcode-grid">
              <label class="tc-row">
                <span class="tc-key">{{ t("settings.common.clone.url") }}</span>
                <input
                  v-model="cloneForm.url"
                  class="form-input"
                  :placeholder="t('settings.common.clone.urlPlaceholder')"
                  :disabled="cloneRunning || pushRunning"
                  maxlength="512"
                  autocomplete="off"
                />
              </label>
              <p class="feature-desc tc-desc">{{ t("settings.common.clone.urlDesc") }}</p>

              <label class="tc-row">
                <span class="tc-key">{{ t("settings.common.clone.username") }}</span>
                <input
                  v-model="cloneForm.username"
                  class="form-input"
                  :placeholder="t('settings.common.clone.usernamePlaceholder')"
                  :disabled="cloneRunning || pushRunning"
                  maxlength="64"
                  autocomplete="off"
                />
              </label>

              <label class="tc-row">
                <span class="tc-key">{{ t("settings.common.clone.password") }}</span>
                <input
                  v-model="cloneForm.password"
                  type="password"
                  class="form-input"
                  :placeholder="t('settings.common.clone.passwordPlaceholder')"
                  :disabled="cloneRunning || pushRunning"
                  maxlength="256"
                  autocomplete="off"
                />
              </label>

            </div>
          </div>

          <!-- Clone (pull) -->
          <div v-if="migrateMode === 'clone'" class="sub-block">
            <p class="feature-desc" style="margin: 0 0 0.6rem 0">
              {{ t("settings.common.clone.desc") }}
            </p>
            <div class="transcode-grid">
              <!-- favourites / playlists are independently selectable and
                   available to any user; they land on the target chosen below. -->
              <div class="tc-row">
                <span class="tc-key">{{ t("settings.common.clone.starredToggle") }}</span>
                <FluentSwitch :aria-label="t('settings.common.clone.starredToggle')" v-model="cloneStarredEnabled" :disabled="cloneRunning" />
              </div>
              <div class="tc-row">
                <span class="tc-key">{{ t("settings.common.clone.playlistsToggle") }}</span>
                <FluentSwitch :aria-label="t('settings.common.clone.playlistsToggle')" v-model="clonePlaylistsEnabled" :disabled="cloneRunning" />
              </div>

              <label class="tc-row">
                <span class="tc-key">{{ t("settings.common.clone.userMode.label") }}</span>
                <span class="seg">
                  <button type="button" :class="['seg-btn', { active: cloneUserMode === 'current' }]" :disabled="cloneRunning" @click="cloneUserMode = 'current'">
                    {{ t("settings.common.clone.userMode.current") }}
                  </button>
                  <button v-if="isAdmin" type="button" :class="['seg-btn', { active: cloneUserMode === 'specified' }]" :disabled="cloneRunning" @click="cloneUserMode = 'specified'">
                    {{ t("settings.common.clone.userMode.specified") }}
                  </button>
                  <button v-if="isSuperAdmin" type="button" :class="['seg-btn', { active: cloneUserMode === 'all' }]" :disabled="cloneRunning" @click="cloneUserMode = 'all'">
                    {{ t("settings.common.clone.userMode.all") }}
                  </button>
                </span>
              </label>
              <label v-if="cloneUserMode === 'specified'" class="tc-row">
                <span class="tc-key">{{ t("settings.common.clone.targetUser") }}</span>
                <input
                  v-model="cloneTargetUsername"
                  type="text"
                  class="form-input"
                  :placeholder="t('settings.common.clone.targetUserPlaceholder')"
                  :disabled="cloneRunning"
                  autocomplete="off"
                />
              </label>
              <p class="feature-desc tc-desc">{{ t(`settings.common.clone.userMode.${cloneUserMode}Desc`) }}</p>

              <!-- metadata / audio write into the shared library — admin only. -->
              <template v-if="isAdmin">
                <div class="tc-row">
                  <span class="tc-key">{{ t("settings.common.clone.metadataToggle") }}</span>
                  <FluentSwitch :aria-label="t('settings.common.clone.metadataToggle')" v-model="cloneMetadataEnabled" :disabled="cloneRunning" />
                </div>
                <p class="feature-desc tc-desc">{{ t("settings.common.clone.metadataToggleDesc") }}</p>

                <div class="tc-row">
                  <span class="tc-key">{{ t("settings.common.clone.audioToggle") }}</span>
                  <FluentSwitch :aria-label="t('settings.common.clone.audioToggle')" v-model="cloneAudioEnabled" :disabled="cloneRunning" />
                </div>
                <p class="feature-desc tc-desc">{{ t("settings.common.clone.audioToggleDesc") }}</p>

                <label v-if="cloneAudioEnabled" class="tc-row">
                  <span class="tc-key">{{ t("settings.common.clone.audioMode") }}</span>
                  <span class="seg">
                    <button type="button" :class="['seg-btn', { active: cloneAudioMode === 'browser' }]" :disabled="cloneRunning" @click="cloneAudioMode = 'browser'">
                      {{ t("settings.common.clone.audioModeBrowser") }}
                    </button>
                    <button type="button" :class="['seg-btn', { active: cloneAudioMode === 'worker' }]" :disabled="cloneRunning" @click="cloneAudioMode = 'worker'">
                      {{ t("settings.common.clone.audioModeWorker") }}
                    </button>
                  </span>
                </label>
                <p v-if="cloneAudioEnabled" class="feature-desc tc-desc">
                  {{ cloneAudioMode === "worker" ? t("settings.common.clone.audioModeWorkerDesc") : t("settings.common.clone.audioModeBrowserDesc") }}
                </p>

                <!-- filters only appear once metadata or audio is enabled. -->
                <div v-if="cloneMetadataEnabled || cloneAudioEnabled" class="clone-options">
                  <div class="tc-row">
                    <FluentSwitch :aria-label="t('settings.common.clone.filterPlaylistOnly')" v-model="clonePlaylistOnly" />
                    <span class="tc-key">{{ t("settings.common.clone.filterPlaylistOnly") }}</span>
                  </div>
                  <div class="tc-row">
                    <FluentSwitch :aria-label="t('settings.common.clone.filterStarredOnly')" v-model="cloneStarredOnly" />
                    <span class="tc-key">{{ t("settings.common.clone.filterStarredOnly") }}</span>
                  </div>
                  <p class="feature-desc tc-desc" style="margin-left:0">{{ t("settings.common.clone.filterDesc") }}</p>
                </div>
              </template>

              <p v-if="!cloneRunning && cloneForm.url && (cloneCacheCounts.metadata || cloneCacheCounts.audio)" class="feature-desc tc-desc">
                {{ t("settings.common.clone.cacheHint", { metadata: cloneCacheCounts.metadata, audio: cloneCacheCounts.audio }) }}
              </p>

              <div class="tc-actions">
                <button
                  v-if="!cloneRunning && cloneForm.url && (cloneCacheCounts.metadata || cloneCacheCounts.audio)"
                  type="button"
                  class="btn-secondary"
                  @click="clearCloneCache"
                >{{ t("settings.common.clone.clearCache") }}</button>
                <button v-if="!cloneRunning" class="btn-primary" :disabled="pushRunning" @click="runClone">
                  {{ t("settings.common.clone.start") }}
                </button>
                <button v-else class="btn-danger" @click="cancelClone">
                  {{ t("settings.common.clone.cancel") }}
                </button>
              </div>
            </div>

            <div v-if="cloneRunning || cloneStages.metadata.status !== 'idle'" class="clone-progress">
              <div v-for="key in (['metadata', 'audio', 'playlists', 'starred', 'users'] as const)" :key="key" class="clone-stage-row">
                <span class="clone-stage-label">{{ t(`settings.common.clone.stages.${key}`) }}</span>
                <span class="clone-stage-count">{{ cloneStages[key].done }} / {{ cloneStages[key].total }}</span>
                <span v-if="cloneStages[key].failed" class="clone-stage-failed"><Icon name="cross" /> {{ cloneStages[key].failed }}</span>
                <span class="status-badge" :class="cloneStatusClass(cloneStages[key].status)">
                  {{ t(`settings.common.clone.status.${cloneStages[key].status}`) }}
                </span>
              </div>
            </div>
          </div>

          <!-- Push (write back) -->
          <div v-else class="sub-block">
            <p class="feature-desc" style="margin: 0 0 0.6rem 0">
              {{ t("settings.common.clone.push.desc") }}
            </p>
            <div class="tc-actions">
              <button v-if="!pushRunning" class="btn-primary" :disabled="cloneRunning" @click="runPush">
                {{ t("settings.common.clone.push.start") }}
              </button>
              <button v-else class="btn-danger" @click="cancelPush">
                {{ t("settings.common.clone.cancel") }}
              </button>
            </div>
            <div v-if="pushRunning || pushStages.starred.status !== 'idle'" class="clone-progress">
              <div v-for="key in (['starred', 'playlists'] as const)" :key="key" class="clone-stage-row">
                <span class="clone-stage-label">{{ t(`settings.common.clone.push.${key}`) }}</span>
                <span class="clone-stage-count">{{ pushStages[key].done }} / {{ pushStages[key].total }}</span>
                <span v-if="pushStages[key].failed" class="clone-stage-failed"><Icon name="cross" /> {{ pushStages[key].failed }}</span>
                <span class="status-badge" :class="cloneStatusClass(pushStages[key].status)">
                  {{ t(`settings.common.clone.status.${pushStages[key].status}`) }}
                </span>
              </div>
            </div>
          </div>

          <!-- Shared live log — both directions write into the same cloneLog -->
          <details v-if="cloneLog.length" class="clone-log sub-block" open>
            <summary class="mono-label">{{ t("settings.common.clone.log") }}</summary>
            <pre class="clone-log-pre">{{ cloneLog.join("\n") }}</pre>
          </details>
        </div>
      </section>

      <!-- ============ Peer sync (per-user, non-guest) ============ -->
      <section v-if="!isGuest" class="settings-section card" :class="{ open: open.peerSync }">
        <button type="button" class="section-header" :aria-expanded="open.peerSync" aria-controls="tools-panel-peer-sync" @click="toggleSection('peerSync')">
          <span class="section-heading"><span class="section-icon"><Icon name="share" size="18" /></span><span class="section-meta"><span class="section-title">{{ t("tools.sections.peerSync") }}</span><span class="section-summary">{{ t("settings.common.sync.desc") }}</span></span></span>
          <Icon name="chevronDown" size="18" class="section-caret" />
        </button>

        <div id="tools-panel-peer-sync" v-show="open.peerSync" class="section-body">
          <div class="sub-block">
            <div class="sub-header">
              <span class="mono-label">{{ t("settings.common.sync.title") }}</span>
              <FluentSwitch :aria-label="t('settings.common.sync.title')" :model-value="syncEnabled" :disabled="syncBusy" :title="syncEnabled ? t('settings.common.sync.on') : t('settings.common.sync.off')" @update:model-value="saveSyncConfig($event)" />
            </div>
            <label class="tc-row">
              <span class="tc-key">{{ t("settings.common.sync.url") }}</span>
              <input v-model="syncUrl" type="text" maxlength="512" class="form-input" placeholder="https://peer.example.com" autocomplete="off" :disabled="syncBusy" />
            </label>
            <label class="tc-row">
              <span class="tc-key">{{ t("settings.common.sync.username") }}</span>
              <input v-model="syncUsername" type="text" maxlength="128" class="form-input" autocomplete="off" :disabled="syncBusy" />
            </label>
            <label class="tc-row">
              <span class="tc-key">{{ t("settings.common.sync.password") }}</span>
              <input v-model="syncPassword" type="password" maxlength="256" class="form-input" :placeholder="syncPasswordSet ? t('settings.common.sync.passwordKept') : ''" autocomplete="off" :disabled="syncBusy" />
            </label>
            <div class="tc-row" style="flex-direction:column;align-items:stretch;gap:.4rem">
              <span class="tc-key">{{ t("settings.common.sync.scope.title") }}</span>
              <div class="sync-scope-options">
                <label class="sync-scope-opt">
                  <input type="radio" value="own" v-model="syncPlaylistScope" :disabled="syncBusy" />
                  <span>{{ t("settings.common.sync.scope.own") }}</span>
                </label>
                <label class="sync-scope-opt">
                  <input type="radio" value="own_public" v-model="syncPlaylistScope" :disabled="syncBusy" />
                  <span>{{ t("settings.common.sync.scope.ownPublic") }}</span>
                </label>
                <label class="sync-scope-opt">
                  <input type="radio" value="custom" v-model="syncPlaylistScope" :disabled="syncBusy" />
                  <span>{{ t("settings.common.sync.scope.custom") }}</span>
                </label>
              </div>
              <p class="feature-desc tc-desc" style="margin-left:0">{{ t("settings.common.sync.scope.desc") }}</p>
              <input
                v-if="syncPlaylistScope === 'custom'"
                v-model="syncPlaylistNamesInput"
                type="text"
                maxlength="2048"
                class="form-input"
                :placeholder="t('settings.common.sync.scope.customPlaceholder')"
                :disabled="syncBusy"
                autocomplete="off"
              />
            </div>
            <div class="tc-actions">
              <button class="btn-primary" :disabled="syncBusy" @click="saveSyncConfig()">{{ t("common.save") }}</button>
            </div>
          </div>
        </div>
      </section>

      <template v-if="isSuperAdmin">
      <!-- ============ Storage & R2 cost ============ -->
      <section class="settings-section card" :class="{ open: open.storage }">
        <button type="button" class="section-header" :aria-expanded="open.storage" aria-controls="tools-panel-storage" @click="toggleSection('storage')">
          <span class="section-heading"><span class="section-icon"><Icon name="folder" size="18" /></span><span class="section-title">{{ t("tools.sections.storage") }}</span></span>
          <Icon name="chevronDown" size="18" class="section-caret" />
        </button>
        <div id="tools-panel-storage" v-show="open.storage" class="section-body">
      <div class="card tools-storage-card">
        <div class="card-header">
          <span class="card-title">{{ t("tools.storage.title") }}</span>
          <button class="wp-refresh" :disabled="storageLoading" @click="loadStorageStats"><Icon name="refresh" /></button>
        </div>
        <div v-if="storageLoading" class="storage-loading">{{ t("tools.storage.loading") }}</div>
        <template v-else-if="storageStats">
          <table class="storage-table">
            <thead><tr><th>{{ t("tools.storage.colSource") }}</th><th class="num-col">{{ t("tools.storage.colFiles") }}</th><th class="num-col">{{ t("tools.storage.colBytes") }}</th></tr></thead>
            <tbody>
              <tr v-for="row in storageStats.breakdown" :key="row.source_type">
                <td>{{ row.source_type.toUpperCase() }}</td>
                <td class="num-col">{{ row.count.toLocaleString() }}</td>
                <td class="num-col">{{ fmtBytes(row.bytes) }}</td>
              </tr>
              <tr v-if="storageStats.r2CoverCount > 0">
                <td>{{ t("tools.storage.r2Covers") }}</td>
                <td class="num-col">{{ storageStats.r2CoverCount }}</td>
                <td class="num-col">{{ fmtBytes(storageStats.r2CoverBytes) }}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr>
                <td><strong>{{ t("tools.storage.total") }}</strong></td>
                <td class="num-col"><strong>{{ (storageStats.breakdown.reduce((s, r) => s + r.count, 0) + storageStats.r2CoverCount).toLocaleString() }}</strong></td>
                <td class="num-col"><strong>{{ fmtBytes(storageStats.breakdown.reduce((s, r) => s + r.bytes, 0) + storageStats.r2CoverBytes) }}</strong></td>
              </tr>
            </tfoot>
          </table>
          <div class="cost-rows">
            <div class="cost-row"><span class="cost-label">{{ t("tools.storage.r2Files") }}</span><span class="cost-value">{{ fmtBytes(r2Row.bytes) }}</span></div>
            <div class="cost-row"><span class="cost-label">{{ t("tools.storage.r2CoversStorage") }}</span><span class="cost-value">{{ fmtBytes(storageStats.r2CoverBytes ?? 0) }}</span></div>
            <div class="cost-row"><span class="cost-label">{{ t("tools.storage.r2Total") }}</span><span class="cost-value" style="font-weight:600">{{ fmtBytes(r2TotalBytes) }}</span></div>
            <div class="cost-row"><span class="cost-label">{{ t("tools.storage.r2Ia") }}</span><span class="cost-value">{{ fmtBytes(r2IaBytes) }}</span></div>
            <div class="cost-row cost-row-input">
              <label class="cost-label">{{ t("tools.storage.freeAlloc") }}</label>
              <div class="free-alloc-input-row">
                <input v-model.number="freeAllocInput" type="number" min="0" max="10" step="0.5" class="free-alloc-input" />
                <span class="cost-unit">GB</span>
                <button class="btn-sm btn-primary" :disabled="freeAllocSaving" @click="saveFreeAlloc">{{ t("tools.storage.save") }}</button>
              </div>
            </div>
            <div class="cost-row"><span class="cost-label">{{ t("tools.storage.billable") }}</span><span class="cost-value">{{ billableGb <= 0 ? t("tools.storage.freeWithin") : `${billableGb.toFixed(3)} GB` }}</span></div>
            <div class="cost-row cost-total-row"><span class="cost-label">{{ t("tools.storage.monthlyCost") }}</span><span class="cost-value cost-total">{{ monthlyCost <= 0 ? '$0.00' : `$${monthlyCost.toFixed(4)}` }}</span></div>
            <p class="feature-desc">{{ t("tools.storage.rateNote", { rate: r2PricePerGb, iaRate: R2_IA_USD_PER_GB_MONTH }) }}<template v-if="r2RateChangePending"> {{ t("tools.storage.rateChange") }}</template></p>
          </div>
        </template>
        <div v-else class="storage-loading muted">{{ t("tools.storage.noData") }}</div>
      </div>
      <div class="sub-block">
        <div class="sub-header"><span class="mono-label">{{ t("tools.legacyR2.title") }}</span></div>
        <p class="feature-desc">{{ t("tools.legacyR2.description") }}</p>
        <label class="tc-row legacy-r2-toggle">
          <input v-model="legacyR2DeleteOld" type="checkbox" :disabled="legacyR2Running" />
          <span>{{ t("tools.legacyR2.deleteOld") }}</span>
        </label>
        <div class="tc-actions">
          <button class="btn-primary" :disabled="legacyR2Running" @click="runLegacyR2Migration">
            {{ legacyR2Running ? t("tools.legacyR2.running") : t("tools.legacyR2.run") }}
          </button>
        </div>
        <p v-if="legacyR2Progress" class="feature-desc">{{ t("tools.legacyR2.progress", legacyR2Progress) }}</p>
        <ul v-if="legacyR2Errors.length" class="legacy-r2-errors">
          <li v-for="item in legacyR2Errors" :key="item.key"><code>{{ item.key }}</code> {{ item.error }}</li>
        </ul>
      </div>
        </div>
      </section>

      <!-- ============ Orphan song cleanup ============ -->
      <section class="settings-section card" :class="{ open: open.orphanSongs }">
        <button type="button" class="section-header" :aria-expanded="open.orphanSongs" aria-controls="tools-panel-orphan-songs" @click="toggleSection('orphanSongs')">
          <span class="section-heading"><span class="section-icon"><Icon name="music" size="18" /></span><span class="section-title">{{ t("tools.sections.orphanSongs") }}</span></span>
          <Icon name="chevronDown" size="18" class="section-caret" />
        </button>
        <div id="tools-panel-orphan-songs" v-show="open.orphanSongs" class="section-body">
      <div class="card tools-orphan-card">
        <div class="card-header">
          <span class="card-title">{{ t("tools.orphan.title") }}</span>
          <button class="wp-refresh" :disabled="orphanLoading || orphanDeleteBusy" @click="loadOrphanSongs"><Icon name="refresh" /></button>
        </div>
        <p class="orphan-hint mono-label">
          {{ t("tools.orphan.hint") }}
        </p>
        <div v-if="orphanLoading" class="storage-loading">{{ t("tools.orphan.loading") }}</div>
        <div v-else-if="orphanSongs.length === 0" class="storage-loading muted">{{ t("tools.orphan.none") }}</div>
        <template v-else>
          <div class="orphan-toolbar">
            <label class="wp-toggle-label">
              <input type="checkbox" :checked="orphanAllSelected" :disabled="orphanDeleteBusy" @change="toggleOrphanAll" />
              <span>{{ t("tools.orphan.selectAll", { selected: orphanSelected.length, total: orphanSongs.length }) }}</span>
            </label>
            <button class="btn-secondary btn-sm" :disabled="!orphanSelected.length || orphanRescanBusy || orphanDeleteBusy" @click="rescanSelectedOrphans">
              {{ orphanRescanBusy ? t("tools.orphan.rescanBusy") : t("tools.orphan.rescan") }}
            </button>
            <button class="btn-secondary btn-sm" :disabled="!orphanSelected.length || orphanDeleteBusy || orphanRescanBusy" @click="deleteSelectedOrphans">
              {{ orphanDeleteBusy ? t("tools.orphan.deleteBusy", { done: orphanDeleteDone, total: orphanSelected.length }) : t("tools.orphan.delete") }}
            </button>
          </div>
          <table class="storage-table orphan-table">
            <thead><tr><th></th><th>{{ t("tools.orphan.colTitle") }}</th><th class="num-col">{{ t("tools.orphan.colSize") }}</th><th>{{ t("tools.orphan.colStatus") }}</th><th>{{ t("tools.orphan.colCreated") }}</th></tr></thead>
            <tbody>
              <tr v-for="s in orphanSongs" :key="s.masterId">
                <td><input type="checkbox" :checked="orphanSelectedSet.has(s.masterId)" :disabled="orphanDeleteBusy" @change="toggleOrphanSelect(s.masterId)" /></td>
                <td>{{ s.title }}<span v-if="s.suffix" class="muted"> .{{ s.suffix }}</span></td>
                <td class="num-col">{{ fmtBytes(s.totalSize) }}</td>
                <td>
                  <span v-if="s.ghost" class="status-badge error">{{ t("tools.orphan.ghost") }}</span>
                  <span v-else-if="s.missing" class="status-badge error">{{ t("tools.orphan.missing") }}</span>
                  <span v-else-if="s.tagScanned === 0" class="status-badge info">{{ t("tools.orphan.pending") }}</span>
                  <span v-else class="status-badge muted">{{ t("tools.orphan.emptyTags") }}</span>
                </td>
                <td class="mono-label">{{ formatOrphanDate(s.createdAt) }}</td>
              </tr>
            </tbody>
          </table>
        </template>
      </div>
        </div>
      </section>
      </template>
    </template>
    <Transition name="toast">
      <div v-if="toast.show" class="tools-toast" :class="toast.type">{{ toast.msg }}</div>
    </Transition>
  </div>
</template>

<style scoped>
.tools { max-width: 1120px; min-width: 0; margin: 0 auto; padding-bottom: 2rem; }
.tools .page-header { align-items: flex-start; }
.page-description { max-width: 72ch; margin: 0.45rem 0 0; color: var(--color-text-secondary); line-height: 1.5; }
/* Keep the management expander rows visually aligned with Settings.vue. */
.settings-section { padding: 0; margin-bottom: 1.1rem; overflow: hidden; }
.section-header {
  width: 100%;
  display: flex; align-items: center; justify-content: space-between; gap: 1rem;
  padding: 0.9rem 1rem;
  background: var(--card-bg-secondary);
  border: none;
  color: var(--color-text-primary);
  text-align: left;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}
.section-header:hover { background: var(--color-bg-tertiary); }
.section-header:focus-visible { outline: 2px solid var(--color-accent-primary); outline-offset: -3px; }
.section-heading { display: flex; align-items: center; gap: 0.75rem; min-width: 0; }
.section-meta { display: flex; flex-direction: column; align-items: flex-start; gap: 0.2rem; min-width: 0; }
.section-icon { display: grid; place-items: center; flex: 0 0 2rem; width: 2rem; height: 2rem; border-radius: 6px; color: var(--color-accent-primary); background: var(--color-accent-dim); }
.section-title {
  font-family: var(--font-body, system-ui, sans-serif);
  font-size: var(--fs-md);
  font-weight: 600;
  letter-spacing: 0;
}
.section-summary { color: var(--color-text-secondary); font-size: var(--fs-sm); font-weight: 400; line-height: 1.4; }
.section-caret {
  flex: 0 0 1.25rem;
  width: 1.25rem;
  height: 1.25rem;
  color: var(--color-accent-primary);
  transition: transform var(--fluent-fast) var(--fluent-ease);
}
.settings-section.open > .section-header .section-caret { transform: rotate(180deg); }
.section-body { padding: 1rem 1.1rem 1.2rem; background: var(--color-bg-primary); border-top: 1px solid var(--color-border-subtle); }
.sub-block { padding: 0.9rem 0; border-bottom: 1px solid var(--color-border-subtle); }
.sub-block:first-child { padding-top: 0; }
.sub-block:last-child { border-bottom: none; padding-bottom: 0; }

.seg { display: inline-flex; border: 1px solid var(--color-border-subtle); margin-bottom: 1rem; }
.seg-btn {
  background: none; border: none; padding: 0.35rem 0.85rem; cursor: pointer;
  font-family: var(--font-mono); font-size: var(--fs-xs);
  letter-spacing: 0.05em; text-transform: uppercase;
  color: var(--color-text-secondary);
  border-right: 1px solid var(--color-border-subtle);
}
.seg-btn:last-child { border-right: none; }
.seg-btn:hover { color: var(--color-text-primary); }
.seg-btn.active { background: var(--color-accent-dim); color: var(--color-accent-primary); }

.clone-options {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  margin-bottom: 1rem;
  padding: 0.85rem 0.95rem;
  border: 1px solid var(--color-border-subtle);
  border-radius: 6px;
  background: var(--color-bg-primary);
}

/* Shared with Settings (scoped copies) */
.sub-header { display: flex; align-items: center; gap: 0.7rem; margin-bottom: 0.6rem; }
.feature-desc { font-size: var(--fs-sm); color: var(--color-text-secondary); }
.transcode-grid { display: flex; flex-direction: column; gap: 0.65rem; }
.tc-row { display: flex; align-items: center; gap: 1rem; flex-wrap: wrap; }
.tc-key {
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  font-weight: 600;
  letter-spacing: 0.05em;
  color: var(--color-text-primary);
  min-width: 180px;
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
}
.tc-row .form-input { flex: 1; min-width: 220px; }
.tc-desc { margin-left: 180px; }
.tc-actions { margin-top: 0.4rem; display: flex; justify-content: flex-end; }

/* Peer sync scope radio group */
.sync-scope-options { display: flex; flex-wrap: wrap; gap: 0.8rem 1.4rem; }
.sync-scope-opt {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  font-size: var(--fs-sm);
  cursor: pointer;
  user-select: none;
}
.sync-scope-opt input { margin: 0; }
.scan-toggle {
  display: inline-flex; align-items: center; gap: 0.5rem;
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  color: var(--color-text-secondary);
}
.scan-toggle input { margin: 0; }

/* --- Subsonic clone --- */
.clone-progress {
  margin-top: 0.8rem;
  border-top: 1px dashed var(--color-border-subtle);
  padding-top: 0.6rem;
  display: flex; flex-direction: column; gap: 0.4rem;
}
.clone-stage-row {
  display: flex; align-items: center; gap: 0.8rem; flex-wrap: wrap;
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
}
.clone-stage-label {
  color: var(--color-text-primary);
  letter-spacing: 0.05em;
  min-width: 110px;
}
.clone-stage-count {
  color: var(--color-text-secondary);
  font-variant-numeric: tabular-nums;
}
.clone-stage-failed {
  color: var(--color-accent-primary);
}
.clone-log > summary {
  cursor: pointer;
  letter-spacing: 0.05em;
  color: var(--color-text-secondary);
}
.clone-log-pre {
  margin: 0.4rem 0 0;
  padding: 0.6rem 0.8rem;
  background: var(--color-bg-primary);
  border: 1px solid var(--color-border-subtle);
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  color: var(--color-text-secondary);
  max-height: 320px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
}

/* Toast */
.tools-toast {
  position: fixed;
  bottom: 90px;
  right: 24px;
  z-index: 50;
  padding: 0.6rem 1rem;
  background: var(--color-bg-secondary);
  border: 1px solid var(--color-accent-primary);
  color: var(--color-text-primary);
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
}
.tools-toast.error { border-color: #e5484d; }
.tool-mode-entry { margin-bottom: 1rem; }
.tool-mode-entry-link { display: flex; justify-content: space-between; align-items: center; padding: 1rem 1.2rem; color: inherit; text-decoration: none; }
.tool-mode-entry-link:hover { color: var(--color-accent-primary); }
.tool-mode-entry-desc { display: block; margin-top: 0.25rem; color: var(--color-text-secondary); font-size: var(--fs-sm); }
.toast-enter-active, .toast-leave-active { transition: opacity 0.2s; }
.toast-enter-from, .toast-leave-to { opacity: 0; }

.tools-storage-card { padding: 1rem 1.2rem; margin-top: 0; }
.legacy-r2-toggle { display: flex; align-items: center; gap: 0.5rem; }
.legacy-r2-errors { margin: 0.5rem 0 0; padding-left: 1.2rem; font-size: 0.85rem; color: var(--danger, #c42b1c); max-height: 12rem; overflow: auto; }
.library-stats-card { margin-top: 0; }
.library-stats-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0.75rem; }
.library-stats-grid > div { display: flex; flex-direction: column; gap: 0.35rem; padding: 0.75rem; background: var(--color-bg-primary); border: 1px solid var(--color-border-subtle); }
.library-stats-grid strong { font-size: var(--fs-lg); color: var(--color-text-primary); }
.library-stats-updated, .library-stats-stale { margin: 0.7rem 0 0; }
.wp-refresh { background: none; border: 1px solid var(--color-border-subtle); border-radius: 4px; color: var(--color-text-secondary); cursor: pointer; font-size: var(--fs-sm); padding: 0.2rem 0.6rem; }
.wp-refresh:hover { border-color: var(--color-accent-dim); color: var(--color-text-primary); }
.wp-refresh:disabled { opacity: 0.5; cursor: default; }
.wp-toggle-label { display: flex; align-items: center; gap: 0.5rem; cursor: pointer; font-size: var(--fs-sm); }
.storage-table { width: 100%; border-collapse: collapse; margin-bottom: 1rem; }
.storage-table th, .storage-table td { padding: 0.4rem 0.6rem; text-align: left; border-bottom: 1px solid var(--color-border-subtle); font-size: var(--fs-sm); }
.storage-table .num-col { text-align: right; font-family: var(--font-mono); }

/* 孤儿歌曲清理 */
.orphan-hint { color: var(--color-text-muted); margin-bottom: 0.8rem; line-height: 1.5; }
.orphan-toolbar { display: flex; align-items: center; gap: 0.75rem; margin-bottom: 0.6rem; flex-wrap: wrap; }
.orphan-table td:first-child, .orphan-table th:first-child { width: 28px; }
.cost-rows { display: flex; flex-direction: column; gap: 0.4rem; }
.cost-row { display: flex; justify-content: space-between; font-size: var(--fs-sm); }
.cost-label { color: var(--color-text-muted); }
.cost-value { font-family: var(--font-mono); }
.cost-total-row { font-weight: 600; border-top: 1px solid var(--color-border-subtle); padding-top: 0.4rem; }
.cost-total { color: var(--color-accent-primary); }
.cost-row-input { flex-direction: column; gap: 0.3rem; }
.free-alloc-input-row { display: flex; align-items: center; gap: 0.4rem; }
.free-alloc-input { width: 60px; }
.storage-loading { padding: 1rem; color: var(--color-text-muted); font-size: var(--fs-sm); }

@media (max-width: 760px) {
  .settings-section { margin-bottom: 0.75rem; }
  .section-header { padding: 0.75rem 0.8rem; }
  .section-body { padding: 0.8rem; }
  .section-heading { gap: 0.6rem; }
  .section-icon { width: 1.8rem; height: 1.8rem; }
  .tc-row { align-items: stretch; flex-direction: column; gap: 0.4rem; }
  .tc-key { min-width: 0; }
  .tc-row .form-input { min-width: 0; width: 100%; }
  .tc-desc { margin-left: 0; }
  .clone-options { padding: 0.7rem; }
}
</style>
