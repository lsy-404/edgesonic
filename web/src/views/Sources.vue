
<script setup lang="ts">
// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { ref, onMounted, onUnmounted, computed } from "vue";
import { useI18n } from "vue-i18n";
import { useAuth, parseXmlAttrs } from "../api";
import { mapConcurrent } from "../lib/concurrency";
import Icon from "../components/Icon.vue";
import { FluentSelect } from "@platform-kit/fluent/vue";

const { t } = useI18n();
const { isAdmin, isSuperAdmin, hasPerm, storageFetch, storagePost, crossCopy } = useAuth();

type ScanState = "idle" | "running" | "completed" | "failed";

interface ScanJobSnapshot {
  jobId: string;
  status: ScanState;
  total: number;
  scanned: number;
  startedAt: number;       // unix seconds
  endedAt: number | null;
  error: string | null;
}

interface Source {
  id: string;
  type: string;
  name: string;
  base_url: string;
  username: string;
  rootPath: string;
  enabled: boolean;
  lastSync: string;
  // blob; false for legacy plaintext or rows where the password column itself
  // is empty (e.g. r2 / url sources, which never had a password).
  encrypted: boolean;
  // P4 — library=扫描时入库; sync_only=仅作复制/同步目标，扫描不入库
  mode: "library" | "sync_only";
  region: string;
  presignUsername: string;
  // R2 hot-cache tier for this source's remote files (webdav and s3)
  cacheTier: "off" | "standard" | "extended";
  cachedBytes: number;
  cacheBudgetBytes: number;
  // Per-source storage footprint, from /sources/list's song_instances aggregate
  fileCount: number;
  sizeBytes: number;
  // R2-only: its equivalent of base_url/username (native binding, no URL/creds)
  accountId: string;
  bucketName: string;
  // pollScanStatus() so the action column can render idle/running/completed/
  // failed without an extra round-trip per row.
  scanStatus: ScanState;
  scanJobId: string | null;
  scanTotal: number;
  scanScanned: number;
  scanStartedAt: number;   // 0 = unknown
  scanEndedAt: number | null;
  scanError: string | null;
}

const sources = ref<Source[]>([]);
const loading = ref(false);
const showForm = ref(false);
const form = ref({ type: "webdav", name: "", base_url: "", username: "", password: "", root_path: "", mode: "library", region: "us-east-1", presign_username: "", presign_password: "", cache_tier: "off" });
const toast = ref({ show: false, msg: "", type: "success" });
function showToast(msg: string, type = "success") { toast.value = { show: true, msg, type }; setTimeout(() => { toast.value.show = false; }, 3000); }

const HISTORY_CAP = 5;
const scanHistory = ref<Record<string, ScanJobSnapshot[]>>({});
const expandedSources = ref<Set<string>>(new Set());
const pollHandle = ref<number | null>(null);
const POLL_INTERVAL_MS = 8000;
let mounted = false;
let pollController: AbortController | null = null;
let pollInFlight: Promise<void> | null = null;
let loadController: AbortController | null = null;
let loadInFlight: Promise<void> | null = null;
const STATUS_LAUNCHING = "__launching__"; // placeholder while scan/start hasn't yet returned
const launching = ref<Set<string>>(new Set());

const anyRunning = computed(() => sources.value.some((s) => s.scanStatus === "running") || launching.value.size > 0);

function toggleHistory(id: string) {
  const set = new Set(expandedSources.value);
  if (set.has(id)) set.delete(id); else set.add(id);
  expandedSources.value = set;
}

function recordHistory(sourceId: string, snap: ScanJobSnapshot) {
  const list = scanHistory.value[sourceId] ? [...scanHistory.value[sourceId]] : [];
  const existing = list.findIndex((j) => j.jobId === snap.jobId);
  if (existing >= 0) {
    list[existing] = snap;
  } else {
    list.unshift(snap);
    if (list.length > HISTORY_CAP) list.length = HISTORY_CAP;
  }
  // Sort by startedAt desc so newly inserted jobs land at the top regardless
  // of insert order (server-side ties are possible during fast retries).
  list.sort((a, b) => b.startedAt - a.startedAt);
  scanHistory.value = { ...scanHistory.value, [sourceId]: list };
}

function parseScanState(raw: string): ScanState {
  if (raw === "running" || raw === "completed" || raw === "failed") return raw;
  return "idle";
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function pollScanStatus(): Promise<void> {
  if (pollInFlight) return pollInFlight;
  const controller = new AbortController();
  pollController = controller;
  pollInFlight = (async () => {
    try {
      const xml = await storageFetch("scan/status", undefined, controller.signal);
      if (controller.signal.aborted || !mounted) return;
      const rows = parseXmlAttrs(xml, "source");
      if (!rows.length) return;
      // Map source.id → latest job row
      const byId = new Map<string, Record<string, string>>();
      for (const r of rows) if (r.id) byId.set(r.id, r);

      sources.value = sources.value.map((s) => {
        const r = byId.get(s.id);
        if (!r) return s;
        const status = parseScanState(r.status || "idle");
        const snap: ScanJobSnapshot = {
          jobId: r.jobId || "",
          status,
          total: parseInt(r.total || "0", 10) || 0,
          scanned: parseInt(r.scanned || "0", 10) || 0,
          startedAt: parseInt(r.startedAt || "0", 10) || 0,
          endedAt: r.endedAt ? parseInt(r.endedAt, 10) || null : null,
          error: r.error || null,
        };
        if (snap.jobId) recordHistory(s.id, snap);
        // If status flipped from running → completed, refresh last_sync.
        const flippedDone = s.scanStatus === "running" && status === "completed";
        if (flippedDone) {
          // Best-effort: re-pull /sources/list in background to refresh lastSync.
          void load();
        }
        // Clear the launching marker once the server confirms a job exists.
        if (snap.jobId) launching.value.delete(s.id);
        return {
          ...s,
          scanStatus: status,
          scanJobId: snap.jobId || s.scanJobId,
          scanTotal: snap.total,
          scanScanned: snap.scanned,
          scanStartedAt: snap.startedAt || s.scanStartedAt,
          scanEndedAt: snap.endedAt,
          scanError: snap.error,
        };
      });
      const resumable = rows.filter((row) => row.resumable === "true" && row.jobId)
        .slice(0, 3).map((row) => row.jobId);
      if (resumable.length > 0 && hasPerm("manage_sources")) {
        await storagePost("scan/resume", { jobIds: resumable });
      }
    } catch (error) {
      if (!isAbortError(error)) {
        // Network blip: keep current state, wait for next tick.
      }
    }
  })().finally(() => {
    if (pollController === controller) {
      pollController = null;
      pollInFlight = null;
    }
  });
  return pollInFlight;
}

function startPolling() {
  if (pollHandle.value !== null) return;
  const schedule = () => {
    if (!mounted || document.hidden || !anyRunning.value || pollHandle.value !== null) return;
    pollHandle.value = window.setTimeout(() => {
      pollHandle.value = null;
      void pollScanStatus().finally(() => {
        if (anyRunning.value) schedule();
      });
    }, POLL_INTERVAL_MS);
  };
  schedule();
}

function stopPolling() {
  if (pollHandle.value !== null) {
    clearTimeout(pollHandle.value);
    pollHandle.value = null;
  }
  if (pollController) {
    pollController.abort();
    pollController = null;
    pollInFlight = null;
  }
}

function handleVisibilityChange() {
  if (document.hidden) {
    stopPolling();
  } else {
    if (anyRunning.value) {
      void pollScanStatus();
      startPolling();
    }
  }
}

const editing = ref<Source | null>(null);
const editForm = ref({ name: "", base_url: "", username: "", password: "", root_path: "", enabled: true, mode: "library" as "library" | "sync_only", region: "us-east-1", presignUsername: "", presignPassword: "", cacheTier: "off" as "off" | "standard" | "extended" });

function openEdit(s: Source) {
  editing.value = s;
  editForm.value = { name: s.name, base_url: s.base_url, username: s.username, password: "", root_path: s.rootPath, enabled: s.enabled, mode: s.mode, region: s.region || "us-east-1", presignUsername: s.presignUsername || "", presignPassword: "", cacheTier: s.cacheTier };
}
function closeEdit() { editing.value = null; }

async function saveEdit() {
  if (!editing.value) return;
  const s = editing.value;
  const body: Record<string, unknown> = { id: s.id };
  if (editForm.value.name !== s.name) body.name = editForm.value.name;
  if (editForm.value.base_url !== s.base_url) body.base_url = editForm.value.base_url;
  if (editForm.value.username !== s.username) body.username = editForm.value.username;
  if (editForm.value.password) body.password = editForm.value.password;
  if (editForm.value.root_path !== s.rootPath) body.root_path = editForm.value.root_path;
  if (editForm.value.enabled !== s.enabled) body.enabled = editForm.value.enabled ? 1 : 0;
  if (editForm.value.mode !== s.mode) body.mode = editForm.value.mode;
  if (editForm.value.cacheTier !== s.cacheTier) body.cache_tier = editForm.value.cacheTier;
  if (editForm.value.region !== s.region) body.region = editForm.value.region;
  //      send presign_password only when non-empty (like main password)
  if (s.type === "webdav") {
    body.presign_username = editForm.value.presignUsername; // "" → null in backend
    if (editForm.value.presignPassword) body.presign_password = editForm.value.presignPassword;
  }
  try {
    const xml = await storagePost("sources/update", body);
    if (/status="failed"/.test(xml)) throw new Error("update failed");
    closeEdit(); load(); showToast(t("sources.updated"));
  } catch { showToast(t("sources.updateFailed"), "error"); }
}

function load(): Promise<void> {
  if (loadInFlight) return loadInFlight;
  // Existing sources remain visible during refresh.
  if (!sources.value.length) loading.value = true;
  const controller = new AbortController();
  loadController = controller;
  loadInFlight = (async () => {
    try {
    const xml = await storageFetch("sources/list", undefined, controller.signal);
    if (controller.signal.aborted || !mounted) return;
    const prevById = new Map(sources.value.map((s) => [s.id, s]));
    sources.value = parseXmlAttrs(xml, "source").map((s) => {
      const id = s.id || "";
      const prev = prevById.get(id);
      return {
        id,
        type: s.type || "",
        name: s.name || "",
        base_url: s.baseUrl || "",
        username: s.username || "",
        rootPath: s.rootPath || "",
        enabled: s.enabled === "true" || s.enabled === "1",
        lastSync: s.lastSync && s.lastSync !== "0" ? new Date(parseInt(s.lastSync) * 1000).toLocaleString() : "Never",
        // subsonic rows ever flip to true; r2 / url stay false.
        encrypted: s.encrypted === "true",
        // P4 — mode defaults to "library" when attribute is absent
        mode: (s.mode === "sync_only" ? "sync_only" : "library") as "library" | "sync_only",
        region: s.region || "us-east-1",
        presignUsername: s.presignUsername || "",
        // defaults to "off" when attribute is absent (older cached list response)
        cacheTier: (s.cacheTier === "standard" || s.cacheTier === "extended" ? s.cacheTier : "off") as "off" | "standard" | "extended",
        cachedBytes: parseInt(s.cachedBytes || "0", 10) || 0,
        cacheBudgetBytes: parseInt(s.cacheBudgetBytes || "0", 10) || 0,
        fileCount: parseInt(s.fileCount || "0", 10) || 0,
        sizeBytes: parseInt(s.sizeBytes || "0", 10) || 0,
        accountId: s.accountId || "",
        bucketName: s.bucketName || "",
        scanStatus: prev?.scanStatus ?? "idle",
        scanJobId: prev?.scanJobId ?? null,
        scanTotal: prev?.scanTotal ?? 0,
        scanScanned: prev?.scanScanned ?? 0,
        scanStartedAt: prev?.scanStartedAt ?? 0,
        scanEndedAt: prev?.scanEndedAt ?? null,
        scanError: prev?.scanError ?? null,
      };
    });
    } catch (error) {
      if (!isAbortError(error) && mounted) sources.value = [];
    } finally {
      if (loadController === controller) loading.value = false;
    }
  })().finally(() => {
    if (loadController === controller) loadController = null;
    loadInFlight = null;
  });
  return loadInFlight;
}

async function addSource() {
  try { await storagePost("sources/add", form.value); showForm.value = false; load(); showToast(t("sources.added")); }
  catch { showToast(t("sources.addFailed"), "error"); }
}

async function deleteSource(id: string) {
  if (!confirm(t("sources.deleteConfirm"))) return;
  try { await storagePost("sources/delete", { id }); load(); showToast(t("sources.deleted")); }
  catch { showToast(t("sources.deleteFailed"), "error"); }
}

interface MirrorState {
  running: boolean;
  total: number;
  done: number;
  failed: number;
  inFlight: string[]; // titles currently copying, for the multi-lane progress line
  error: string | null;
}
const mirrorState = ref<Record<string, MirrorState>>({});
const mirrorConfirmSource = ref<Source | null>(null);
const MIRROR_CONCURRENCY = 3;

function mirrorFor(s: Source): MirrorState | null {
  return mirrorState.value[s.id] || null;
}

function startMirror(s: Source) {
  mirrorConfirmSource.value = s;
}
function cancelMirrorConfirm() {
  mirrorConfirmSource.value = null;
}

async function confirmStartMirror() {
  const s = mirrorConfirmSource.value;
  mirrorConfirmSource.value = null;
  if (!s) return;
  // 093f had a real reactivity bug here: it built `st` as a plain object,
  // assigned it into the reactive `mirrorState` record, then kept mutating
  // the pre-assignment local variable — which stays a *raw* object, not the
  // reactive proxy Vue wraps around whatever it stores. Every later `st.x =`
  // therefore bypassed Vue's setter trap entirely, so the progress line
  // never re-rendered (always showing the initial 0/0/0). Re-reading `st`
  // from the record right after insertion makes it the live reactive proxy,
  // matching the pattern Tools.vue's clone/push stages already use correctly.
  mirrorState.value[s.id] = { running: true, total: 0, done: 0, failed: 0, inFlight: [], error: null };
  const st = mirrorState.value[s.id];
  // mirror listing/pagination runs through this browser; pause the
  // background metadata pool for the duration so it doesn't compete for
  // bandwidth with the mirror copy loop.
  try {
    let offset = 0;
    const limit = 50;
    // First fetch to get total
    let text = await storageFetch(`scan/listForMirror?source=${encodeURIComponent(s.id)}&limit=${limit}&offset=0`);
    let data = JSON.parse(text);
    if (!data.ok) throw new Error(data.error || "listForMirror failed");
    st.total = data.total || 0;
    if (st.total === 0) { showToast(t("sources.mirror.none")); st.running = false; return; }
    // Iterate pages; within each page, up to MIRROR_CONCURRENCY items copy
    // in parallel instead of strictly one at a time.
    while (st.running) {
      await mapConcurrent(data.items || [], MIRROR_CONCURRENCY, async (item: any) => {
        const title = item.title || item.storageUri.split("/").pop() || item.instanceId;
        st.inFlight.push(title);
        try {
          // 093f — Preserve the remote directory structure (relative to the
          // source's root_path). storage_uri is `webdav://{sourceId}/{relPath}`
          // where relPath already excludes root_path (the scan walks
          // root_path + relPath). So we strip the `webdav://{sourceId}/`
          // prefix and place the rest at the R2 library root.
          // This keeps the original tree shape from the remote without
          // inventing artist/album dirs that may not exist on the source.
          const relPath = item.storageUri.replace(/^webdav:\/\/[^/]+\//, "");
          const destPath = relPath;
          // Determine suffix from the source URI.
          const filename = relPath.split("/").pop() || item.instanceId;
          const suffix = item.suffix || filename.split(".").pop() || "";
          const contentType = suffix === "flac" ? "audio/flac"
            : suffix === "mp3" ? "audio/mpeg"
            : suffix === "wav" ? "audio/wav"
            : suffix === "ogg" || suffix === "opus" ? "audio/ogg"
            : suffix === "m4a" || suffix === "aac" ? "audio/mp4"
            : "application/octet-stream";
          await crossCopy(item.storageUri, "r2", destPath, {
            masterId: item.masterId,
            suffix,
            contentType,
            size: item.size,
            sourceInstanceId: item.instanceId,
          });
          st.done++;
        } catch (e) {
          st.failed++;
          st.error = e instanceof Error ? e.message : String(e);
          // Continue to next item — one failure shouldn't abort the whole mirror.
        } finally {
          const idx = st.inFlight.indexOf(title);
          if (idx >= 0) st.inFlight.splice(idx, 1);
        }
      }, () => !st.running);
      offset += data.items?.length || 0;
      if (!st.running || offset >= st.total || (data.items?.length || 0) < limit) break;
      // Fetch next page
      text = await storageFetch(`scan/listForMirror?source=${encodeURIComponent(s.id)}&limit=${limit}&offset=${offset}`);
      data = JSON.parse(text);
      if (!data.ok) throw new Error(data.error || "listForMirror pagination failed");
    }
    showToast(t("sources.mirror.done", { done: st.done, failed: st.failed }));
  } catch (e) {
    st.error = e instanceof Error ? e.message : String(e);
    showToast(t("sources.mirror.failed", { error: st.error }), "error");
  } finally {
    st.running = false;
    st.inFlight = [];
  }
}

function stopMirror(sId: string) {
  const st = mirrorState.value[sId];
  if (st) st.running = false;
}

async function scanSource(s: Source, force = false) {
  // spinner instead of staying on "Scan". The 1st pollScanStatus() will
  // replace this with the real running snapshot (jobs are inserted
  // synchronously inside scan/start before the response returns, see
  // worker/src/endpoints/storage/scan.ts:50-107).
  // side so every existing instance gets an UPDATE + tag_scanned=0 reset. This
  // gives the user a way to say "I know nothing changed metadata-wise but
  // re-run the metadata pipeline anyway" — the common-case incremental scan
  // would otherwise return instantly and feel like the button did nothing.
  launching.value.add(s.id);
  // Optimistically mark the row as running so the badge updates without
  // waiting for the next poll tick.
  sources.value = sources.value.map((x) => x.id === s.id
    ? { ...x, scanStatus: "running" as ScanState, scanScanned: 0, scanTotal: 0, scanError: null }
    : x);
  try {
    const params: Record<string, string> = { id: s.id };
    if (force) params.force = "1";
    const xml = await storageFetch("scan/start", params);
    const res = parseXmlAttrs(xml, "source")[0];
    if (!res) throw new Error("no scan job created");
    if (res.error) throw new Error(res.error);
    showToast(force ? t("sources.scanStatus.forceStartToast") : t("sources.scanStatus.startToast"));
    // Pull status right away so the X/Y counter starts moving.
    await pollScanStatus();
    startPolling();
  } catch (e) {
    launching.value.delete(s.id);
    sources.value = sources.value.map((x) => x.id === s.id
      ? { ...x, scanStatus: "failed" as ScanState, scanError: e instanceof Error ? e.message : String(e) }
      : x);
    showToast(t("sources.scanFailed") + (e instanceof Error && e.message !== "scan failed" ? `: ${e.message}` : ""), "error");
  }
}

function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function relativeTime(ts: number): string {
  if (!ts) return "";
  const now = Math.floor(Date.now() / 1000);
  const diff = Math.max(0, now - ts);
  if (diff < 10) return t("sources.scanStatus.relative.justNow");
  if (diff < 60) return t("sources.scanStatus.relative.secondsAgo", { n: diff });
  if (diff < 3600) return t("sources.scanStatus.relative.minutesAgo", { n: Math.floor(diff / 60) });
  if (diff < 86400) return t("sources.scanStatus.relative.hoursAgo", { n: Math.floor(diff / 3600) });
  return t("sources.scanStatus.relative.daysAgo", { n: Math.floor(diff / 86400) });
}

function formatDuration(startedAt: number, endedAt: number | null): string {
  if (!startedAt) return "—";
  const end = endedAt || Math.floor(Date.now() / 1000);
  const diff = Math.max(0, end - startedAt);
  if (diff < 60) return t("sources.scanStatus.durationSeconds", { n: diff });
  return t("sources.scanStatus.durationMinutes", { n: Math.floor(diff / 60) });
}

function formatStarted(ts: number): string {
  if (!ts) return "—";
  return new Date(ts * 1000).toLocaleString();
}

function statusLabel(s: Source): string {
  if (s.scanStatus === "running") {
    if (s.scanTotal > 0 || s.scanScanned > 0) {
      return t("sources.scanStatus.running", { scanned: s.scanScanned, total: s.scanTotal || "…" });
    }
    return t("sources.scanStatus.runningUnknown");
  }
  if (s.scanStatus === "completed") {
    return t("sources.scanStatus.completed", {
      total: s.scanTotal,
      relative: relativeTime(s.scanEndedAt || s.scanStartedAt),
    });
  }
  if (s.scanStatus === "failed") return t("sources.scanStatus.failed");
  return t("sources.scanStatus.idle");
}

const migrating = ref(false);
async function migratePasswords() {
  if (migrating.value) return;
  if (!confirm(t("sources.migrateConfirm"))) return;
  migrating.value = true;
  try {
    const xml = await storagePost("sources/migratePasswords", {});
    // The endpoint emits JSON (the rest of /storage/ is JSON-shaped), but
    // storagePost returns the body as text. Parse it; if it doesn't look like
    // JSON, surface a generic failure.
    let body: { ok?: boolean; migrated?: number; failed?: number; total?: number; error?: string };
    try { body = JSON.parse(xml); }
    catch { showToast(t("sources.migrateFailed"), "error"); return; }
    if (!body.ok) {
      showToast(body.error || t("sources.migrateFailed"), "error");
      return;
    }
    if ((body.total ?? 0) === 0) {
      showToast(t("sources.migrateNoneed"));
    } else {
      showToast(t("sources.migrateSuccess", {
        migrated: body.migrated ?? 0,
        failed: body.failed ?? 0,
      }));
    }
    await load();
  } catch {
    showToast(t("sources.migrateFailed"), "error");
  } finally {
    migrating.value = false;
  }
}

interface R2ReleaseConfig { enabled: boolean; targetSourceId: string; idleDays: number; minAgeDays: number; dailyLimitMb: number }
interface R2ReleaseRun { ts?: number; released?: number; alreadyOnTarget?: number; failed?: number; bytes?: number; error?: string }

const releaseConfig = ref<R2ReleaseConfig>({ enabled: false, targetSourceId: "", idleDays: 90, minAgeDays: 30, dailyLimitMb: 2048 });
const releaseLastRun = ref<R2ReleaseRun | null>(null);
const releasePreview = ref<{ count: number; bytes: number; monthlySavingUsd: number } | null>(null);
const releaseBusy = ref<"" | "save" | "preview" | "run">("");

const releaseTargets = computed(() => sources.value.filter((s) => (s.type === "s3" || s.type === "webdav") && s.enabled && s.mode === "library"));
const releaseTarget = computed(() => releaseTargets.value.find((s) => s.id === releaseConfig.value.targetSourceId));

async function loadRelease() {
  if (!hasPerm("manage_sources")) return;
  try {
    const data = JSON.parse(await storageFetch("sources/r2Release"));
    releaseConfig.value = data.config;
    releaseLastRun.value = data.lastRun;
  } catch { /* card stays at defaults */ }
}

async function saveRelease() {
  releaseBusy.value = "save";
  try {
    const data = JSON.parse(await storagePost("sources/r2Release", releaseConfig.value));
    if (!data.ok) throw new Error(data.error);
    releasePreview.value = null;
    showToast(t("sources.r2Release.saved"));
  } catch { showToast(t("sources.r2Release.saveFailed"), "error"); }
  releaseBusy.value = "";
}

async function previewRelease() {
  releaseBusy.value = "preview";
  try {
    releasePreview.value = JSON.parse(await storageFetch("sources/r2Release/preview"));
  } catch { showToast(t("sources.r2Release.previewFailed"), "error"); }
  releaseBusy.value = "";
}

async function runRelease() {
  releaseBusy.value = "run";
  try {
    const data = JSON.parse(await storagePost("sources/r2Release/run", {}));
    if (!data.ok) throw new Error(data.error);
    releaseLastRun.value = { ts: Math.floor(Date.now() / 1000), ...data.result };
    releasePreview.value = null;
    showToast(t("sources.r2Release.runDone", { count: data.result.released + data.result.alreadyOnTarget, failed: data.result.failed }));
    void load();
  } catch { showToast(t("sources.r2Release.runFailed"), "error"); }
  releaseBusy.value = "";
}

interface R2ClassConfig { enabled: boolean; demoteMargin: number; promoteMargin: number; horizonMonths: number; dailyLimitMb: number }
interface R2ClassRun { ts?: number; demoted?: number; failed?: number; bytes?: number }
interface R2ClassPreview {
  breakEvenReadsPerMonth: number;
  standard: { count: number; bytes: number }; infrequentAccess: { count: number; bytes: number };
  demote: { count: number; bytes: number }; monthlyCostUsd: { allStandard: number; model: number };
}

const classConfig = ref<R2ClassConfig>({ enabled: false, demoteMargin: 0.5, promoteMargin: 1.5, horizonMonths: 3, dailyLimitMb: 10240 });
const classLastRun = ref<R2ClassRun | null>(null);
const classPreview = ref<R2ClassPreview | null>(null);
const classBusy = ref<"" | "save" | "preview" | "run">("");

async function loadStorageClass() {
  if (!hasPerm("manage_sources")) return;
  try {
    const data = JSON.parse(await storageFetch("sources/r2StorageClass"));
    classConfig.value = data.config;
    classLastRun.value = data.lastRun;
  } catch { /* card stays at defaults */ }
}

async function saveStorageClass() {
  classBusy.value = "save";
  try {
    const data = JSON.parse(await storagePost("sources/r2StorageClass", classConfig.value));
    if (!data.ok) throw new Error(data.error);
    classPreview.value = null;
    showToast(t("sources.r2StorageClass.saved"));
  } catch { showToast(t("sources.r2StorageClass.saveFailed"), "error"); }
  classBusy.value = "";
}

async function previewStorageClass() {
  classBusy.value = "preview";
  try {
    classPreview.value = JSON.parse(await storageFetch("sources/r2StorageClass/preview"));
  } catch { showToast(t("sources.r2StorageClass.previewFailed"), "error"); }
  classBusy.value = "";
}

async function runStorageClass() {
  classBusy.value = "run";
  try {
    const data = JSON.parse(await storagePost("sources/r2StorageClass/run", {}));
    if (!data.ok) throw new Error(data.error);
    classLastRun.value = { ts: Math.floor(Date.now() / 1000), ...data.result };
    classPreview.value = null;
    showToast(t("sources.r2StorageClass.runDone", { demoted: data.result.demoted, failed: data.result.failed }));
  } catch { showToast(t("sources.r2StorageClass.runFailed"), "error"); }
  classBusy.value = "";
}

onMounted(async () => {
  mounted = true;
  document.addEventListener("visibilitychange", handleVisibilityChange);
  void loadRelease();
  void loadStorageClass();
  await load();
  if (!mounted) return;
  await pollScanStatus();
  if (!mounted) return;
  if (anyRunning.value) startPolling();
});

onUnmounted(() => {
  mounted = false;
  stopPolling();
  loadController?.abort();
  document.removeEventListener("visibilitychange", handleVisibilityChange);
});
</script>

<template>
  <div class="page">
    <div class="page-header">
      <div>
        <div class="mono-label">{{ t("sources.label") }}</div>
        <h1 class="page-title">{{ t("sources.title") }}</h1>
      </div>
      <div class="page-header-actions">
        <button v-if="isAdmin" :class="showForm ? 'btn-secondary' : 'btn-primary'" @click="showForm = !showForm">{{ showForm ? t("common.cancel") : t("sources.add") }}</button>
      </div>
    </div>

    <!-- P5: use class instead of inline style; width matches grid columns -->
    <div v-if="showForm" class="card source-form">
      <div class="card-header"><span class="card-title">{{ t("sources.newSource") }}</span></div>
      <div class="form-grid-2">
        <div class="form-group">
          <label class="form-label">{{ t("sources.type") }}</label>
          <FluentSelect v-model="form.type" class="form-select" :aria-label="t('sources.type')" :options="[{ value: 'webdav', label: 'WebDAV' }, { value: 'subsonic', label: 'Subsonic' }, { value: 's3', label: t('sources.typeS3') }]" />
        </div>
        <div class="form-group"><label class="form-label">{{ t("sources.alias") }}</label><input v-model="form.name" maxlength="256" class="form-input" :placeholder="t('sources.aliasPlaceholder')" /></div>
        <div class="form-group">
          <label class="form-label">{{ t("sources.baseUrl") }}</label>
          <input v-model="form.base_url" maxlength="512" class="form-input" :placeholder="form.type === 's3' ? t('sources.s3EndpointPlaceholder') : 'https://...'" />
          <span v-if="form.type === 'webdav'" class="field-hint">{{ t("sources.webdavColdStorageHint") }}</span>
        </div>
        <div class="form-group"><label class="form-label">{{ t("sources.username") }}</label><input v-model="form.username" maxlength="64" class="form-input" /></div>
        <div class="form-group"><label class="form-label">{{ t("sources.password") }}</label><input v-model="form.password" type="password" maxlength="256" class="form-input" /></div>
        <div class="form-group span-all">
          <label class="form-label">{{ t("sources.rootPath") }}</label>
          <input v-model="form.root_path" maxlength="256" class="form-input" :placeholder="form.type === 's3' ? 'bucket' : '/music'" />
          <span class="field-hint">{{ form.type === 's3' ? t('sources.s3BucketHint') : t('sources.rootPathHint') }}</span>
        </div>
        <!-- region field (S3 only) -->
        <div v-if="form.type === 's3'" class="form-group span-all">
          <label class="form-label">{{ t("sources.s3Region") }}</label>
          <input v-model="form.region" maxlength="256" class="form-input" :placeholder="t('sources.s3RegionPlaceholder')" />
          <span class="field-hint">{{ t("sources.s3RegionHint") }}</span>
        </div>
        <!-- P4: mode selector -->
        <div class="form-group span-all">
          <label class="form-label">{{ t("sources.mode.label") }}</label>
          <FluentSelect v-model="form.mode" class="form-select" :aria-label="t('sources.mode.label')" :options="[{ value: 'library', label: t('sources.mode.library') }, { value: 'sync_only', label: t('sources.mode.syncOnly') }]" />
          <span class="field-hint">{{ t("sources.mode.hint") }}</span>
        </div>
        <div v-if="form.type === 'webdav'" class="form-group span-all">
          <label class="form-label">{{ t("sources.presignCreds") }} <span class="field-hint-inline">({{ t("common.optional") }})</span></label>
          <input v-model="form.presign_username" maxlength="64" class="form-input" :placeholder="t('sources.presignUsername')" autocomplete="off" />
          <input v-model="form.presign_password" type="password" maxlength="256" class="form-input" style="margin-top:0.4rem" :placeholder="t('sources.presignPassword')" autocomplete="new-password" />
          <span class="field-hint">{{ t("sources.presignCredsHint") }}</span>
        </div>
        <div v-if="form.type === 'webdav' || form.type === 's3'" class="form-group span-all">
          <label class="form-label">{{ t("sources.cacheTier.label") }}</label>
          <FluentSelect v-model="form.cache_tier" class="form-select" :aria-label="t('sources.cacheTier.label')" :options="[{ value: 'off', label: t('sources.cacheTier.off') }, { value: 'standard', label: t('sources.cacheTier.standard') }, { value: 'extended', label: t('sources.cacheTier.extended') }]" />
          <span class="field-hint">{{ t("sources.cacheTier.hint") }}</span>
        </div>
        <button class="btn-primary span-all" @click="addSource">{{ t("sources.save") }}</button>
      </div>
      <div class="corner corner-tl"></div>
      <div class="corner corner-br"></div>
    </div>

    <div v-if="hasPerm('manage_sources')" class="card release-card">
      <div class="card-header"><span class="card-title">{{ t("sources.r2Release.title") }}</span></div>
      <span class="field-hint release-intro">{{ t("sources.r2Release.hint") }}</span>
      <div class="form-grid-2">
        <div class="form-group enabled-row span-all">
          <label class="form-label enabled-label">{{ t("sources.r2Release.enabled") }}</label>
          <FluentSwitch :aria-label="t('sources.r2Release.enabled')" v-model="releaseConfig.enabled" />
        </div>
        <div class="form-group span-all">
          <label class="form-label">{{ t("sources.r2Release.target") }}</label>
          <FluentSelect v-model="releaseConfig.targetSourceId" class="form-select" :aria-label="t('sources.r2Release.target')" :options="[{ value: '', label: t('sources.r2Release.noTarget') }, ...releaseTargets.map((s) => ({ value: s.id, label: s.name || s.base_url }))]" />
          <span v-if="releaseTarget && releaseTarget.cacheTier === 'off'" class="field-hint">{{ t("sources.r2Release.cacheOffWarning") }}</span>
        </div>
        <div class="form-group"><label class="form-label">{{ t("sources.r2Release.idleDays") }}</label><input v-model.number="releaseConfig.idleDays" type="number" min="1" max="3650" class="form-input" /></div>
        <div class="form-group"><label class="form-label">{{ t("sources.r2Release.minAgeDays") }}</label><input v-model.number="releaseConfig.minAgeDays" type="number" min="0" max="3650" class="form-input" /></div>
        <div class="form-group span-all"><label class="form-label">{{ t("sources.r2Release.dailyLimitMb") }}</label><input v-model.number="releaseConfig.dailyLimitMb" type="number" min="1" class="form-input" /></div>
        <div class="release-actions span-all">
          <button class="btn-primary" :disabled="releaseBusy !== ''" @click="saveRelease">{{ t("sources.save") }}</button>
          <button class="btn-secondary" :disabled="releaseBusy !== ''" @click="previewRelease">{{ t("sources.r2Release.preview") }}</button>
          <button class="btn-secondary" :disabled="releaseBusy !== '' || !releaseConfig.enabled || !releaseConfig.targetSourceId" @click="runRelease">{{ releaseBusy === "run" ? t("sources.r2Release.running") : t("sources.r2Release.runNow") }}</button>
        </div>
        <span v-if="releasePreview" class="field-hint span-all">{{ t("sources.r2Release.previewResult", { count: releasePreview.count, size: formatBytes(releasePreview.bytes), cost: releasePreview.monthlySavingUsd.toFixed(2) }) }}</span>
        <span v-if="releaseLastRun?.ts" class="field-hint span-all">
          {{ t("sources.r2Release.lastRun", { time: new Date(releaseLastRun.ts * 1000).toLocaleString(), released: (releaseLastRun.released ?? 0) + (releaseLastRun.alreadyOnTarget ?? 0), size: formatBytes(releaseLastRun.bytes ?? 0), failed: releaseLastRun.failed ?? 0 }) }}
        </span>
      </div>
    </div>

    <div v-if="hasPerm('manage_sources')" class="card release-card">
      <div class="card-header"><span class="card-title">{{ t("sources.r2StorageClass.title") }}</span></div>
      <span class="field-hint release-intro">{{ t("sources.r2StorageClass.hint") }}</span>
      <div class="form-grid-2">
        <div class="form-group enabled-row span-all">
          <label class="form-label enabled-label">{{ t("sources.r2StorageClass.enabled") }}</label>
          <FluentSwitch :aria-label="t('sources.r2StorageClass.enabled')" v-model="classConfig.enabled" />
        </div>
        <div class="form-group"><label class="form-label">{{ t("sources.r2StorageClass.demoteMargin") }}</label><input v-model.number="classConfig.demoteMargin" type="number" min="0.01" max="100" step="0.1" class="form-input" /></div>
        <div class="form-group"><label class="form-label">{{ t("sources.r2StorageClass.promoteMargin") }}</label><input v-model.number="classConfig.promoteMargin" type="number" min="0.01" max="100" step="0.1" class="form-input" /></div>
        <div class="form-group"><label class="form-label">{{ t("sources.r2StorageClass.horizonMonths") }}</label><input v-model.number="classConfig.horizonMonths" type="number" min="1" max="120" step="1" class="form-input" /></div>
        <div class="form-group span-all"><label class="form-label">{{ t("sources.r2StorageClass.dailyLimitMb") }}</label><input v-model.number="classConfig.dailyLimitMb" type="number" min="1" class="form-input" /></div>
        <div class="release-actions span-all">
          <button class="btn-primary" :disabled="classBusy !== ''" @click="saveStorageClass">{{ t("sources.save") }}</button>
          <button class="btn-secondary" :disabled="classBusy !== ''" @click="previewStorageClass">{{ t("sources.r2StorageClass.refresh") }}</button>
          <button class="btn-secondary" :disabled="classBusy !== '' || !classConfig.enabled" @click="runStorageClass">{{ classBusy === "run" ? t("sources.r2StorageClass.running") : t("sources.r2StorageClass.runNow") }}</button>
        </div>
        <span v-if="classPreview" class="field-hint span-all">{{ t("sources.r2StorageClass.previewResult", { standardCount: classPreview.standard.count, standardSize: formatBytes(classPreview.standard.bytes), iaCount: classPreview.infrequentAccess.count, iaSize: formatBytes(classPreview.infrequentAccess.bytes), demoteCount: classPreview.demote.count, demoteSize: formatBytes(classPreview.demote.bytes), breakEven: classPreview.breakEvenReadsPerMonth.toFixed(2), allStandard: classPreview.monthlyCostUsd.allStandard.toFixed(2), model: classPreview.monthlyCostUsd.model.toFixed(2) }) }}</span>
        <span v-if="classLastRun?.ts" class="field-hint span-all">
          {{ t("sources.r2StorageClass.lastRun", { time: new Date(classLastRun.ts * 1000).toLocaleString(), demoted: classLastRun.demoted ?? 0, size: formatBytes(classLastRun.bytes ?? 0), failed: classLastRun.failed ?? 0 }) }}
        </span>
      </div>
    </div>

    <!-- P3: loading state -->
    <div v-if="loading" class="loading-state">{{ t("common.loading") }}</div>
    <div v-else class="grid grid-2">
      <div v-for="s in sources" :key="s.id" class="card hoverable source-card">
        <!-- Top: type badge + status badges (info row). Just identity/config
             flags here — scan/parse progress and R2's equivalent live down
             in source-meta below, alongside the rest of the source's info. -->
        <div class="source-header">
          <span class="status-badge info">{{ s.type.toUpperCase() }}</span>
          <div class="source-badges">
            <span :class="['status-badge', s.enabled ? 'success' : 'error']">{{ s.enabled ? t("sources.active") : t("sources.disabled") }}</span>
            <span v-if="s.mode === 'sync_only'" class="status-badge mode-sync" :title="t('sources.mode.hint')">{{ t("sources.mode.syncOnly") }}</span>
            <span v-if="s.type === 'webdav' && s.presignUsername" class="status-badge presign-set" :title="t('sources.presignStatusSet')">⊙ {{ t("sources.presignCreds") }}</span>
            <span v-if="s.cacheTier !== 'off'" class="status-badge cache-tier-set" :title="t('sources.cacheTier.hint')">{{ t(`sources.cacheTier.${s.cacheTier}`) }}</span>
          </div>
        </div>
        <!-- Info section -->
        <div class="source-name">{{ s.name || s.base_url }}</div>
        <div v-if="s.name" class="source-url">{{ s.base_url }}</div>
        <div class="source-meta">
          <!-- R2 has no URL/username/password (native binding) — account id
               + bucket name are its equivalent "where does this point to"
               fields, replacing the webdav/s3-only rows above them. -->
          <template v-if="s.type === 'r2'">
            <span v-if="s.accountId">{{ t("sources.r2AccountId") }}: {{ s.accountId }}</span>
            <span v-if="s.bucketName">{{ t("sources.r2Bucket") }}: {{ s.bucketName }}</span>
          </template>
          <template v-else>
            <span v-if="s.username">{{ t("sources.user") }}: {{ s.username }}</span>
            <span v-if="s.rootPath">{{ t("sources.root") }}: {{ s.rootPath }}</span>
            <span v-if="s.type === 's3'">{{ t("sources.s3Region") }}: {{ s.region }}</span>
          </template>
          <span>{{ t("sources.size") }}: {{ formatBytes(s.sizeBytes) }} ({{ s.fileCount }})</span>
          <span v-if="s.cacheTier !== 'off'">{{ t("sources.cacheTier.usage") }}: {{ formatBytes(s.cachedBytes) }} / {{ formatBytes(s.cacheBudgetBytes) }}</span>
          <template v-if="isAdmin && s.scanStatus === 'running'">
            <span class="scan-pill scan-pill-running">
              <span class="scan-spinner" aria-hidden="true"></span>
              <span class="scan-pill-text">{{ statusLabel(s) }}</span>
            </span>
          </template>
          <!-- Completed is a routine steady-state, not something that needs
               pill emphasis — plain text like the lastSync fallback below. -->
          <span v-else-if="isAdmin && s.scanStatus === 'completed'">{{ statusLabel(s) }}</span>
          <template v-else-if="isAdmin && s.scanStatus === 'failed'">
            <span class="scan-pill scan-pill-failed">
              <span class="scan-icon" aria-hidden="true"><Icon name="cross" /></span>
              <span class="scan-pill-text">{{ s.scanError ? s.scanError : t("sources.scanStatus.failed") }}</span>
            </span>
          </template>
          <template v-else>
            <span v-if="s.lastSync !== 'Never'">{{ t("sources.lastSync") }}: {{ s.lastSync }}</span>
            <span v-else class="text-muted">{{ t("sources.notSynced") }}</span>
          </template>
        </div>
        <!-- Real determinate progress bar for a running scan, once the
             job has reported a total (early on, total=0 and the spinner in
             the pill above is the only signal — that's still correct since
             there's genuinely nothing to show a percentage of yet). Reuses
             the same visual language as mirror-progress below. -->
        <div v-if="isAdmin && s.scanStatus === 'running' && s.scanTotal > 0" class="scan-progress">
          <div class="scan-progress-bar">
            <div class="scan-progress-fill" :style="{ width: Math.min(100, (s.scanScanned / s.scanTotal) * 100) + '%' }"></div>
          </div>
        </div>
        <!-- Mirror progress (if active) -->
        <div v-if="mirrorFor(s)" class="mirror-progress">
          <div class="mirror-progress-meta">
            {{ t("sources.mirror.progress", { done: mirrorFor(s)!.done, total: mirrorFor(s)!.total, failed: mirrorFor(s)!.failed }) }}
          </div>
          <div class="mirror-progress-bar">
            <div class="mirror-progress-fill" :style="{ width: (mirrorFor(s)!.total > 0 ? (mirrorFor(s)!.done / mirrorFor(s)!.total * 100) : 0) + '%' }"></div>
          </div>
          <div v-if="mirrorFor(s)?.inFlight.length" class="mirror-current">{{ mirrorFor(s)!.inFlight.join(" · ") }}</div>
          <div v-if="mirrorFor(s)?.error" class="mirror-error">{{ mirrorFor(s)!.error }}</div>
        </div>
        <!-- Bottom: action buttons (vertical) -->
        <div v-if="isAdmin" class="source-actions-vertical">
          <!-- R2 is scanned via the native MUSIC_BUCKET binding (asyncScanR2Source)
               instead of WebDAV/S3 HTTP, but shares the exact same /scan/start
               endpoint, scan_jobs polling and rescan/re-parse buttons. -->
          <template v-if="(s.type === 'webdav' || s.type === 's3' || s.type === 'r2') && s.scanStatus !== 'running'">
            <button
              :class="s.scanStatus === 'idle' ? 'btn-primary' : 'btn-secondary'"
              @click="scanSource(s, $event.shiftKey)"
            >
             {{ s.scanStatus === 'completed' ? t('sources.scanStatus.rescan') : s.scanStatus === 'failed' ? t('sources.scanStatus.retry') : t('sources.scanStatus.idle') }}
            </button>
            <!-- This used to be a Shift+click gesture on the button above
                 with zero UI discoverability (the forceHint locale string
                 was defined but never rendered anywhere) — now a real,
                 visible button. Labelled "re-parse" (not "rescan") because
                 the distinguishing effect of force=true is re-extracting
                 metadata for every file regardless of ETag, not the file
                 listing itself — "scan" is reserved for discovering files. -->
            <button
              class="btn-secondary"
              :title="t('sources.scanStatus.forceRescanHint')"
              @click="scanSource(s, true)"
            >{{ t("sources.scanStatus.forceRescan") }}</button>
          </template>
          <button v-if="s.type === 'webdav' && !(mirrorFor(s)?.running)" class="btn-secondary" @click="startMirror(s)">{{ t("sources.mirror.btn") }}</button>
          <button v-if="mirrorFor(s)?.running" class="btn-danger" @click="stopMirror(s.id)">{{ t("sources.mirror.stop") }}</button>
          <!-- R2 has nothing left worth editing through this generic modal
               (no URL/credentials; name/mode aren't exposed as a dedicated
               R2 flow) — hide the button rather than open a mostly-empty form. -->
          <button v-if="s.type !== 'r2'" class="btn-secondary" @click="openEdit(s)">{{ t("common.edit") }}</button>
          <!-- R2 is a built-in pseudo-source (id='r2-local', synthesised
               by /storage/sources/list when no real row exists yet) — it
               can't actually be removed, deleting the row just makes the next
               list call resynthesise a fresh default. Hide the button
               entirely rather than show a delete action that doesn't really
               delete anything. -->
          <button v-if="s.id !== 'r2-local'" class="btn-danger" @click="deleteSource(s.id)">{{ t("common.delete") }}</button>
        </div>
        <div class="corner corner-tr"></div>
        <div class="corner corner-bl"></div>
      </div>
      <!-- P3: empty state only shown after loading completes -->
      <div v-if="!sources.length" class="empty-state" style="grid-column:1/-1">
        <div class="empty-state-icon"><Icon name="empty" /></div><div>{{ t("sources.empty") }}</div>
      </div>
    </div>

    <!-- In-app confirm modal for "镜像到 R2", replacing window.confirm().
         A native confirm() blocks the whole page (including any assistive/
         automation tooling attached to the tab) until a human answers it in
         a dialog the page itself can't style or recover from — this modal
         behaves like every other confirmation in the app instead. -->
    <div v-if="mirrorConfirmSource" class="modal-backdrop" @click.self="cancelMirrorConfirm">
      <div class="modal">
        <div class="modal-title">{{ t("sources.mirror.confirmTitle") }}</div>
        <p class="mirror-confirm-text">
          {{ t("sources.mirror.confirm", { name: mirrorConfirmSource.name || mirrorConfirmSource.base_url }) }}
        </p>
        <div class="modal-actions">
          <button class="btn-secondary" @click="cancelMirrorConfirm">{{ t("common.cancel") }}</button>
          <button class="btn-primary" @click="confirmStartMirror">{{ t("sources.mirror.btn") }}</button>
        </div>
        <div class="corner corner-tl"></div>
        <div class="corner corner-br"></div>
      </div>
    </div>

    <!-- Edit modal -->
    <div v-if="editing" class="modal-backdrop" @click.self="closeEdit">
      <div class="modal">
        <div class="modal-title">{{ t("sources.editSource") }}</div>
        <div class="form-grid-2">
          <div class="form-group"><label class="form-label">{{ t("sources.alias") }}</label><input v-model="editForm.name" maxlength="256" class="form-input" :placeholder="t('sources.aliasPlaceholder')" /></div>
          <!-- R2 is accessed via the native MUSIC_BUCKET binding, never HTTP
               base_url/username/password are meaningless for it and only
               confused the editing experience. Only show them for the
               storage types that actually use them. -->
          <template v-if="editing?.type !== 'r2'">
            <div class="form-group"><label class="form-label">{{ t("sources.baseUrl") }}</label><input v-model="editForm.base_url" maxlength="512" class="form-input" placeholder="https://..." /></div>
            <div class="form-group"><label class="form-label">{{ t("sources.username") }}</label><input v-model="editForm.username" maxlength="64" class="form-input" /></div>
            <div class="form-group">
              <label class="form-label">{{ t("sources.password") }}</label>
              <input v-model="editForm.password" type="password" maxlength="256" class="form-input" :placeholder="t('sources.passwordKeep')" />
            </div>
          </template>
          <div class="form-group span-all">
            <label class="form-label">{{ t("sources.rootPath") }}</label>
            <input v-model="editForm.root_path" maxlength="256" class="form-input" placeholder="/music" />
            <span class="field-hint">{{ t("sources.rootPathHint") }}</span>
          </div>
          <!-- P4: mode selector in edit modal -->
          <div class="form-group span-all">
            <label class="form-label">{{ t("sources.mode.label") }}</label>
            <FluentSelect v-model="editForm.mode" class="form-select" :aria-label="t('sources.mode.label')" :options="[{ value: 'library', label: t('sources.mode.library') }, { value: 'sync_only', label: t('sources.mode.syncOnly') }]" />
            <span class="field-hint">{{ t("sources.mode.hint") }}</span>
          </div>
          <div v-if="editing?.type === 'webdav' || editing?.type === 's3'" class="form-group span-all">
            <label class="form-label">{{ t("sources.cacheTier.label") }}</label>
            <FluentSelect v-model="editForm.cacheTier" class="form-select" :aria-label="t('sources.cacheTier.label')" :options="[{ value: 'off', label: t('sources.cacheTier.off') }, { value: 'standard', label: t('sources.cacheTier.standard') }, { value: 'extended', label: t('sources.cacheTier.extended') }]" />
            <span class="field-hint">{{ t("sources.cacheTier.hint") }}</span>
          </div>
          <!-- region field in edit modal (shown for all types; only meaningful for s3) -->
          <div v-if="editing?.type === 's3'" class="form-group span-all">
            <label class="form-label">{{ t("sources.s3Region") }}</label>
            <input v-model="editForm.region" maxlength="256" class="form-input" :placeholder="t('sources.s3RegionPlaceholder')" />
            <span class="field-hint">{{ t("sources.s3RegionHint") }}</span>
          </div>
          <div v-if="editing?.type === 'webdav'" class="presign-always-section span-all">
            <div class="form-group">
              <label class="form-label">{{ t("sources.presignCreds") }} <span class="field-hint-inline">({{ t("common.optional") }})</span></label>
              <input v-model="editForm.presignUsername" maxlength="64" class="form-input" :placeholder="t('sources.presignUsername')" autocomplete="off" />
            </div>
            <div class="form-group">
              <label class="form-label">{{ t("sources.presignPassword") }}</label>
              <input v-model="editForm.presignPassword" type="password" maxlength="256" class="form-input" :placeholder="editForm.presignUsername ? t('sources.passwordKeep') : t('sources.presignPassword')" autocomplete="new-password" />
            </div>
            <span class="field-hint">{{ t("sources.presignCredsHint") }}</span>
          </div>
          <div class="form-group enabled-row span-all">
            <label class="form-label enabled-label">{{ t("sources.enabled") }}</label>
            <FluentSwitch :aria-label="t('sources.enabled')" v-model="editForm.enabled" />
          </div>
        </div>
        <div class="modal-actions">
          <button class="btn-secondary" @click="closeEdit">{{ t("common.cancel") }}</button>
          <button class="btn-primary" @click="saveEdit">{{ t("sources.update") }}</button>
        </div>
        <div class="corner corner-tl"></div>
        <div class="corner corner-br"></div>
      </div>
    </div>

    <div v-if="toast.show" :class="['toast', `toast-${toast.type}`]">{{ toast.msg }}</div>
  </div>
</template>

<style scoped>
.page-header-actions { display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap; }

/* yellow caution variant for the plaintext badge. status-badge already
   provides success/error/info; warn is added inline so we don't have to
   touch palette.css for this task. */
.status-badge.warn {
  background: rgba(234, 179, 8, 0.15);
  color: #facc15;
  border-color: rgba(234, 179, 8, 0.45);
}

/* P4: purple variant for sync_only mode badge */
.status-badge.mode-sync {
  background: rgba(139, 92, 246, 0.15);
  color: #a78bfa;
  border-color: rgba(139, 92, 246, 0.4);
}

/* P3: loading placeholder */
.loading-state {
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  letter-spacing: 0.1em;
  color: var(--color-text-muted);
  padding: 2.5rem 0;
  text-align: center;
}

/* P5: form card — wide enough for two-column grid */
.source-form {
  margin-bottom: 1.25rem;
  max-width: 700px;
}

/* Widen the edit modal to fit the 2-col form grid */
.modal {
  width: 680px;
  max-width: 90vw;
}

/* P5: form vertical stack — replaces repeated inline style */
.form-stack {
  display: flex;
  flex-direction: column;
  gap: 0.8rem;
}

/* Two-column adaptive form grid (single-column below 640 px) */
.form-grid-2 {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 0.8rem;
}
@media (max-width: 640px) {
  .form-grid-2 {
    grid-template-columns: 1fr;
  }
}
.form-grid-2 .span-all {
  grid-column: 1 / -1;
}

.source-card { display: flex; flex-direction: column; gap: 0.55rem; }

/* P5: allow the header to wrap gracefully on narrow cards */
.source-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.5rem;
  flex-wrap: wrap;
}

/* P5: right side of header — two stable rows (badges | actions) */
.source-right {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 0.35rem;
}

/* Badge group: encrypted + enabled + mode + scan-pill */
.source-badges {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  flex-wrap: wrap;
  justify-content: flex-end;
}

/* Action group: scan/rescan/retry + edit + delete */
.source-actions-vertical {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0.4rem;
  margin-top: 0.8rem;
}
.source-actions-vertical button {
  text-align: center;
  padding: 0.5rem 1rem;
}

.mirror-confirm-text {
  margin: 0.5rem 0 0;
  font-size: var(--fs-sm);
  color: var(--color-text-secondary);
  line-height: 1.5;
}

/* 093f — Mirror to R2 progress */
.mirror-progress {
  margin-top: 0.6rem;
  padding: 0.5rem 0.7rem;
  border-left: 3px solid var(--color-accent-primary);
  background: var(--color-surface-2, rgba(255,255,255,0.03));
  border-radius: 4px;
}
.mirror-progress-meta {
  font-size: var(--fs-sm);
  color: var(--color-text-secondary);
  font-family: var(--font-mono);
}
.mirror-progress-bar {
  margin-top: 0.3rem;
  height: 4px;
  background: var(--color-border-subtle);
  border-radius: 2px;
  overflow: hidden;
}
.mirror-progress-fill {
  height: 100%;
  background: linear-gradient(90deg, var(--color-accent-primary), rgba(255,255,255,0.55), var(--color-accent-primary));
  background-size: 200% 100%;
  transition: width 0.3s;
  animation: progressShimmer 1.6s linear infinite;
}
.mirror-current {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  margin-top: 0.3rem;
  font-size: var(--fs-sm);
  color: var(--color-text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mirror-current::before {
  content: "";
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--color-accent-primary);
  animation: mirrorPulse 1.4s ease-in-out infinite;
}
@keyframes mirrorPulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.3; }
}
.mirror-error {
  margin-top: 0.2rem;
  font-size: var(--fs-sm);
  color: var(--color-accent-warning, #b45309);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.source-name {
  font-size: var(--fs-base);
  font-weight: 600;
  color: var(--color-text-primary);
  letter-spacing: 0.01em;
}
.source-url {
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  color: var(--color-accent-primary);
  word-break: break-all;
}

/* P5: tighter row-gap so wrapped lines don't have uneven spacing */
.source-meta {
  display: flex;
  column-gap: 1rem;
  row-gap: 0.3rem;
  flex-wrap: wrap;
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  letter-spacing: 0.08em;
  color: var(--color-text-secondary);
}

.text-muted { color: var(--color-text-muted); }
.field-hint {
  display: block;
  margin-top: 0.25rem;
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  color: var(--color-text-muted);
}

.release-card { margin-bottom: 1rem; }
.release-intro { margin: 0 0 0.75rem; }
.release-actions { display: flex; gap: 0.5rem; flex-wrap: wrap; }
.enabled-row { display: flex; align-items: center; gap: 0.8rem; }
/* P5: remove inline style="margin-bottom:0" from label inside enabled-row */
.enabled-label { margin-bottom: 0; }

/* scan status pill (running/completed/failed) */
.scan-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.2rem 0.55rem;
  border-radius: 999px;
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  letter-spacing: 0.05em;
  border: 1px solid var(--color-border, rgba(255,255,255,0.12));
  background: rgba(255, 255, 255, 0.03);
  /* P5: cap pill width so long error text doesn't stretch the card */
  max-width: 240px;
  overflow: hidden;
}
.scan-pill-text {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.scan-pill-running {
  color: var(--color-accent-primary);
  border-color: var(--color-accent-primary);
}
.scan-pill-completed {
  color: var(--color-success, #4ade80);
  border-color: rgba(74, 222, 128, 0.4);
}
.scan-pill-failed {
  color: var(--color-error, #f87171);
  border-color: rgba(248, 113, 113, 0.4);
}
.scan-icon { font-weight: 700; flex-shrink: 0; }
.scan-spinner {
  display: inline-block;
  width: 0.85em;
  height: 0.85em;
  border-radius: 50%;
  border: 2px solid currentColor;
  border-top-color: transparent;
  animation: scanSpin 0.85s linear infinite;
  flex-shrink: 0;
}
@keyframes scanSpin {
  to { transform: rotate(360deg); }
}

/* Determinate scan progress bar (shown once a job reports a total
   alongside the spinner pill above). The shimmer sweep gives the bar visual
   life instead of a flat static fill, matching the mirror-progress bar's
   upgrade below. */
.scan-progress { margin-top: 0.5rem; }
.scan-progress-bar {
  height: 4px;
  background: var(--color-border-subtle);
  border-radius: 2px;
  overflow: hidden;
}
.scan-progress-fill {
  height: 100%;
  background: linear-gradient(90deg, var(--color-accent-primary), rgba(255,255,255,0.55), var(--color-accent-primary));
  background-size: 200% 100%;
  transition: width 0.3s;
  animation: progressShimmer 1.6s linear infinite;
}
@keyframes progressShimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}

/* history toggle + table */
.scan-history-toggle {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-top: 0.25rem;
}
.link-button {
  background: none;
  border: none;
  padding: 0;
  cursor: pointer;
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  letter-spacing: 0.05em;
  color: var(--color-accent-primary);
  text-decoration: underline dotted;
}
.link-button:hover { color: var(--color-text-primary); }
.mono-subtle {
  margin-left: 0.3rem;
  color: var(--color-text-muted);
}
.scan-history {
  margin-top: 0.4rem;
  padding: 0.6rem 0.75rem;
  border: 1px dashed var(--color-border, rgba(255,255,255,0.12));
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.02);
}
.scan-history-title {
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  letter-spacing: 0.1em;
  color: var(--color-text-secondary);
  margin-bottom: 0.4rem;
}
.scan-history-empty {
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  color: var(--color-text-muted);
}
.scan-history-table {
  width: 100%;
  border-collapse: collapse;
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
}
.scan-history-table th,
.scan-history-table td {
  text-align: left;
  padding: 0.25rem 0.4rem;
  border-bottom: 1px solid rgba(255, 255, 255, 0.06);
}
.scan-history-table th {
  color: var(--color-text-secondary);
  font-weight: 500;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.mono-cell {
  font-family: var(--font-mono);
  color: var(--color-text-primary);
}

/* presign read-only account badge (teal/cyan variant) */
.status-badge.presign-set {
  background: rgba(6, 182, 212, 0.12);
  color: #22d3ee;
  border-color: rgba(6, 182, 212, 0.35);
}

/* cache tier badge (amber variant, distinct from mode/presign) */
.status-badge.cache-tier-set {
  background: rgba(245, 158, 11, 0.12);
  color: #f59e0b;
  border-color: rgba(245, 158, 11, 0.35);
}

/* presign section inside edit modal (always visible) */
.presign-always-section {
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
  padding: 0.7rem 0.85rem;
  border: 1px dashed rgba(6, 182, 212, 0.3);
  border-radius: 4px;
  background: rgba(6, 182, 212, 0.04);
}
.field-hint-inline {
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  color: var(--color-text-muted);
  font-weight: normal;
}
</style>
