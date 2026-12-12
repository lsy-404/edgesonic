
<script setup lang="ts">
// SPDX-License-Identifier: AGPL-3.0-or-later
import { ref, computed, onMounted, onBeforeUnmount, nextTick, watch } from "vue";
import type { CSSProperties } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useI18n } from "vue-i18n";
import { useAuth, parseXmlAttrs, formatSize } from "../api";
import DestinationPath from "../components/DestinationPath.vue";
import { droppedFiles } from "../lib/dropFiles";
import { mapConcurrent } from "../lib/concurrency";
import { choosePairedNames, classifyUploadItems, ENCRYPTED_AUDIO_EXTENSIONS, isUploadIncluded, normalizeAudioOrder, pairedCandidateNames, pairedUploadGroups, suffixOf, uploadPathFor, type UploadGroup, type UploadItem } from "../lib/uploadQueue";
import { convertEncryptedFile, LocalFileConversionError } from "../lib/localAudioConvert";
import { ConversionMemoryLimitError, runUploadPipeline, type UploadResources } from "../lib/uploadPipeline";
import { compareDirectoryEntries, compareFileEntries, type FileSortDirection, type FileSortKey } from "../lib/fileSort";
import TagEditor from "../components/TagEditor.vue";
import ScrapeButton from "../components/ScrapeButton.vue";
import type { ScrapeResult } from "../../../shared/scrape";
import { extractMetadata } from "../lib/metadata";
import { isScrollInsideElement, placeFloatingPoint } from "../lib/floatingPlacement";
import Icon from "../components/Icon.vue";
import ShareDialog from "../components/ShareDialog.vue";
import { usePlayerStore, type Track } from "../stores/player";
import { FluentSelect } from "@platform-kit/fluent/vue";

const { t } = useI18n();
const { authFetch, storageFetch, storagePost, tagFetch, uploadFile, checkUploadConflicts, crossCopy, writeTags, batchWriteTags, tidyFolder, restUrl, hasPerm, coverArtUrl, submitUploadedMetadata, queueUploadedMetadataFallback } = useAuth();
const player = usePlayerStore();
const route = useRoute();
const router = useRouter();

interface StorageSource { id: string; type: string; name: string; baseUrl: string; }
interface DirEntry { name: string; modifiedAt: number | null; }
interface FileEntry { name: string; size: number; contentType: string | null; uri: string; modifiedAt: number | null; }

const sources = ref<StorageSource[]>([]);
const requestedSource = typeof route.query.source === "string" ? route.query.source : "r2";
const currentSource = ref(requestedSource || "r2");

function routePath(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return "";
  const segments = value.split("/").filter((segment) => segment && segment !== "." && segment !== "..");
  return segments.join("/");
}

const path = ref(routePath(route.query.path));
const locateFileName = ref(typeof route.query.file === "string" ? route.query.file : "");
const deleteLocatedFile = ref(route.query.delete === "true");
const dirs = ref<DirEntry[]>([]);
const files = ref<FileEntry[]>([]);
const loading = ref(false);
const fileSortKey = ref<FileSortKey>("name");
const fileSortDirection = ref<FileSortDirection>("asc");
const foldersFirst = ref(true);

const showUpload = ref(false);
const uploadPanel = ref<HTMLElement | null>(null);
const uploadInput = ref<HTMLInputElement | null>(null);
const syncUploadInput = ref<HTMLInputElement | null>(null);
interface LocalConversionState {
  sourceName: string;
  status: "pending" | "converting" | "uploading" | "uploaded" | "skipped" | "failed";
  progress: number;
  cipher?: string;
  outputName?: string;
  error?: string;
  errorCode?: LocalFileConversionError["code"] | "memory_limit";
}
type LocalUploadItem = UploadItem<File> & { conversion?: LocalConversionState };
const uploadQueue = ref<LocalUploadItem[]>([]);
const uploadProgressList = ref<number[]>([]); // 0-100 per file; -1 = failed, -2 = skipped
const uploadDoneCount = ref(0);
const uploadFailedNames = ref<string[]>([]);
const uploadBusy = ref(false);
const dropReading = ref(false);
const draggingFiles = ref(false);
const conversionBusy = ref(false);
const uploadMsg = ref("");
const uploadErr = ref(false);
const includeLyrics = ref(true);
const includeVariants = ref(true);
const UPLOAD_CONCURRENCY = 3;
const CONVERSION_CONCURRENCY = 2;
const MAX_CONVERSION_BYTES = 256 * 1024 * 1024;
type UploadConflictChoice = "skip" | "overwrite" | "rename" | "cancel";
interface UploadConflictEntry { name: string; key: string }
const uploadConflictModal = ref<{ files: UploadConflictEntry[] } | null>(null);
let uploadConflictResolver: ((choice: UploadConflictChoice) => void) | null = null;
let uploadConflictPromise: Promise<UploadConflictChoice> | null = null;

interface CrossCopyItem { file: FileEntry; status: "pending" | "copying" | "done" | "failed"; error?: string; }
const crossCopyModal = ref<{ files: FileEntry[] } | null>(null);
const crossCopyDestSource = ref("r2");
const crossCopyDestPath = ref("");
const crossCopyBusy = ref(false);
const crossCopyQueue = ref<CrossCopyItem[]>([]);
const selectedFiles = ref<Set<string>>(new Set()); // keyed by FileEntry.uri
const selectedDirs = ref<Set<string>>(new Set());
const CROSS_COPY_CONCURRENCY = 3;

const scanning = ref(false);
const scanProcessed = ref(0);
const scanRemaining = ref<number | null>(null);

const pendingCount = ref(0);

const renamingFile = ref<string | null>(null); // file name currently being renamed
const renamingDir = ref<string | null>(null); // folder name currently being renamed
const renameInput = ref("");
const opModal = ref<{ files: FileEntry[]; dirs: string[]; mode: "move" | "copy"; base: string } | null>(null);
const opBusy = ref(false);
const opQueue = ref<Array<{ kind: "file" | "dir"; name: string; key: string; status: "pending" | "running" | "done" | "failed"; error?: string }>>([]);
const OP_CONCURRENCY = 3;
interface DestNode { name: string; path: string; children: DestNode[] | null; expanded: boolean; loading: boolean }
const destTreeRoot = ref<DestNode | null>(null);
const destTreeElement = ref<HTMLElement | null>(null);
const destTreeWorking = ref(false);
let destTreeGeneration = 0;
const opDestSelected = ref("");
const treeNewFolderName = ref("");
const treeNewFolderBusy = ref(false);
const destLocked = computed(() => opBusy.value || destTreeWorking.value || treeNewFolderBusy.value);
const deleteConfirmModal = ref<{ files: FileEntry[]; dirs: string[]; base: string } | null>(null);

const newFolderModal = ref(false);
const newFolderName = ref("");
const newFolderBusy = ref(false);

const toast = ref({ show: false, msg: "", type: "success" });
function showToast(msg: string, type = "success") {
  toast.value = { show: true, msg, type };
  setTimeout(() => { toast.value.show = false; }, 3000);
}

import { useDemoMode } from "../stores/demoMode";

const demoMode = useDemoMode();
// Upload file-type filter. The default covers what belongs in a music
// folder: audio plus the lyric sidecars the player reads back, plain text
// and cover-style images — the same set the upload endpoint accepts without
// allow_all_file_types. When the server has enabled that flag AND the user
// explicitly picks "all" from the dropdown, we drop the accept attribute so
// any file can be selected. The backend still validates the suffix
// regardless, so this is purely a UX hint.
const COMPANION_ACCEPT = ".lrc,.ttml,.krc,.elrc,.txt,image/*";
const LOCAL_CONVERT_ACCEPT = Array.from(ENCRYPTED_AUDIO_EXTENSIONS, (ext) => `.${ext}`).join(",");
const uploadAcceptMode = ref<"music" | "all">("music");
const uploadAccept = computed(() => (uploadAcceptMode.value === "music" ? `audio/*,${COMPANION_ACCEPT},${LOCAL_CONVERT_ACCEPT}` : undefined));
const canSelectAllFiles = computed(() => demoMode.allowAllFileTypes);

// Pre-transcode options, asked per-upload instead of as a global Settings
// default (nothing ever consumed the old global setting — see profiles.ts).
// Collapsed by default; expanding it lets the uploader pick which
// additional playback qualities should be pre-generated right away instead
// of waiting for the first /rest/stream request at that quality.
const showPreTranscode = ref(false);
const preTranscodeProfiles = ref<string[]>([]);
const PRE_TRANSCODE_PROFILES: { id: string; label: string }[] = [
  { id: "mp3-128k", label: "MP3 128 kbps" },
  { id: "mp3-192k", label: "MP3 192 kbps" },
  { id: "aac-128k", label: "AAC 128 kbps" },
  { id: "opus-128k", label: "Opus 128 kbps" },
  { id: "flac-lossless", label: "FLAC" },
  { id: "wav-lossless", label: "WAV" },
];

const canUpload = computed(() => hasPerm("upload"));
const canDeleteFiles = computed(() => hasPerm("delete"));
const canScan = computed(() => hasPerm("manage_files"));
const canManageFiles = computed(() => hasPerm("manage_files"));
const canShare = computed(() => hasPerm("share"));
const isR2 = computed(() => currentSource.value === "r2");
const crumbs = computed(() => (path.value ? path.value.split("/") : []));
const uploadTarget = computed(() => (currentSource.value === "r2" ? "r2" : "webdav"));

const selectedDirEntries = computed(() => dirs.value.filter((d) => selectedDirs.value.has(d.name)));
const selectedFileEntries = computed(() => files.value.filter((f) => selectedFiles.value.has(f.uri)));
const selectedTotal = computed(() => selectedDirEntries.value.length + selectedFileEntries.value.length);
const hasDirSelection = computed(() => selectedDirEntries.value.length > 0);
const allSelected = computed(() => selectedTotal.value > 0 && selectedTotal.value === dirs.value.length + files.value.length);
const activeUploadItems = computed(() => uploadQueue.value.filter((item) =>
  item.kind !== "encrypted" && (!!item.pairedDestination || isUploadIncluded(item, { includeLyrics: includeLyrics.value, includeVariants: includeVariants.value })),
));
const activeUploadSet = computed(() => new Set(activeUploadItems.value));

function uploadKindLabel(kind: UploadItem["kind"]) { return t(`files.uploadKinds.${kind}`); }

function clearSelection() {
  selectedFiles.value.clear();
  selectedDirs.value.clear();
}

function toggleDirSelect(d: DirEntry) {
  if (selectedDirs.value.has(d.name)) selectedDirs.value.delete(d.name);
  else selectedDirs.value.add(d.name);
}

function toggleSelectAll() {
  if (allSelected.value) { clearSelection(); return; }
  selectedDirs.value = new Set(dirs.value.map((d) => d.name));
  selectedFiles.value = new Set(files.value.map((f) => f.uri));
}

function shortUrl(u: string): string {
  try { return new URL(u).host; } catch { return u; }
}

function sourceLabel(id: string): string {
  if (id === "r2") return "R2";
  const s = sources.value.find((x) => x.id === id);
  if (!s) return id;
  return s.name || `${s.type.toUpperCase()} · ${shortUrl(s.baseUrl)}`;
}

function r2Key(f: FileEntry): string {
  return f.uri.startsWith("r2://") ? f.uri.slice(5) : f.uri;
}

async function loadSources() {
  try {
    const xml = await storageFetch("sources/list");
    sources.value = parseXmlAttrs(xml, "source")
      .filter((s) => s.enabled === "true" || s.enabled === "1")
      // R2 already has its own dedicated hardcoded tab above (id='r2',
      // wired to the isR2/r2Key() code path) — /storage/sources/list may
      // also include a synthesised R2 row (id='r2-local') so it's editable
      // from the Sources page. Filtering it out here avoids rendering two
      // separate "R2" tabs for what the user experiences as one storage.
      .filter((s) => s.type !== "r2")
      .map((s) => ({ id: s.id || "", type: s.type || "", name: s.name || "", baseUrl: s.baseUrl || "" }));
  } catch { sources.value = []; }
}

async function loadDir() {
  loading.value = true;
  renamingFile.value = null;
  renamingDir.value = null;
  try {
    const text = await storageFetch("files/list", { source: currentSource.value, path: path.value });
    const data = JSON.parse(text);
    if (data.ok !== true) throw new Error(data.error || "list failed");
    dirs.value = (data.dirs || []).slice();
    files.value = (data.files || []).slice();
    applyFileSort();
    void revealRequestedFile();
  } catch {
    dirs.value = [];
    files.value = [];
    showToast(t("files.loadFailed"), "error");
  } finally {
    loading.value = false;
  }
}

function applyFileSort() {
  dirs.value = dirs.value.slice().sort((a, b) => compareDirectoryEntries(a, b, fileSortKey.value, fileSortDirection.value));
  files.value = files.value.slice().sort((a, b) => compareFileEntries(a, b, fileSortKey.value, fileSortDirection.value));
}
watch([fileSortKey, fileSortDirection, foldersFirst], applyFileSort);

function formatModifiedTime(value: number | null): string {
  return value === null ? t("files.timeUnknown") : new Date(value * 1000).toLocaleString();
}

function selectSource(id: string) {
  currentSource.value = id;
  path.value = "";
  clearSelection();
  loadDir();
  // the count tracks the active source.
  loadPending();
}

async function loadPending() {
  if (!currentSource.value || currentSource.value === "r2") {
    pendingCount.value = 0;
    return;
  }
  try {
    const text = await storageFetch("scan/pending", {
      source: currentSource.value,
      limit: "1",
    });
    const data = JSON.parse(text);
    pendingCount.value = data?.ok ? (data.total ?? 0) : 0;
  } catch {
    pendingCount.value = 0;
  }
}

function enterDir(name: string) {
  path.value = path.value ? `${path.value}/${name}` : name;
  clearSelection();
  loadDir();
}

function goCrumb(index: number) {
  path.value = index < 0 ? "" : crumbs.value.slice(0, index + 1).join("/");
  clearSelection();
  loadDir();
}

function conversionErrorText(error: unknown) {
  const code: LocalFileConversionError["code"] | "memory_limit" = error instanceof LocalFileConversionError
    ? error.code
    : error instanceof ConversionMemoryLimitError ? "memory_limit" : "invalid_file";
  const detail = error instanceof Error ? error.message : String(error);
  return { code, detail, text: t(`files.localConvert.errors.${code}`) };
}

const encryptedKinds = computed(() => {
  const seen = new Set<string>();
  const result = new Map<LocalUploadItem, "audio" | "variant">();
  for (const item of uploadQueue.value) {
    if (item.kind !== "audio" && item.kind !== "variant" && item.kind !== "encrypted") continue;
    const key = item.relativeDir + "\0" + item.stem;
    if (item.kind === "encrypted") result.set(item, seen.has(key) ? "variant" : "audio");
    seen.add(key);
  }
  return result;
});
function encryptedUploadKind(item: LocalUploadItem): "audio" | "variant" {
  return encryptedKinds.value.get(item) || "audio";
}

function isEncryptedUploadIncluded(item: LocalUploadItem) {
  return item.kind === "encrypted" && item.conversion?.status !== "failed" &&
    (!!item.pairedDestination || encryptedUploadKind(item) !== "variant" || includeVariants.value);
}

function askUploadConflict(files: UploadConflictEntry[]): Promise<UploadConflictChoice> {
  if (uploadConflictPromise) {
    const known = new Set(uploadConflictModal.value?.files.map((file) => file.key) || []);
    uploadConflictModal.value?.files.push(...files.filter((file) => !known.has(file.key)));
    return uploadConflictPromise;
  }
  uploadConflictModal.value = { files: [...files] };
  uploadConflictPromise = new Promise<UploadConflictChoice>((resolve) => { uploadConflictResolver = resolve; });
  return uploadConflictPromise;
}

function chooseUploadConflict(choice: UploadConflictChoice) {
  const resolve = uploadConflictResolver;
  uploadConflictResolver = null;
  uploadConflictPromise = null;
  uploadConflictModal.value = null;
  resolve?.(choice);
}

function setUploadFiles(files: File[], append = false) {
  if (!files.length || uploadBusy.value) return;
  if (append && uploadQueue.value.some(item => item.pairedDestination)) {
    showToast(t("files.uploadConflict.pairQueueLocked"), "error");
    return;
  }
  const previous = append ? uploadQueue.value : [];
  const pending = new Map(previous.map(item => [item.file.webkitRelativePath || item.file.name, item.file]));
  const excluded = new Set(previous.filter(item => !item.selected).map(item => item.file));
  for (const file of files) pending.set(file.webkitRelativePath || file.name, file);
  uploadErr.value = false;
  uploadMsg.value = "";
  uploadQueue.value = normalizeAudioOrder(classifyUploadItems([...pending.values()]).map((item) => (
    item.kind === "encrypted"
      ? { ...item, selected: true, conversion: { sourceName: item.file.name, status: "pending", progress: 0 } }
      : { ...item, selected: !excluded.has(item.file) }
  )));
  uploadProgressList.value = uploadQueue.value.map(item => item.pairedDestination?.done ? 100 : 0);
}

function onUploadFile(e: Event) {
  const target = e.target as HTMLInputElement;
  if (target.files?.length && !dropReading.value) setUploadFiles(Array.from(target.files));
}

function hasDraggedFiles(event: DragEvent) {
  return !event.defaultPrevented && !(event.target instanceof Element && event.target.closest(".modal-backdrop")) &&
    Array.from(event.dataTransfer?.types || []).includes("Files");
}

function onDragOver(event: DragEvent) {
  if (!hasDraggedFiles(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = canUpload.value && !uploadBusy.value && !dropReading.value ? "copy" : "none";
  draggingFiles.value = true;
}

function onDragLeave(event: DragEvent) {
  if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) draggingFiles.value = false;
}

async function onDrop(event: DragEvent) {
  draggingFiles.value = false;
  if (!event.dataTransfer || !hasDraggedFiles(event)) return;
  event.preventDefault();
  if (!canUpload.value || uploadBusy.value || dropReading.value) {
    showToast(t(!canUpload.value ? "files.dropNoPermission" : "files.dropBusy"), "error");
    return;
  }
  if (uploadQueue.value.some(item => item.pairedDestination)) {
    showToast(t("files.uploadConflict.pairQueueLocked"), "error");
    return;
  }
  const source = currentSource.value;
  const destination = path.value;
  dropReading.value = true;
  try {
    const files = await droppedFiles(event.dataTransfer);
    if (source !== currentSource.value || destination !== path.value || !canUpload.value) {
      showToast(t("files.dropDestinationChanged"), "error");
    } else if (!files.length) {
      showToast(t("files.dropEmpty"), "error");
    } else {
      setUploadFiles(files, true);
      showUpload.value = true;
      await nextTick();
      uploadPanel.value?.scrollIntoView({ block: "start" });
      showToast(t("files.dropReady", { n: uploadQueue.value.length }));
    }
  } catch {
    showToast(t("files.dropFailed"), "error");
  } finally {
    dropReading.value = false;
  }
}

async function doUpload() {
  if (uploadBusy.value || dropReading.value) return;
  const target = uploadTarget.value;
  const sourceKey = currentSource.value;
  const sourceId = target === "webdav" ? sourceKey : undefined;
  const directory = path.value;
  const ready = activeUploadItems.value;
  const encrypted = uploadQueue.value.filter(isEncryptedUploadIncluded);
  const selected = [...ready, ...encrypted];
  if (selected.some(item => item.pairedDestination && (item.pairedDestination.source !== sourceKey || item.pairedDestination.directory !== directory))) {
    uploadErr.value = true;
    uploadMsg.value = t("files.uploadConflict.pairDestinationChanged");
    showToast(uploadMsg.value, "error");
    return;
  }
  const groups = pairedUploadGroups(selected);
  const grouped = new Set(groups.flatMap(group => [...group.audio, ...group.lyrics]));
  const indexes = new Map(uploadQueue.value.map((item, index) => [item, index]));
  const indexOfItem = (item: LocalUploadItem) => indexes.get(item)!;
  const pendingReady = ready.filter(item => !item.pairedDestination?.done);
  const retained = new Set<LocalUploadItem>();
  const settled = new Set<LocalUploadItem>();
  if (!ready.length && !encrypted.length) { uploadMsg.value = t("files.selectFileFirst"); uploadErr.value = true; return; }
  uploadBusy.value = true;
  conversionBusy.value = encrypted.length > 0;
  uploadErr.value = false;
  uploadDoneCount.value = 0;
  uploadFailedNames.value = [];
  uploadProgressList.value = uploadQueue.value.map(item => item.pairedDestination?.done ? 100 : 0);
  const total = selected.filter(item => !item.pairedDestination?.done).length;
  let resetQueue = true;
  let uploadCancelled = false;
  let uploadSkippedCount = 0;
  let metadataPendingCount = 0;
  let metadataProtectedCount = 0;
  let pairedError = "";
  let conflictChoice: UploadConflictChoice | null = null;
  try {
    const knownConflicts = pendingReady.length > 0
      ? await checkUploadConflicts(target, pendingReady.map((item) => ({
        name: item.pairedDestination?.name || item.uploadName || item.file.name,
        path: uploadPathFor(directory, item),
      })), sourceId)
      : { items: [], conflicts: [] };
    let readyToUpload = ready.filter(item => !grouped.has(item));
    if (knownConflicts.conflicts.length > 0) {
      conflictChoice = await askUploadConflict(knownConflicts.conflicts);
      if (conflictChoice === "cancel") {
        resetQueue = false;
        uploadMsg.value = t("files.uploadConflict.cancelledBeforeStart");
        return;
      }
      if (conflictChoice === "skip") {
        const conflictKeys = new Set(knownConflicts.conflicts.map((entry) => entry.key));
        readyToUpload = readyToUpload.filter((item) => {
          if (!conflictKeys.has(joinPath(uploadPathFor(directory, item) || "", item.uploadName || item.file.name))) return true;
          uploadProgressList.value[indexOfItem(item)] = -2;
          uploadSkippedCount++;
          return false;
        });
      }
    }

    const resolvePolicy = async (item: LocalUploadItem, index: number, file: File): Promise<"error" | "overwrite" | "rename" | null> => {
      if (uploadCancelled) {
        retained.add(item);
        uploadProgressList.value[index] = -2;
        uploadSkippedCount++;
        return null;
      }
      if (conflictChoice === "overwrite" || conflictChoice === "rename") return conflictChoice;
      const checked = await checkUploadConflicts(target, [{ name: file.name, path: uploadPathFor(directory, item) }], sourceId);
      if (checked.conflicts.length === 0) return "error";
      if (conflictChoice === null) conflictChoice = await askUploadConflict(checked.conflicts);
      if (conflictChoice === "cancel") { uploadCancelled = true; retained.add(item); }
      if (conflictChoice === "skip" || conflictChoice === "cancel") {
        uploadProgressList.value[index] = -2;
        uploadSkippedCount++;
        return null;
      }
      return conflictChoice;
    };

    const uploadFolders = new Map<string, Promise<string>>();
    async function ensureUploadFolder(relativeDir: string) {
      if (!sourceId || !relativeDir) return;
      let path = directory;
      for (const segment of relativeDir.split("/")) {
        path = joinPath(path, segment);
        let request = uploadFolders.get(path);
        if (!request) {
          request = storagePost("files/mkdir", { source: sourceId, path });
          uploadFolders.set(path, request);
        }
        if (!JSON.parse(await request).ok) throw new Error(t("files.folderCreateFailed"));
      }
    }

    const uploadOne = async (item: LocalUploadItem, index: number, file: File, kind: UploadItem["kind"], policy: "error" | "overwrite" | "rename"): Promise<boolean> => {
      uploadMsg.value = t("files.uploadingFile", { current: uploadDoneCount.value + uploadFailedNames.value.length + uploadSkippedCount + 1, total });
      try {
        await ensureUploadFolder(item.relativeDir);
        const raw = await uploadFile(file, target, uploadPathFor(directory, item), {
          sourceId,
          profiles: kind === "audio" || kind === "variant" ? preTranscodeProfiles.value : undefined,
          conflict: policy,
          metadataMode: kind === "audio" || kind === "variant" ? "direct" : undefined,
          onProgress: (loaded, size) => {
            uploadProgressList.value[index] = size > 0 ? Math.round((loaded / size) * 100) : 0;
          },
        });
        uploadProgressList.value[index] = 100;
        uploadDoneCount.value++;
        if (kind === "audio" || kind === "variant") {
          let response: { id?: string; metadataToken?: string; metadataStatus?: "direct" | "queued" | "queue_failed" | "protected" } = {};
          try {
            response = JSON.parse(raw);
            if (!response.id) throw new Error("Audio upload response did not include an instance ID");
            if (response.metadataStatus === "protected") {
              metadataProtectedCount++;
              return true;
            }
            if (!response.metadataToken) {
              metadataPendingCount++;
              return true;
            }
            const tags = await extractMetadata(file);
            const { cover, ...metadataTags } = tags;
            const submitted = await submitUploadedMetadata(
              response.id,
              response.metadataToken,
              metadataTags as Record<string, unknown>,
              cover,
            );
            if (!submitted.ok) throw new Error(submitted.error || "Metadata submission failed");
            if (cover && submitted.coverStatus === "failed") {
              try {
                const fallback = await queueUploadedMetadataFallback(response.id, response.metadataToken, true);
                if (!fallback.ok || (!fallback.queued && !fallback.claimed && !fallback.alreadyScanned)) {
                  throw new Error(fallback.error || "Embedded cover retry was not queued");
                }
                if (fallback.queued) metadataPendingCount++;
              } catch (coverErr) {
                metadataPendingCount++;
                console.error(`[upload] embedded cover retry failed for ${file.name}:`, coverErr);
              }
            } else if (cover && submitted.coverStatus === "invalid") {
              console.warn(`[upload] embedded cover was rejected for ${file.name}`);
            }
          } catch (parseErr) {
            if (response?.id && response.metadataToken) {
              try {
                const fallback = await queueUploadedMetadataFallback(response.id, response.metadataToken);
                if (fallback.ok && (fallback.queued || fallback.claimed || fallback.alreadyScanned)) {
                  if (fallback.queued) metadataPendingCount++;
                  return true;
                }
                throw new Error(fallback.error || "Metadata fallback was not queued");
              } catch (fallbackErr) {
                console.error(`[upload] metadata parse/submit and fallback failed for ${file.name}:`, fallbackErr);
              }
            }
            metadataPendingCount++;
            console.error(`[upload] metadata parse/submit failed for ${file.name}:`, parseErr);
          }
        }
        return true;
      } catch (e) {
        uploadProgressList.value[index] = -1;
        uploadFailedNames.value.push(file.name);
        // Surface the backend's error message (e.g. demo upload cap, R2
        // storage limit) so the user knows why this specific file failed.
        const reason = e instanceof Error ? e.message : String(e);
        if (grouped.has(item)) pairedError = reason;
        showToast(`${t("files.uploadFailed")}: ${reason}`, "error");
        return false;
      }
    };
    const reserved = new Set(ready.map(item => joinPath(uploadPathFor(directory, item) || "", item.pairedDestination?.name || item.uploadName || item.file.name)));
    const initialConflicts = new Set(knownConflicts.conflicts.map(entry => entry.key));
    const firstChoices = new Map<UploadGroup<LocalUploadItem>, string[]>();
    const candidatesToCheck: Array<{ name: string; path?: string }> = [];
    if (conflictChoice === "rename") {
      for (const group of groups.values()) {
        const members = [...group.audio, ...group.lyrics];
        if (group.audio.some(item => item.kind === "encrypted") || members.some(item => item.pairedDestination)) continue;
        if (!members.some(item => initialConflicts.has(joinPath(uploadPathFor(directory, item) || "", item.uploadName || item.file.name)))) continue;
        const stem = group.audio[0].file.name.replace(/\.[^.]+$/, "");
        const names = pairedCandidateNames(members, stem, 1, item => item.uploadName || item.file.name);
        if (names.some((name, index) => reserved.has(joinPath(uploadPathFor(directory, members[index]) || "", name)))) continue;
        firstChoices.set(group, names);
        for (let i = 0; i < members.length; i++) candidatesToCheck.push({ name: names[i], path: uploadPathFor(directory, members[i]) });
      }
    }
    const firstConflicts = candidatesToCheck.length
      ? new Set((await checkUploadConflicts(target, candidatesToCheck, sourceId)).conflicts.map(item => item.key))
      : new Set<string>();
    for (const [group, names] of firstChoices) {
      const members = [...group.audio, ...group.lyrics];
      if (names.some((name, index) => firstConflicts.has(joinPath(uploadPathFor(directory, members[index]) || "", name)))) firstChoices.delete(group);
    }
    async function convertItem(item: LocalUploadItem) {
      item.conversion = { ...item.conversion!, status: "converting", progress: 1 };
      const result = await convertEncryptedFile(item.file, suffixOf(item.file.name), progress => {
        if (item.conversion) item.conversion.progress = progress;
      });
      item.conversion = { ...item.conversion, status: "pending", progress: 100, cipher: result.cipher, outputName: result.file.name };
      return result.file;
    }

    async function processGroup(group: UploadGroup<LocalUploadItem>, resources: UploadResources) {
      const members = [...group.audio, ...group.lyrics];
      const pending = members.filter(item => !item.pairedDestination?.done);
      const keepGroup = () => {
        if (!members.some(item => item.pairedDestination?.done)) {
          for (const item of members) delete item.pairedDestination;
        }
        for (const item of members) retained.add(item);
      };
      if (uploadCancelled) {
        keepGroup();
        uploadSkippedCount += pending.length;
        return;
      }
      const locked = members.some(item => item.pairedDestination);
      if (locked && members.some(item => !item.pairedDestination || item.pairedDestination.source !== sourceKey || item.pairedDestination.directory !== directory)) {
        keepGroup();
        uploadFailedNames.value.push(group.audio[0].file.name);
        pairedError = t("files.uploadConflict.pairDestinationChanged");
        return;
      }
      const converted = new Map<LocalUploadItem, File>();
      const convertedNames = new Map<LocalUploadItem, string>();
      const encryptedItems = group.audio.filter(item => item.kind === "encrypted" && !item.pairedDestination?.done);
      const conversionBytes = encryptedItems.reduce((sum, item) => sum + item.file.size, 0);
      const keepConverted = !locked && conversionBytes <= MAX_CONVERSION_BYTES;
      let releaseGroup: (() => void) | undefined;
      try {
        if (keepConverted && conversionBytes) releaseGroup = await resources.reserve(conversionBytes);
        if (!locked) for (const item of encryptedItems) {
          let release: (() => void) | undefined;
          try {
            if (!keepConverted) release = await resources.reserve(item.file.size);
            const file = await resources.convert(() => convertItem(item));
            convertedNames.set(item, file.name);
            if (keepConverted) converted.set(item, file);
          } catch (error) {
            const failure = conversionErrorText(error);
            item.conversion = { ...item.conversion!, status: "failed", progress: 0, error: failure.text, errorCode: failure.code };
            pairedError = failure.text;
            uploadFailedNames.value.push(item.file.name);
            uploadProgressList.value[indexOfItem(item)] = -1;
            uploadSkippedCount += pending.length - 1;
            keepGroup();
            return;
          } finally { release?.(); }
        }
        const originalName = (item: LocalUploadItem) => item.pairedDestination?.name || item.uploadName || convertedNames.get(item) || item.file.name;
        const pathFor = (item: LocalUploadItem) => uploadPathFor(directory, item);
        const keyFor = (item: LocalUploadItem, name: string) => joinPath(pathFor(item) || "", name);
        const originalFiles = members.map(item => ({ name: originalName(item), path: pathFor(item) }));
        if (new Set(originalFiles.map((file, index) => keyFor(members[index], file.name))).size !== members.length) {
          keepGroup();
          uploadFailedNames.value.push(group.audio[0].file.name);
          pairedError = t("files.uploadConflict.duplicatePair");
          uploadSkippedCount += pending.length - 1;
          return;
        }
        const pendingFiles = pending.map(item => ({ name: originalName(item), path: pathFor(item) }));
        const checked = encryptedItems.length
          ? await checkUploadConflicts(target, pendingFiles, sourceId)
          : { conflicts: pendingFiles.filter(file => initialConflicts.has(joinPath(file.path || "", file.name))).map(file => ({ name: file.name, key: joinPath(file.path || "", file.name) })) };
        if (checked.conflicts.length && conflictChoice === null) conflictChoice = await askUploadConflict(checked.conflicts);
        if (conflictChoice === "cancel" || uploadCancelled) {
          keepGroup();
          uploadCancelled = true;
          uploadSkippedCount += pending.length;
          return;
        }
        if (checked.conflicts.length && conflictChoice === "skip") {
          for (const item of members) settled.add(item);
          uploadSkippedCount += pending.length;
          return;
        }
        if (locked && checked.conflicts.length && conflictChoice === "rename") {
          keepGroup();
          uploadFailedNames.value.push(pending[0].file.name);
          pairedError = t("files.uploadConflict.pairRetryConflict");
          return;
        }
        let names = originalFiles.map(file => file.name);
        if (checked.conflicts.length && conflictChoice === "rename") {
          const stem = originalName(group.audio[0]).replace(/\.[^.]+$/, "");
          names = firstChoices.get(group) || await choosePairedNames(members, stem, originalName, keyFor, reserved, async options => {
            const files = options.flatMap(option => option.map((name, index) => ({ name, path: pathFor(members[index]) })));
            return new Set((await checkUploadConflicts(target, files, sourceId)).conflicts.map(item => item.key));
          });
        }
        for (let i = 0; i < members.length; i++) {
          const item = members[i];
          reserved.add(keyFor(item, names[i]));
          item.pairedDestination ||= { source: sourceKey, directory, name: names[i], done: false };
        }
        let failed = false;
        for (let i = 0; i < members.length; i++) {
          const item = members[i];
          if (item.pairedDestination!.done) continue;
          if (failed || uploadCancelled) {
            uploadProgressList.value[indexOfItem(item)] = -2;
            uploadSkippedCount++;
            failed = true;
            continue;
          }
          let release: (() => void) | undefined;
          try {
            let source = converted.get(item) || item.file;
            if (item.kind === "encrypted" && !converted.has(item)) {
              release = await resources.reserve(item.file.size);
              source = await resources.convert(() => convertItem(item));
            }
            const file = new File([source], names[i], { type: source.type, lastModified: source.lastModified });
            const kind = item.kind === "encrypted" ? encryptedUploadKind(item) : item.kind;
            if (item.conversion) item.conversion.status = "uploading";
            const ok = await resources.upload(() => uploadOne(item, indexOfItem(item), file, kind, conflictChoice === "overwrite" ? "overwrite" : "error"));
            if (item.conversion) item.conversion.status = ok ? "uploaded" : "failed";
            if (ok) item.pairedDestination!.done = true;
            else failed = true;
          } catch (error) {
            const failure = conversionErrorText(error);
            if (item.conversion) item.conversion = { ...item.conversion, status: "failed", error: failure.text, errorCode: failure.code };
            pairedError = failure.text;
            uploadFailedNames.value.push(item.file.name);
            uploadProgressList.value[indexOfItem(item)] = -1;
            failed = true;
          } finally { release?.(); }
        }
        if (failed) keepGroup();
        else for (const item of members) settled.add(item);
      } finally { releaseGroup?.(); }
    }
    await runUploadPipeline({
      groups,
      runGroup: async (group, resources) => {
        try { await processGroup(group, resources); }
        catch (error) {
          const members = [...group.audio, ...group.lyrics];
          if (!members.some(item => item.pairedDestination?.done)) {
            for (const item of members) delete item.pairedDestination;
          }
          for (const item of members) retained.add(item);
          uploadFailedNames.value.push(group.audio[0].file.name);
          pairedError = error instanceof Error ? error.message : String(error);
        }
      },
      ready: readyToUpload.map((item) => ({ item, index: indexOfItem(item) })),
      encrypted: encrypted.filter(item => !uploadCancelled && !grouped.has(item)).map((item) => ({ item, index: indexOfItem(item) })),
      uploadConcurrency: UPLOAD_CONCURRENCY,
      conversionConcurrency: CONVERSION_CONCURRENCY,
      maxConversionBytes: MAX_CONVERSION_BYTES,
      conversionBytes: ({ item }) => item.file.size,
      uploadReady: async ({ item, index }) => {
        if (uploadCancelled) { retained.add(item); uploadSkippedCount++; uploadProgressList.value[index] = -2; return; }
        const policy = conflictChoice === "overwrite" || conflictChoice === "rename" ? conflictChoice : "error";
        const file = item.uploadName ? new File([item.file], item.uploadName, { type: item.file.type }) : item.file;
        await uploadOne(item, index, file, item.kind, policy);
      },
      convert: async ({ item }) => convertItem(item),
      uploadConverted: async ({ item, index }, file) => {
        const policy = await resolvePolicy(item, index, file);
        if (!policy) {
          if (item.conversion) item.conversion.status = "skipped";
        } else {
          if (item.conversion) item.conversion.status = "uploading";
          const ok = await uploadOne(item, index, file, encryptedUploadKind(item), policy);
          if (item.conversion) {
            item.conversion.status = ok ? "uploaded" : "failed";
            if (!ok) item.conversion.error = t("files.uploadFailed");
          }
        }
      },
      onConversionFailure: ({ item }, error) => {
        const failure = conversionErrorText(error);
        item.selected = false;
        item.conversion = {
          ...item.conversion!,
          status: "failed",
          progress: 0,
          error: `${failure.text}${failure.detail ? `: ${failure.detail}` : ""}`,
          errorCode: failure.code,
        };
        uploadFailedNames.value.push(item.file.name);
      },
    });
    conversionBusy.value = false;
    const notices = [
      metadataPendingCount > 0 ? t("files.metadataPending", { n: metadataPendingCount }) : "",
      metadataProtectedCount > 0 ? t("files.metadataProtected", { n: metadataProtectedCount }) : "",
      pairedError,
      retained.size > 0 ? t("files.uploadConflict.pairedRetained") : "",
    ].filter(Boolean);
    const pendingMessage = notices.join(" ");
    if (uploadFailedNames.value.length === 0 && uploadSkippedCount === 0) {
      uploadMsg.value = pendingMessage;
      showToast(pendingMessage || t("files.uploadDone", { n: total }), pendingMessage ? "info" : "success");
    } else {
      const resultMessage = t("files.uploadResult", { done: uploadDoneCount.value, skipped: uploadSkippedCount, failed: uploadFailedNames.value.length });
      uploadMsg.value = pendingMessage ? `${resultMessage} ${pendingMessage}` : resultMessage;
      uploadErr.value = uploadFailedNames.value.length > 0;
      showToast(uploadMsg.value, uploadErr.value ? "error" : "success");
    }
    loadDir();
  } catch (error) {
    resetQueue = false;
    uploadErr.value = true;
    uploadMsg.value = `${t("files.uploadConflict.checkFailed")}: ${error instanceof Error ? error.message : String(error)}`;
    showToast(uploadMsg.value, "error");
  } finally {
    uploadBusy.value = false;
    conversionBusy.value = false;
    if (!resetQueue && settled.size) {
      uploadQueue.value = uploadQueue.value.filter(item => !settled.has(item));
      uploadProgressList.value = uploadQueue.value.map(item => item.pairedDestination?.done ? 100 : 0);
    }
    if (resetQueue) {
      uploadQueue.value = uploadQueue.value.filter(item => retained.has(item));
      for (const item of uploadQueue.value) {
        if (item.conversion) item.conversion = { ...item.conversion, status: item.pairedDestination?.done ? "uploaded" : "pending", progress: 0 };
      }
      uploadProgressList.value = uploadQueue.value.map(item => item.pairedDestination?.done ? 100 : 0);
      if (uploadInput.value) uploadInput.value.value = "";
      if (syncUploadInput.value) syncUploadInput.value.value = "";
    }
  }
}

function openCrossModal(f: FileEntry) {
  crossCopyModal.value = { files: [f] };
  crossCopyDestSource.value = "r2";
  crossCopyDestPath.value = path.value;
  crossCopyQueue.value = [];
}
function openCrossModalBatch() {
  if (hasDirSelection.value) return; // cross-copy is file-only — button is disabled too
  const targets = selectedFileEntries.value;
  if (targets.length === 0) return;
  crossCopyModal.value = { files: targets };
  crossCopyDestSource.value = "r2";
  crossCopyDestPath.value = path.value;
  crossCopyQueue.value = [];
}
function resetCrossModal() {
  crossCopyModal.value = null;
  crossCopyQueue.value = [];
}
// Backdrop / Escape / Cancel only — the busy guard must not reach the success
// path, which closes while the batch flag is still set.
function closeCrossModal() {
  if (crossCopyBusy.value) return; // don't yank the modal away mid-batch
  resetCrossModal();
}
function toggleCrossSelect(f: FileEntry) {
  if (selectedFiles.value.has(f.uri)) selectedFiles.value.delete(f.uri);
  else selectedFiles.value.add(f.uri);
}
function joinPath(dir: string, name: string): string {
  const d = dir.replace(/\/+$/, "");
  return d ? `${d}/${name}` : name;
}

async function confirmCrossOp() {
  if (!crossCopyModal.value || crossCopyBusy.value || sameCrossDestination.value) return;
  const targets = crossCopyModal.value.files;
  crossCopyBusy.value = true;
  crossCopyQueue.value = targets.map((file) => ({ file, status: "pending" }));
  try {
    await mapConcurrent(crossCopyQueue.value, CROSS_COPY_CONCURRENCY, async (item) => {
      item.status = "copying";
      try {
        await crossCopy(item.file.uri, crossCopyDestSource.value, joinPath(crossCopyDestPath.value, item.file.name));
        item.status = "done";
      } catch (e) {
        item.status = "failed";
        item.error = e instanceof Error ? e.message : String(e);
      }
    });
    const failed = crossCopyQueue.value.filter((i) => i.status === "failed").length;
    if (failed === 0) {
      showToast(targets.length > 1 ? t("files.crossCopiedBatch", { n: targets.length }) : t("files.crossCopied"));
      clearSelection();
      resetCrossModal();
    } else {
      showToast(t("files.crossCopyPartialFail", { done: targets.length - failed, failed }), "error");
    }
    loadDir();
  } finally {
    crossCopyBusy.value = false;
  }
}

async function runTagScan() {
  if (scanning.value) return;
  scanning.value = true;
  scanProcessed.value = 0;
  scanRemaining.value = null;
  let totalTagged = 0;
  try {
    for (;;) {
      const text = await tagFetch("read", { batch: "4" });
      const data = JSON.parse(text);
      if (data.ok !== true) { showToast(t("files.scanFailed"), "error"); return; }
      scanProcessed.value += data.processed || 0;
      totalTagged += data.tagged || 0;
      scanRemaining.value = data.remaining ?? 0;
      if (!data.remaining) break;
    }
    showToast(t("files.scanDone", { tagged: totalTagged }));
  } catch {
    showToast(t("files.scanFailed"), "error");
  } finally {
    scanning.value = false;
    scanRemaining.value = null;
  }
}


// The input lives inside a v-for, where a template ref collects into an array;
// only one row is ever in rename mode, so query for the live one instead.
// Files open with the suffix left out of the selection so typing a new name
// doesn't silently drop the extension.
async function focusRenameInput(keepSuffix: boolean) {
  await nextTick();
  const el = document.querySelector<HTMLInputElement>(".entry-list .rename-input");
  if (!el) return;
  el.focus();
  const dot = keepSuffix ? el.value.lastIndexOf(".") : -1;
  if (dot > 0) el.setSelectionRange(0, dot);
  else el.select();
}

function startRename(f: FileEntry) {
  renamingDir.value = null;
  renamingFile.value = f.name;
  renameInput.value = f.name;
  focusRenameInput(true);
}

function startRenameDir(d: DirEntry) {
  renamingFile.value = null;
  renamingDir.value = d.name;
  renameInput.value = d.name;
  focusRenameInput(false);
}

function cancelRename() {
  renamingFile.value = null;
  renamingDir.value = null;
  renameInput.value = "";
}

async function confirmRename(f: FileEntry) {
  const newName = renameInput.value.trim();
  if (!newName || newName === f.name) { cancelRename(); return; }
  const fromKey = r2Key(f);
  const dir = path.value ? path.value + "/" : "";
  const toKey = dir + newName;
  opBusy.value = true;
  try {
    const res = await storagePost("files/move", { key: fromKey, dest: toKey });
    if (!JSON.parse(res).ok) throw new Error();
    showToast(t("files.renamed"));
    loadDir();
  } catch { showToast(t("files.opFailed"), "error"); }
  finally { opBusy.value = false; cancelRename(); }
}

// Folder rename rides on files/moveFolder: a same-parent destination is a
// plain rename as far as the backend is concerned (it only refuses moving a
// folder into itself or a descendant), and it rewrites storage_uri along the
// way, so no dedicated endpoint is needed.
async function confirmRenameDir(d: DirEntry) {
  const newName = renameInput.value.trim();
  if (!newName || newName === d.name) { cancelRename(); return; }
  if (/[\\/]/.test(newName)) { showToast(t("files.folderNameInvalid"), "error"); return; }
  opBusy.value = true;
  try {
    const res = await storagePost("files/moveFolder", {
      path: joinPath(path.value, d.name),
      dest: joinPath(path.value, newName),
    });
    if (!JSON.parse(res).ok) throw new Error();
    showToast(t("files.folderRenamed"));
    loadDir();
  } catch { showToast(t("files.opFailed"), "error"); }
  finally { opBusy.value = false; cancelRename(); }
}

function openMoveModal(f: FileEntry, mode: "move" | "copy") {
  opModal.value = { files: [f], dirs: [], mode, base: path.value };
  opQueue.value = [];
  initDestTree();
}

function openDirMoveModal(d: DirEntry) {
  opModal.value = { files: [], dirs: [d.name], mode: "move", base: path.value };
  opQueue.value = [];
  initDestTree();
}

function openBatchMoveModal() {
  const fileTargets = selectedFileEntries.value;
  const dirTargets = selectedDirEntries.value.map((d) => d.name);
  if (!fileTargets.length && !dirTargets.length) return;
  opModal.value = { files: fileTargets, dirs: dirTargets, mode: "move", base: path.value };
  opQueue.value = [];
  initDestTree();
}

function resetOpModal() {
  opModal.value = null;
  opQueue.value = [];
  destTreeGeneration++;
  destTreeRoot.value = null;
  destTreeWorking.value = false;
  treeNewFolderName.value = "";
}
// Backdrop / Escape / Cancel only — see resetCrossModal above.
function closeOpModal() {
  if (opBusy.value) return;
  if (treeNewFolderBusy.value) return;
  resetOpModal();
}

// Returns null on failure so callers can decide whether to toast — the
// prefetch in initDestTree issues several of these at once and only wants one
// message however many of them fail.
async function fetchDestDirs(p: string): Promise<DestNode[] | null> {
  try {
    const text = await storageFetch("files/list", { source: currentSource.value, path: p });
    const data = JSON.parse(text);
    if (data.ok !== true) throw new Error(data.error || "list failed");
    return (data.dirs || [])
      .slice()
      .sort((a: DirEntry, b: DirEntry) => a.name.localeCompare(b.name))
      .map((d: DirEntry): DestNode => ({ name: d.name, path: joinPath(p, d.name), children: null, expanded: false, loading: false }));
  } catch {
    return null;
  }
}

async function loadDestChildren(node: DestNode) {
  node.loading = true;
  try {
    const children = await fetchDestDirs(node.path);
    if (children === null) {
      showToast(t("files.treeLoadFailed"), "error");
      return false;
    }
    node.children = children;
    return true;
  } finally {
    node.loading = false;
  }
}

async function toggleDestNode(node: DestNode) {
  if (opBusy.value || destTreeWorking.value || node.loading) return;
  const generation = destTreeGeneration;
  destTreeWorking.value = true;
  try {
    if (!node.expanded && node.children === null && !await loadDestChildren(node)) return;
    if (generation === destTreeGeneration) node.expanded = !node.expanded;
  } finally {
    if (generation === destTreeGeneration) destTreeWorking.value = false;
  }
}

async function initDestTree() {
  const generation = ++destTreeGeneration;
  destTreeWorking.value = true;
  const root: DestNode = { name: "", path: "", children: null, expanded: true, loading: false };
  destTreeRoot.value = root;
  opDestSelected.value = path.value;
  treeNewFolderName.value = "";
  // Walk the ref's reactive proxy, not the object literal handed to it:
  // writes to the raw object reach the same data but skip the proxy, so the
  // fetched children never reached the template and the picker stayed stuck
  // on a lone root row.
  let node = destTreeRoot.value;
  // Every level down to the current directory is known before the first
  // request, so fetch the whole chain at once. Walking it a level at a time
  // cost one round trip per path segment before the folder the user is
  // standing in — the one they most likely want — showed up at all.
  const segs = path.value ? path.value.split("/") : [];
  const levels = ["", ...segs.map((_, i) => segs.slice(0, i + 1).join("/"))];
  node.loading = true;
  const listings = await Promise.all(levels.map(fetchDestDirs));
  if (generation !== destTreeGeneration) return;
  destTreeWorking.value = false;
  node.loading = false;
  if (listings.some((l) => l === null)) showToast(t("files.treeLoadFailed"), "error");
  for (let i = 0; i < levels.length; i++) {
    const children = listings[i];
    if (children === null) break;
    node.children = children;
    node.expanded = true;
    const nextPath = levels[i + 1];
    if (nextPath === undefined) break;
    const next = node.children.find((c) => c.path === nextPath);
    if (!next) break;
    node = next;
  }
  if (node.path === opDestSelected.value) await scrollToDestination();
}

async function scrollToDestination() {
  await nextTick();
  destTreeElement.value?.querySelector<HTMLElement>(".dest-tree-row.selected")?.scrollIntoView({ block: "nearest" });
}

async function selectDestPath(target: string) {
  if (destLocked.value || !destTreeRoot.value) return;
  const generation = destTreeGeneration;
  destTreeWorking.value = true;
  try {
    let node = destTreeRoot.value;
    for (const segment of target ? target.split("/") : []) {
      if (node.children === null && !await loadDestChildren(node)) return;
      if (generation !== destTreeGeneration) return;
      node.expanded = true;
      const child = node.children?.find((item) => item.name === segment);
      if (!child) { showToast(t("files.treeLoadFailed"), "error"); return; }
      node = child;
    }
    if (generation !== destTreeGeneration) return;
    node.expanded = node.children !== null;
    opDestSelected.value = target;
    await scrollToDestination();
  } finally {
    if (generation === destTreeGeneration) destTreeWorking.value = false;
  }
}

const sameOpDestination = computed(() => !!opModal.value && opDestSelected.value === opModal.value.base);
const sameCrossDestination = computed(() => crossCopyDestSource.value === currentSource.value && routePath(crossCopyDestPath.value) === path.value);

const destTreeRows = computed(() => {
  const rows: Array<{ node: DestNode; depth: number }> = [];
  const walk = (node: DestNode, depth: number) => {
    rows.push({ node, depth });
    if (node.expanded && node.children) for (const child of node.children) walk(child, depth + 1);
  };
  if (destTreeRoot.value) walk(destTreeRoot.value, 0);
  return rows;
});

function findDestNode(node: DestNode | null, p: string): DestNode | null {
  if (!node) return null;
  if (node.path === p) return node;
  for (const child of node.children || []) {
    if (p === child.path || p.startsWith(`${child.path}/`)) return findDestNode(child, p);
  }
  return null;
}

async function createFolderInTree() {
  const name = treeNewFolderName.value.trim();
  if (!name || /[\\/]/.test(name)) { showToast(t("files.folderNameInvalid"), "error"); return; }
  treeNewFolderBusy.value = true;
  try {
    const parentPath = opDestSelected.value;
    const res = await storagePost("files/mkdir", { source: currentSource.value, path: joinPath(parentPath, name) });
    if (!JSON.parse(res).ok) throw new Error();
    treeNewFolderName.value = "";
    const parent = findDestNode(destTreeRoot.value, parentPath);
    if (parent) {
      await loadDestChildren(parent);
      parent.expanded = true;
    }
    opDestSelected.value = joinPath(parentPath, name);
  } catch {
    showToast(t("files.folderCreateFailed"), "error");
  } finally {
    treeNewFolderBusy.value = false;
  }
}

const destInsideSelectedDir = computed(() => {
  if (!opModal.value) return false;
  const { dirs: dirNames, base } = opModal.value;
  const dest = opDestSelected.value;
  return dirNames.some((name) => {
    const src = joinPath(base, name);
    return dest === src || dest.startsWith(`${src}/`);
  });
});

const opTargetCount = computed(() => (opModal.value ? opModal.value.files.length + opModal.value.dirs.length : 0));
const opTitleName = computed(() => {
  if (!opModal.value || opTargetCount.value !== 1) return "";
  return opModal.value.dirs[0] ?? opModal.value.files[0]?.name ?? "";
});

async function confirmOp() {
  if (!opModal.value || destLocked.value || destInsideSelectedDir.value || sameOpDestination.value) return;
  const { files: fileTargets, dirs: dirTargets, mode, base } = opModal.value;
  const destDir = opDestSelected.value.replace(/\/$/, "");
  opBusy.value = true;
  opQueue.value = [
    ...dirTargets.map((name) => ({ kind: "dir" as const, name, key: joinPath(base, name), status: "pending" as const })),
    ...fileTargets.map((file) => ({ kind: "file" as const, name: file.name, key: r2Key(file), status: "pending" as const })),
  ];
  try {
    const endpoint = mode === "move" ? "files/move" : "files/copy";
    await mapConcurrent(opQueue.value, OP_CONCURRENCY, async (item) => {
      item.status = "running";
      try {
        const dest = joinPath(destDir, item.name);
        // Folders only ever reach here in move mode (no batch copy UI).
        const res = item.kind === "dir"
          ? await storagePost("files/moveFolder", { path: item.key, dest })
          : await storagePost(endpoint, { key: item.key, dest });
        if (!JSON.parse(res).ok) throw new Error();
        item.status = "done";
      } catch (e) {
        item.status = "failed";
        item.error = e instanceof Error ? e.message : String(e);
      }
    });
    const failed = opQueue.value.filter((i) => i.status === "failed").length;
    const total = opQueue.value.length;
    const verb = mode === "move" ? t("files.moved") : t("files.copied");
    if (failed === 0) {
      showToast(total > 1 ? t("files.batchOpDone", { n: total, verb }) : verb);
      clearSelection();
      resetOpModal();
    } else {
      showToast(t("files.batchOpPartialFail", { done: total - failed, failed }), "error");
    }
    loadDir();
  } finally {
    opBusy.value = false;
  }
}

function openDeleteConfirm(f: FileEntry) {
  deleteConfirmModal.value = { files: [f], dirs: [], base: path.value };
}
function openDirDeleteConfirm(d: DirEntry) {
  deleteConfirmModal.value = { files: [], dirs: [d.name], base: path.value };
}
function openBatchDeleteConfirm() {
  const fileTargets = selectedFileEntries.value;
  const dirTargets = selectedDirEntries.value.map((d) => d.name);
  if (!fileTargets.length && !dirTargets.length) return;
  deleteConfirmModal.value = { files: fileTargets, dirs: dirTargets, base: path.value };
}
function cancelDeleteConfirm() {
  if (opBusy.value) return;
  deleteConfirmModal.value = null;
}

const deleteConfirmText = computed(() => {
  if (!deleteConfirmModal.value) return "";
  const { files: f, dirs: d } = deleteConfirmModal.value;
  if (!d.length) {
    return f.length === 1
      ? t("files.deleteConfirm", { name: f[0].name })
      : t("files.deleteConfirmBatch", { n: f.length });
  }
  if (!f.length && d.length === 1) return t("files.deleteConfirmFolder", { name: d[0] });
  return t("files.deleteConfirmMixed", { files: f.length, dirs: d.length });
});

async function confirmDelete() {
  if (!deleteConfirmModal.value) return;
  const { files: fileTargets, dirs: dirTargets, base } = deleteConfirmModal.value;
  deleteConfirmModal.value = null;
  opBusy.value = true;
  const queue = [
    ...dirTargets.map((name) => ({ kind: "dir" as const, key: joinPath(base, name), error: undefined as string | undefined })),
    ...fileTargets.map((file) => ({ kind: "file" as const, key: r2Key(file), path: joinPath(base, file.name), error: undefined as string | undefined })),
  ];
  try {
    await mapConcurrent(queue, OP_CONCURRENCY, async (item) => {
      try {
        // Folder deletes are recursive server-side (files/deleteFolder).
        const res = item.kind === "dir"
          ? await storagePost("files/deleteFolder", { path: item.key })
          : await storagePost("files/delete", { key: item.key, path: item.path });
        if (!JSON.parse(res).ok) throw new Error();
      } catch (e) {
        item.error = e instanceof Error ? e.message : String(e);
      }
    });
    const failed = queue.filter((i) => i.error).length;
    if (failed === 0) {
      showToast(queue.length > 1 ? t("files.batchOpDone", { n: queue.length, verb: t("files.deleted") }) : t("files.deleted"));
      clearSelection();
    } else {
      showToast(t("files.batchOpPartialFail", { done: queue.length - failed, failed }), "error");
    }
    loadDir();
  } finally {
    opBusy.value = false;
  }
}

function openNewFolderModal() {
  newFolderName.value = "";
  newFolderModal.value = true;
  // Same reason as the rename input: the autofocus attribute is only honoured
  // on the initial parse, never on a node Vue inserts later.
  nextTick(() => document.querySelector<HTMLInputElement>(".new-folder-input")?.focus());
}

function resetNewFolderModal() {
  newFolderModal.value = false;
  newFolderName.value = "";
}
// Backdrop / Escape / Cancel only — see resetCrossModal above.
function closeNewFolderModal() {
  if (newFolderBusy.value) return;
  resetNewFolderModal();
}

async function confirmNewFolder() {
  const name = newFolderName.value.trim();
  if (!name || /[\\/]/.test(name)) { showToast(t("files.folderNameInvalid"), "error"); return; }
  newFolderBusy.value = true;
  try {
    const res = await storagePost("files/mkdir", { source: currentSource.value, path: joinPath(path.value, name) });
    if (!JSON.parse(res).ok) throw new Error();
    showToast(t("files.folderCreated"));
    resetNewFolderModal();
    loadDir();
  } catch { showToast(t("files.folderCreateFailed"), "error"); }
  finally { newFolderBusy.value = false; }
}

const editorOpen = ref(false);
const editorMode = ref<"single" | "batch">("single");
const editTargetId = ref<string | null>(null); // single mode
const editTargetIds = ref<string[]>([]); // batch mode
const editInitial = ref<Record<string, string | number>>({});
const editCoverArt = ref<string>("");
const editBusy = ref(false);
const editMsg = ref("");
const editErr = ref(false);
const editExistingCoverUrl = computed(() => editCoverArt.value ? coverArtUrl(editCoverArt.value, 200) : undefined);

const canEditTags = computed(() => hasPerm("edit_tags"));
const isAudio = (name: string) => /\.(mp3|flac|wav|ogg|opus|m4a|aac|mp4|m4b|aiff|aif|wma|alac|webm)$/i.test(name);
const isPlayableAudio = (file: FileEntry) => isAudio(file.name) || file.contentType?.startsWith("audio/") === true;
const shareableFiles = computed(() => files.value.filter((file) => isPlayableAudio(file)));

function toTrack(song: Record<string, string>): Track {
  return {
    id: song.id || "",
    title: song.title || "",
    artist: song.artist || "",
    album: song.album || "",
    coverArt: song.coverArt || undefined,
    duration: parseInt(song.duration || "0", 10),
    starred: !!song.starred,
    starredAt: song.starred || undefined,
    createdAt: song.created || undefined,
    artistId: song.artistId || undefined,
    albumId: song.albumId || undefined,
  };
}

function toFileTrack(f: FileEntry): Track {
  const title = f.name.replace(/\.[^.]+$/, "");
  const fileLocation = { source: currentSource.value, path: joinPath(path.value, f.name), name: f.name };
  return {
    id: `file:${f.uri}`,
    title,
    artist: "",
    album: "",
    duration: 0,
    fileLocation,
    streamUrl: restUrl("streamFile", { source: fileLocation.source, path: fileLocation.path }),
  };
}

async function resolveFileTrack(f: FileEntry): Promise<Partial<Track> | null> {
  const text = await storageFetch("files/resolve", { uri: f.uri });
  const data = JSON.parse(text) as {
    ok?: boolean;
    song?: { id?: string; title?: string; artist?: string | null; album?: string | null; artistId?: string | null; albumId?: string | null; coverArt?: string | null; duration?: number | null };
  };
  if (!data.ok || !data.song?.id) return null;
  return {
    libraryId: data.song.id,
    title: data.song.title || f.name.replace(/\.[^.]+$/, ""),
    artist: data.song.artist || "",
    album: data.song.album || "",
    artistId: data.song.artistId || undefined,
    albumId: data.song.albumId || undefined,
    coverArt: data.song.coverArt || data.song.id,
    duration: data.song.duration || 0,
  };
}

const shareOpen = ref(false);
const shareSongIds = ref<string[]>([]);
const shareLabel = ref("");
const sharePreparing = ref(false);

async function openFileShare(targets: FileEntry[], label: string) {
  if (sharePreparing.value) return;
  const audioTargets = targets.filter((file) => isPlayableAudio(file));
  if (!audioTargets.length) {
    showToast(t("files.shareNoSongs"), "error");
    return;
  }
  sharePreparing.value = true;
  const ids: string[] = [];
  for (const file of audioTargets) {
    try {
      const details = await resolveFileTrack(file);
      if (details?.libraryId) ids.push(details.libraryId);
    } catch {
      // A file can remain playable before the metadata worker has indexed it.
    }
  }
  sharePreparing.value = false;
  const uniqueIds = Array.from(new Set(ids));
  if (!uniqueIds.length) {
    showToast(t("files.shareNoSongs"), "error");
    return;
  }
  if (uniqueIds.length < audioTargets.length) {
    showToast(t("files.sharePartial", { n: audioTargets.length - uniqueIds.length }), "info");
  }
  shareSongIds.value = uniqueIds;
  shareLabel.value = label;
  shareOpen.value = true;
}

function openFolderShare() {
  void openFileShare(shareableFiles.value, path.value || t("files.root"));
}

function openSelectedShare() {
  if (hasDirSelection.value) return;
  void openFileShare(selectedFileEntries.value, t("files.shareSelected"));
}

function closeShare() {
  shareOpen.value = false;
  shareSongIds.value = [];
  shareLabel.value = "";
}

async function revealRequestedFile() {
  if (!locateFileName.value) return;
  await nextTick();
  const row = Array.from(document.querySelectorAll<HTMLElement>(".file-row[data-file-name]"))
    .find((item) => item.dataset.fileName === locateFileName.value);
  if (!row) {
    locateFileName.value = "";
    showToast(t("files.fileNotFound"), "error");
    return;
  }
  row.scrollIntoView({ behavior: "instant", block: "center" });
  row.classList.add("file-row-located");
  if (deleteLocatedFile.value) {
    const target = files.value.find((item) => item.name === locateFileName.value);
    if (target && isR2.value && canDeleteFiles.value) openDeleteConfirm(target);
    deleteLocatedFile.value = false;
  }
  void router.replace({ query: { ...route.query, file: undefined, delete: undefined } });
  locateFileName.value = "";
  setTimeout(() => row.classList.remove("file-row-located"), 1800);
}

async function lookupSongByFile(f: FileEntry): Promise<Record<string, string> | null> {
  const details = await resolveFileTrack(f);
  if (!details?.libraryId) return null;
  const xml = await authFetch("getSong", { id: details.libraryId });
  return parseXmlAttrs(xml, "song")[0] || null;
}

async function playFile(f: FileEntry) {
  if (!isPlayableAudio(f)) return;
  const directTrack = toFileTrack(f);
  player.setQueue([directTrack], 0);
  try {
    const details = await resolveFileTrack(f);
    if (details) player.hydrateTrack(directTrack.id, details);
  } catch {
    // Playback stays available when a file has not been scanned into the library.
  }
}

async function openTagEditor(f: FileEntry) {
  try {
    const hit = await lookupSongByFile(f);
    if (!hit) {
      showToast(t("files.editLookupFailed"), "error");
      return;
    }
    editorMode.value = "single";
    editTargetId.value = hit.id || null;
    editInitial.value = {
      title: hit.title || "",
      artist: hit.artist || "",
      album: hit.album || "",
      albumArtist: hit.albumArtist || "",
      genre: hit.genre || "",
      year: hit.year || "",
      track: hit.track || "",
      disc: hit.discNumber || "",
    };
    editCoverArt.value = hit.coverArt || "";
    editMsg.value = ""; editErr.value = false;
    editorOpen.value = true;
  } catch {
    showToast(t("files.editLookupFailed"), "error");
  }
}

async function openBatchTagEditor() {
  if (hasDirSelection.value) return; // tag-edit is file-only — button is disabled too
  const targets = selectedFileEntries.value;
  const ids: string[] = [];
  for (const f of targets) {
    try {
      const hit = await lookupSongByFile(f);
      if (hit?.id) ids.push(hit.id);
    } catch {
      // skip — partial coverage is still useful
    }
  }
  if (!ids.length) {
    showToast(t("files.editLookupFailed"), "error");
    return;
  }
  if (ids.length < targets.length) {
    showToast(t("files.editBatchPartial", { n: targets.length - ids.length }), "success");
  }
  editorMode.value = "batch";
  editTargetIds.value = ids;
  editInitial.value = {};
  editMsg.value = ""; editErr.value = false;
  editorOpen.value = true;
}

function closeTagEditor() { editorOpen.value = false; }

function scrapeQueryFromForm(form: Record<string, string>): string {
  const t1 = (form.title || "").trim();
  const a1 = (form.artist || "").trim();
  if (t1 || a1) return [t1, a1].filter(Boolean).join(" ");
  const init = editInitial.value;
  return [init.title, init.artist].filter(Boolean).join(" ");
}

async function applyScrapeResult(
  form: Record<string, string>,
  applyFlags: Record<string, boolean>,
  r: ScrapeResult,
  applyCoverUrl: (url: string) => Promise<void>,
) {
  if (r.coverUrl) {
    try { await applyCoverUrl(r.coverUrl); } catch { /* TagEditor keeps coverError visible; continue with metadata. */ }
  }
  if (r.title) form.title = r.title;
  if (r.artist) form.artist = r.artist;
  if (r.albumArtist) form.albumArtist = r.albumArtist;
  if (r.album) form.album = r.album;
  if (r.year) form.year = String(r.year);
  if (r.lyrics) form.lyrics = r.lyrics;
  if (r.title) applyFlags.title = true;
  if (r.artist) applyFlags.artist = true;
  if (r.albumArtist) applyFlags.albumArtist = true;
  if (r.album) applyFlags.album = true;
  if (r.year) applyFlags.year = true;
  if (r.lyrics) applyFlags.lyrics = true;
}

const DEFAULT_TIDY_TEMPLATE = "{albumArtist}/{album}/{track:02d} - {title}";
const tidyOpen = ref(false);
const tidyTemplate = ref(DEFAULT_TIDY_TEMPLATE);
const tidyDryRun = ref(true);
const tidyBusy = ref(false);
const tidyMsg = ref("");
const tidyErr = ref(false);
const tidyPlanned = ref<Array<{ id: string; instanceId: string; from: string; to: string; skipped?: string }>>([]);
const tidyApplied = ref<Array<{ id: string; instanceId: string; ok: boolean; error?: string }>>([]);
const tidyTargetIds = ref<string[]>([]);

const canTidy = computed(() => hasPerm("manage_files"));

async function openTidyFolder() {
  // Resolve master_ids for every audio file in the current dir by exact
  // storage URI. Anything that doesn't resolve is silently dropped.
  const ids: string[] = [];
  for (const f of files.value) {
    if (!isAudio(f.name)) continue;
    try {
      const hit = await lookupSongByFile(f);
      if (hit?.id) ids.push(hit.id);
    } catch {
      // skip — partial coverage is still useful
    }
  }
  if (!ids.length) {
    showToast(t("files.tidyEmpty"), "error");
    return;
  }
  tidyTargetIds.value = ids;
  tidyTemplate.value = DEFAULT_TIDY_TEMPLATE;
  tidyDryRun.value = true;
  tidyPlanned.value = [];
  tidyApplied.value = [];
  tidyMsg.value = "";
  tidyErr.value = false;
  tidyOpen.value = true;
}

async function runTidyFolder() {
  if (!tidyTargetIds.value.length || !tidyTemplate.value.trim()) return;
  tidyBusy.value = true; tidyMsg.value = ""; tidyErr.value = false;
  try {
    const res = await tidyFolder(tidyTargetIds.value, tidyTemplate.value, {
      dryRun: tidyDryRun.value,
      source: currentSource.value === "r2" ? "r2" : undefined,
    });
    if (!res.ok) {
      tidyErr.value = true;
      tidyMsg.value = res.error || t("files.tidyFailed");
      return;
    }
    tidyPlanned.value = res.planned || [];
    tidyApplied.value = res.applied || [];
    if (!tidyDryRun.value) {
      const ok = (res.applied || []).filter((a) => a.ok).length;
      tidyMsg.value = t("files.tidyDone", { ok, failed: res.failed ?? 0 });
      loadDir();
    }
  } catch {
    tidyErr.value = true;
    tidyMsg.value = t("files.tidyFailed");
  } finally {
    tidyBusy.value = false;
  }
}

function closeTidyFolder() { tidyOpen.value = false; }

async function onTagEditorSubmit(patch: Record<string, string | number>, cover?: { data: string; mime: string }) {
  if (!Object.keys(patch).length && !cover) return;
  editBusy.value = true; editMsg.value = ""; editErr.value = false;
  try {
    if (editorMode.value === "batch") {
      if (!editTargetIds.value.length) return;
      const res = await batchWriteTags(editTargetIds.value, patch, cover);
      if (!res.ok) {
        editErr.value = true;
        editMsg.value = res.error || t("tagEditor.batchFailed");
      } else {
        const fileFailures = (res.results || []).flatMap((r) => (r.files || []).filter((f) => !f.written).map((f) => f.reason || "write skipped"));
        const totalFailures = (res.failed ?? 0) + fileFailures.length;
        editErr.value = totalFailures > 0;
        editMsg.value = t("tagEditor.batchSaved", { succeeded: res.succeeded ?? 0, failed: res.failed ?? 0, fileFailures: fileFailures.length })
          + (fileFailures.length ? ` (${fileFailures.slice(0, 3).join("; ")})` : "");
        if (!totalFailures) {
          clearSelection();
          setTimeout(() => { editorOpen.value = false; }, 1500);
        }
      }
    } else {
      if (!editTargetId.value) return;
      const res = await writeTags(editTargetId.value, patch, cover);
      if (!res.ok) {
        editErr.value = true;
        editMsg.value = res.error || t("library.editFailed");
      } else {
        const written = (res.files || []).filter((x) => x.written).length;
        const failures = (res.files || []).filter((x) => !x.written);
        editErr.value = failures.length > 0;
        editMsg.value = t("library.editSaved", { written, total: (res.files || []).length })
          + (failures.length ? ` (${failures.map((x) => x.reason || "write skipped").slice(0, 3).join("; ")})` : "");
        // Keep the editor open when any source could not be written so the
        // user can inspect the reason and retry; successful edits close.
        if (!failures.length) setTimeout(() => { editorOpen.value = false; }, 1200);
      }
    }
  } catch {
    editErr.value = true;
    editMsg.value = editorMode.value === "batch" ? t("tagEditor.batchFailed") : t("library.editFailed");
  } finally {
    // finally (not just after try/catch) so the early `return` above for an
    // empty batch target list still cleans these up.
    editBusy.value = false;
  }
}

// ——— Context menu ———
// Right-click on desktop, long-press on touch. The inline .op-btn strip stays
// the primary affordance for files; the menu is the only home for the
// folder-level operations (rename / move / delete).
type CtxTarget =
  | { kind: "file"; file: FileEntry }
  | { kind: "dir"; dir: DirEntry }
  | { kind: "blank" };

const ctxMenu = ref<{ x: number; y: number; maxHeight: number; target: CtxTarget } | null>(null);
const ctxMenuEl = ref<HTMLElement | null>(null);
// Kept hidden until the post-render clamp has run so a menu opened near a
// viewport edge doesn't visibly jump from the click point to its final spot.
const ctxPlaced = ref(false);

const ctxFile = computed(() => (ctxMenu.value?.target.kind === "file" ? ctxMenu.value.target.file : null));
const ctxDir = computed(() => (ctxMenu.value?.target.kind === "dir" ? ctxMenu.value.target.dir : null));

// A right-click inside a multi-selection acts on the whole selection; on a row
// outside it the menu targets that row alone and leaves the checkboxes alone.
const ctxOnSelection = computed(() => {
  const target = ctxMenu.value?.target;
  if (!target || selectedTotal.value < 2) return false;
  if (target.kind === "file") return selectedFiles.value.has(target.file.uri);
  if (target.kind === "dir") return selectedDirs.value.has(target.dir.name);
  return false;
});

const ctxStyle = computed<CSSProperties>(() => ({
  left: `${ctxMenu.value?.x ?? 0}px`,
  top: `${ctxMenu.value?.y ?? 0}px`,
  maxHeight: `${ctxMenu.value?.maxHeight ?? 0}px`,
  visibility: ctxPlaced.value ? "visible" : "hidden",
}));

async function openContextMenu(x: number, y: number, target: CtxTarget) {
  ctxPlaced.value = false;
  ctxMenu.value = { x, y, maxHeight: window.innerHeight, target };
  // Re-adding an identical listener is a no-op, so reopening while a menu is
  // already up doesn't stack these.
  document.addEventListener("click", onDocumentClick);
  document.addEventListener("contextmenu", onDocumentContextMenu);
  document.addEventListener("keydown", onCtxKeydown);
  window.addEventListener("resize", closeContextMenu);
  window.addEventListener("scroll", closeContextMenu, true);
  await nextTick();
  const el = ctxMenuEl.value;
  const menu = ctxMenu.value;
  if (el && menu) {
    const placement = placeFloatingPoint(x, y, el.getBoundingClientRect(), { margin: 8, minHeight: 120 });
    menu.x = placement.left;
    menu.y = placement.top;
    menu.maxHeight = placement.maxHeight;
  }
  ctxPlaced.value = true;
  el?.querySelector<HTMLButtonElement>(".ctx-item")?.focus({ preventScroll: true });
}

function closeContextMenu(event?: Event) {
  if (event && isScrollInsideElement(event, ctxMenuEl.value)) return;
  ctxMenu.value = null;
  ctxPlaced.value = false;
  document.removeEventListener("click", onDocumentClick);
  document.removeEventListener("contextmenu", onDocumentContextMenu);
  document.removeEventListener("keydown", onCtxKeydown);
  window.removeEventListener("resize", closeContextMenu);
  window.removeEventListener("scroll", closeContextMenu, true);
}

// Entry rows stop their own contextmenu event, so anything reaching the
// document is a right-click somewhere else on the page: let the browser show
// its native menu there and drop ours.
function onDocumentContextMenu(e: MouseEvent) {
  if (!(e.target as HTMLElement).closest(".ctx-menu")) closeContextMenu();
}

function onDocumentClick(e: MouseEvent) {
  // Touch browsers fire a synthetic click after a long press; without this
  // window it would close the menu the same moment the press opened it.
  if (Date.now() - longPressAt < CLICK_AFTER_PRESS_MS) return;
  if (!(e.target as HTMLElement).closest(".ctx-menu")) closeContextMenu();
}

function onCtxKeydown(e: KeyboardEvent) {
  if (e.key === "Escape") { closeContextMenu(); return; }
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const items = Array.from(ctxMenuEl.value?.querySelectorAll<HTMLButtonElement>(".ctx-item:not([disabled])") ?? []);
  if (!items.length) return;
  e.preventDefault();
  const at = items.indexOf(document.activeElement as HTMLButtonElement);
  const next = e.key === "ArrowDown"
    ? (at + 1) % items.length
    : (at <= 0 ? items.length - 1 : at - 1);
  items[next]?.focus({ preventScroll: true });
}

function onRowContextMenu(e: MouseEvent, target: CtxTarget) {
  e.preventDefault();
  e.stopPropagation();
  openContextMenu(e.clientX, e.clientY, target);
}

function ctxTargetKey(target: CtxTarget): string {
  if (target.kind === "file") return `f:${target.file.uri}`;
  if (target.kind === "dir") return `d:${target.dir.name}`;
  return "blank";
}

// The row's ⋯ button, which replaced the strip of per-action buttons. Opens
// the same menu anchored under the trigger; the viewport clamp pulls it back
// in from the right edge. .stop keeps this click away from the
// outside-click listener, so a second press toggles instead of reopening.
function openRowMenu(e: MouseEvent, target: CtxTarget) {
  e.stopPropagation();
  if (ctxMenu.value && ctxTargetKey(ctxMenu.value.target) === ctxTargetKey(target)) {
    closeContextMenu();
    return;
  }
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
  openContextMenu(rect.right, rect.bottom + 4, target);
}

// Menu items read ctxFile/ctxDir, and closing clears them — so the action has
// to run before the dismiss, not after.
function ctxRun(action: () => void) {
  try { action(); } finally { closeContextMenu(); }
}

// Touch long-press stands in for the right button, the same 500 ms / 10 px
// thresholds a desktop file manager uses.
const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE_PX = 10;
const CLICK_AFTER_PRESS_MS = 700;
let pressTimer: ReturnType<typeof setTimeout> | null = null;
let pressX = 0;
let pressY = 0;
let longPressAt = 0;

function cancelLongPress() {
  if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
}

function onRowTouchStart(e: TouchEvent, target: CtxTarget) {
  cancelLongPress();
  if (e.touches.length !== 1) return;
  pressX = e.touches[0].clientX;
  pressY = e.touches[0].clientY;
  pressTimer = setTimeout(() => {
    pressTimer = null;
    longPressAt = Date.now();
    openContextMenu(pressX, pressY, target);
  }, LONG_PRESS_MS);
}

function onRowTouchMove(e: TouchEvent) {
  const touch = e.touches[0];
  if (!touch) return;
  if (Math.abs(touch.clientX - pressX) > LONG_PRESS_MOVE_PX || Math.abs(touch.clientY - pressY) > LONG_PRESS_MOVE_PX) {
    cancelLongPress();
  }
}

function onDirRowClick(d: DirEntry) {
  if (renamingDir.value === d.name) return;
  if (Date.now() - longPressAt < CLICK_AFTER_PRESS_MS) return;
  enterDir(d.name);
}

onMounted(async () => {
  await loadSources();
  await loadDir();
  await loadPending();
});

watch(
  () => [route.query.source, route.query.path, route.query.file, route.query.delete] as const,
  async ([source, requestedPath, fileName, deleteFlag], previous) => {
    if (!previous || route.path !== "/files") return;
    if (previous[2] && !fileName && source === previous[0] && requestedPath === previous[1]) return;
    clearSelection();
    currentSource.value = typeof source === "string" && source ? source : "r2";
    path.value = routePath(requestedPath);
    locateFileName.value = typeof fileName === "string" ? fileName : "";
    deleteLocatedFile.value = deleteFlag === "true";
    await loadDir();
  },
);

onBeforeUnmount(() => {
  chooseUploadConflict("cancel");
  cancelLongPress();
  closeContextMenu();
});

</script>

<template>
  <div class="files-page" @dragenter="onDragOver" @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop">
    <div v-if="draggingFiles || dropReading" class="drop-overlay" role="status">{{ t(!canUpload ? "files.dropNoPermission" : uploadBusy ? "files.dropBusy" : dropReading ? "common.loading" : "files.dropHint") }}</div>
    <div class="page-header">
      <div>
        <div class="mono-label">{{ t("files.label") }}</div>
        <h1 class="page-title">{{ t("files.title") }}</h1>
      </div>
      <div class="page-actions">
        <span v-if="scanning" class="scan-progress">{{ t("files.scanProgress", { processed: scanProcessed, remaining: scanRemaining ?? "…" }) }}</span>
        <span v-if="pendingCount > 0" class="pending-badge" :title="t('files.pendingBadgeTitle')">
          {{ t("files.pendingBadge", { n: pendingCount }) }}
        </span>
        <button v-if="canShare" class="btn-secondary" :disabled="sharePreparing || !shareableFiles.length" @click="openFolderShare">
          <Icon name="up" /> {{ t("files.share") }}
        </button>
        <button v-if="canScan" class="btn-secondary" :disabled="scanning" @click="runTagScan">{{ t("files.scanTags") }}</button>
        <button v-if="canTidy" class="btn-secondary" :disabled="scanning || tidyBusy" @click="openTidyFolder">{{ t("files.tidy") }}</button>
        <button v-if="canUpload" class="btn-primary" @click="showUpload = !showUpload">{{ t("files.upload") }}</button>
      </div>
    </div>

    <!-- Work-queue HUD lived here until task moved entirely to Tools.vue's
         「WORKER 预解析」panel. The /files page no longer manages or surfaces
         work_queue state, only the existing 「待解析」badge above (pendingCount)
         so the user still knows when files are awaiting parse. -->

    <div class="source-bar">
      <span class="source-bar-label">{{ t("files.source") }}</span>
      <button :class="['source-tab', { active: currentSource === 'r2' }]" @click="selectSource('r2')">R2</button>
      <button
        v-for="s in sources" :key="s.id"
        :class="['source-tab', { active: currentSource === s.id }]"
        @click="selectSource(s.id)"
      >{{ s.name || `${s.type.toUpperCase()} · ${shortUrl(s.baseUrl)}` }}</button>
    </div>

    <div v-if="showUpload && canUpload" ref="uploadPanel" class="card upload-panel">
      <div class="card-header"><span class="card-title">{{ t("files.uploadFile") }}</span></div>
      <div class="form-row">
        <div class="form-group" style="flex:1">
          <label class="form-label">{{ t("files.target") }}</label>
          <div class="upload-dest">{{ sourceLabel(currentSource) }} : /{{ path }}</div>
        </div>
        <div class="form-group" style="flex:2">
          <label class="form-label">{{ t("files.file") }}</label>
          <div class="upload-file-row">
            <input ref="uploadInput" type="file" multiple :accept="uploadAccept" class="form-input" :disabled="uploadBusy || dropReading" @change="onUploadFile" />
            <FluentSelect v-if="canSelectAllFiles" :model-value="uploadAcceptMode" class="form-input upload-type-select" :aria-label="t('files.fileTypeFilter')" :options="[{ value: 'music', label: t('files.fileTypeMusic') }, { value: 'all', label: t('files.fileTypeAll') }]" @update:model-value="uploadAcceptMode = $event as 'music' | 'all'" />
          </div>
        </div>
        <button class="btn-primary" :disabled="(!activeUploadItems.length && !uploadQueue.some(isEncryptedUploadIncluded)) || uploadBusy || dropReading" @click="doUpload">
          {{ conversionBusy ? t("files.localConvert.converting") : uploadBusy ? t("files.uploading") : t("files.uploadBtn") }}
        </button>
      </div>
      <div class="sync-upload-row">
        <input ref="syncUploadInput" type="file" multiple webkitdirectory :accept="uploadAccept" class="sync-upload-input" @change="onUploadFile" />
        <button type="button" class="btn-secondary" :disabled="uploadBusy || dropReading" @click="syncUploadInput?.click()">{{ t("files.syncUpload") }}</button>
        <span class="upload-options-hint">{{ t("files.syncUploadHint") }}</span>
      </div>
      <div class="upload-options-row">
        <span class="upload-options-label">{{ t("files.parseMetadata") }}</span>
        <span class="upload-options-hint">{{ t("files.parseMetadataHint") }}</span>
      </div>
      <div class="pre-transcode-block">
        <button type="button" class="pre-transcode-toggle" :aria-expanded="showPreTranscode" @click="showPreTranscode = !showPreTranscode">
          <span>{{ t("files.preTranscode.title") }}</span>
          <span class="pre-transcode-caret">{{ showPreTranscode ? '−' : '+' }}</span>
        </button>
        <div v-show="showPreTranscode" class="pre-transcode-body">
          <p class="upload-options-hint">{{ t("files.preTranscode.hint") }}</p>
          <div class="pre-transcode-profiles">
            <label v-for="p in PRE_TRANSCODE_PROFILES" :key="p.id" class="pre-transcode-pill">
              <input type="checkbox" :value="p.id" v-model="preTranscodeProfiles" />
              <span>{{ p.label }}</span>
            </label>
          </div>
        </div>
      </div>
      <div class="sync-options-row">
        <FluentSwitch :aria-label="t('files.includeLyrics')" v-model="includeLyrics" />
        <span class="upload-options-label">{{ t("files.includeLyrics") }}</span>
        <FluentSwitch :aria-label="t('files.includeVariants')" v-model="includeVariants" />
        <span class="upload-options-label">{{ t("files.includeVariants") }}</span>
      </div>
      <div class="local-convert-guide">
        <div><strong>{{ t("files.localConvert.title") }}</strong> {{ t("files.localConvert.hint") }}</div>
        <span class="local-convert-formats">{{ t("files.localConvert.formats") }}</span>
      </div>
      <!-- Upload queue list with per-file progress bars -->
      <div v-if="uploadQueue.length || uploadBusy" class="upload-queue">
        <div class="mono-label upload-queue-header">{{ t("files.uploadQueue") }}</div>
        <div v-for="(item, i) in uploadQueue" :key="i" class="upload-queue-item" :class="{ excluded: !activeUploadSet.has(item) && !isEncryptedUploadIncluded(item) }">
          <input v-model="item.selected" type="checkbox" class="upload-item-select" :disabled="item.kind === 'encrypted' || !!item.pairedDestination || uploadBusy || conversionBusy" :aria-label="t('files.uploadItemSelect', { name: item.file.name })" />
          <span class="upload-queue-file">
            <span class="upload-queue-name">
              <template v-if="item.pairedDestination && item.pairedDestination.name !== item.file.name">{{ item.file.name }} → {{ item.pairedDestination.name }}</template>
              <template v-else-if="item.conversion?.outputName">{{ item.conversion.sourceName }} → {{ item.conversion.outputName }}</template>
              <template v-else-if="item.uploadName">{{ item.file.name }} → {{ item.uploadName }}</template>
              <template v-else>{{ item.file.name }}</template>
            </span>
            <span v-if="item.conversion?.status === 'failed'" class="upload-conversion-error">{{ item.conversion.error }}</span>
          </span>
          <span class="upload-kind">{{ uploadKindLabel(item.kind) }}</span>
          <span v-if="item.kind === 'variant'" class="upload-pair">{{ item.stem }}</span>
          <div class="upload-queue-bar">
            <div
              class="upload-queue-fill"
              :class="{ 'fill-error': uploadProgressList[i] === -1 || item.conversion?.status === 'failed' }"
              :style="{ width: Math.max(0, item.conversion?.status === 'converting' ? item.conversion.progress : uploadProgressList[i] ?? 0) + '%' }"
            ></div>
          </div>
          <span class="upload-queue-pct" :title="item.conversion?.error">
            <template v-if="item.conversion?.status === 'pending' || item.conversion?.status === 'converting'">{{ t("files.localConvert.convertingItem", { percent: item.conversion.progress }) }}</template>
            <template v-else-if="item.conversion?.status === 'failed'">{{ t("files.localConvert.failed") }}</template>
            <template v-else-if="item.conversion?.status === 'skipped'">{{ t("files.uploadConflict.skipped") }}</template>
            <template v-else-if="item.conversion?.status === 'uploading'">{{ t("files.localConvert.uploading") }}</template>
            <template v-else-if="item.conversion?.status === 'uploaded'">{{ t("files.localConvert.uploaded") }}</template>
            <template v-else-if="uploadProgressList[i] === -1"><Icon name="cross" /></template>
            <template v-else-if="uploadProgressList[i] === -2">{{ t("files.uploadConflict.skipped") }}</template>
            <template v-else>{{ (uploadProgressList[i] ?? 0) + '%' }}</template>
          </span>
        </div>
        <div v-if="uploadBusy || conversionBusy" class="upload-queue-overall">{{ uploadMsg }}</div>
      </div>
      <p v-if="uploadMsg && !uploadBusy" :class="['upload-msg', { error: uploadErr }]">{{ uploadMsg }}</p>
      <div class="corner corner-tl"></div>
      <div class="corner corner-br"></div>
    </div>

    <div v-if="uploadConflictModal" class="modal-backdrop" @click.self="chooseUploadConflict('cancel')">
      <div class="modal upload-conflict-modal" role="dialog" aria-modal="true" :aria-label="t('files.uploadConflict.title')" @keydown.escape="chooseUploadConflict('cancel')">
        <div class="modal-title">{{ t("files.uploadConflict.title") }}</div>
        <p class="modal-confirm-text">{{ t("files.uploadConflict.message", { n: uploadConflictModal.files.length }) }}</p>
        <ul class="upload-conflict-list">
          <li v-for="file in uploadConflictModal.files" :key="file.key" :title="file.key">{{ file.key }}</li>
        </ul>
        <p class="upload-conflict-hint">{{ t("files.uploadConflict.hint") }}</p>
        <div class="modal-actions upload-conflict-actions">
          <button class="btn-secondary" @click="chooseUploadConflict('cancel')">{{ t("common.cancel") }}</button>
          <button class="btn-secondary" @click="chooseUploadConflict('skip')">{{ t("files.uploadConflict.skip") }}</button>
          <button class="btn-secondary" @click="chooseUploadConflict('overwrite')">{{ t("files.uploadConflict.overwrite") }}</button>
          <button class="btn-primary" @click="chooseUploadConflict('rename')">{{ t("files.uploadConflict.rename") }}</button>
        </div>
      </div>
    </div>

    <section class="file-browser">
      <div class="breadcrumb">
        <button class="crumb" :disabled="!path" @click="goCrumb(-1)">{{ t("files.root") }}</button>
        <template v-for="(seg, i) in crumbs" :key="i">
          <span class="crumb-sep">/</span>
          <button class="crumb" :disabled="i === crumbs.length - 1" @click="goCrumb(i)">{{ seg }}</button>
        </template>
        <span class="browser-stats">{{ t("files.stats", { dirs: dirs.length, files: files.length }) }}</span>
        <div class="file-sort-controls">
          <label>{{ t("files.sortBy") }}</label>
          <FluentSelect :model-value="fileSortKey" class="form-input" :aria-label="t('files.sortBy')" :options="[{ value: 'name', label: t('files.sortName') }, { value: 'size', label: t('files.sortSize') }, { value: 'type', label: t('files.sortType') }, { value: 'modified', label: t('files.sortModified') }]" @update:model-value="fileSortKey = $event as FileSortKey" />
          <button class="btn-secondary sort-direction" @click="fileSortDirection = fileSortDirection === 'asc' ? 'desc' : 'asc'">{{ fileSortDirection === "asc" ? t("files.sortAscending") : t("files.sortDescending") }}</button>
          <button class="btn-secondary sort-direction" @click="foldersFirst = !foldersFirst">{{ foldersFirst ? t("files.foldersFirst") : t("files.foldersLast") }}</button>
        </div>
        <button v-if="canUpload" class="btn-secondary btn-new-folder" @click="openNewFolderModal">
          {{ t("files.newFolder") }}
        </button>
      </div>

      <!-- Batch action bar for the checkbox selection. Move/Delete stay
           R2-only (mirrors the existing per-row move/copy/delete buttons,
           which only ever supported R2); tag-edit and cross-copy work across
           every source, matching their existing per-row buttons — but grey
           out while a folder is selected (they have no folder semantic).
           Move/Delete handle folders recursively via moveFolder/deleteFolder. -->
      <div v-if="(canUpload || canShare || canDeleteFiles) && selectedTotal > 0" class="batch-actions-bar">
        <span class="batch-actions-count">{{ t("files.selectedCount", { n: selectedTotal }) }}</span>
        <button
          v-if="canUpload"
          class="btn-secondary"
          :disabled="hasDirSelection"
          :title="hasDirSelection ? t('files.filesOnlyAction') : ''"
          @click="openBatchTagEditor"
        >{{ t("files.batchEditTags") }}</button>
        <button v-if="canUpload && isR2" class="btn-secondary" @click="openBatchMoveModal">{{ t("files.batchMove") }}</button>
        <button v-if="canDeleteFiles && isR2" class="btn-danger" @click="openBatchDeleteConfirm">{{ t("files.batchDelete") }}</button>
        <button
          v-if="canUpload"
          class="btn-secondary"
          :disabled="hasDirSelection"
          :title="hasDirSelection ? t('files.filesOnlyAction') : ''"
          @click="openCrossModalBatch"
        >{{ t("files.crossCopyBtn") }}</button>
        <button
          v-if="canShare"
          class="btn-secondary"
          :disabled="hasDirSelection || sharePreparing"
          :title="hasDirSelection ? t('files.filesOnlyAction') : ''"
          @click="openSelectedShare"
        >{{ t("files.shareSelected") }}</button>
        <button class="btn-secondary batch-actions-clear" @click="clearSelection()">{{ t("files.clearSelection") }}</button>
      </div>

      <div class="entry-list" :class="{ 'folders-last': !foldersFirst }" @contextmenu="onRowContextMenu($event, { kind: 'blank' })">
        <div v-if="loading" class="list-loading">{{ t("common.loading") }}</div>
        <template v-else>
          <!-- Select-all header: checked when every dir+file is selected,
               indeterminate while only some are. -->
          <label v-if="canManageFiles && dirs.length + files.length > 0" class="entry-row select-all-row">
            <input
              type="checkbox"
              class="cross-select-box"
              :checked="allSelected"
              :indeterminate="selectedTotal > 0 && !allSelected"
              @change="toggleSelectAll"
            />
            <span class="select-all-label">{{ t("files.selectAll") }}</span>
            <span v-if="selectedTotal > 0" class="select-all-count">{{ t("files.selectedCount", { n: selectedTotal }) }}</span>
          </label>
          <div
            v-for="d in dirs"
            :key="`d-${d.name}`"
            class="entry-row dir-row"
            :class="{ 'row-renaming': renamingDir === d.name }"
            @click="onDirRowClick(d)"
            @contextmenu="onRowContextMenu($event, { kind: 'dir', dir: d })"
            @touchstart.passive="onRowTouchStart($event, { kind: 'dir', dir: d })"
            @touchmove.passive="onRowTouchMove"
            @touchend="cancelLongPress"
            @touchcancel="cancelLongPress"
          >
            <input
              v-if="canManageFiles"
              type="checkbox"
              class="cross-select-box"
              :checked="selectedDirs.has(d.name)"
              @click.stop="toggleDirSelect(d)"
            />
            <span class="entry-icon"><Icon name="folder" /></span>
            <!-- Rename: inline input, same treatment as the file rows -->
            <template v-if="renamingDir === d.name">
              <input
                v-model="renameInput"
                class="rename-input"
                @click.stop
                @keydown.enter="confirmRenameDir(d)"
                @keydown.escape="cancelRename"
              />
              <button class="op-btn op-confirm" :disabled="opBusy" @click.stop="confirmRenameDir(d)"><Icon name="check" /></button>
              <button class="op-btn op-cancel" @click.stop="cancelRename"><Icon name="cross" /></button>
            </template>
            <template v-else>
              <span class="entry-name">{{ d.name }}</span>
              <!-- Folders had no visible entry point at all before; same
                   trigger as the file rows. -->
              <button
                class="op-btn op-menu"
                :title="t('files.moreActions')"
                @click.stop="openRowMenu($event, { kind: 'dir', dir: d })"
              ><Icon name="dots" /></button>
            </template>
          </div>
          <div
            v-for="f in files"
            :key="`f-${f.name}`"
            class="entry-row file-row"
            :class="{ 'row-renaming': renamingFile === f.name }"
            :data-file-name="f.name"
            @contextmenu="onRowContextMenu($event, { kind: 'file', file: f })"
            @touchstart.passive="onRowTouchStart($event, { kind: 'file', file: f })"
            @touchmove.passive="onRowTouchMove"
            @touchend="cancelLongPress"
            @touchcancel="cancelLongPress"
          >
            <input
              v-if="canManageFiles"
              type="checkbox"
              class="cross-select-box"
              :checked="selectedFiles.has(f.uri)"
              :title="t('files.crossCopySelectHint')"
              @click.stop="toggleCrossSelect(f)"
            />
            <span class="entry-icon file-icon"><Icon name="dot" /></span>
            <!-- Rename: inline input -->
            <template v-if="renamingFile === f.name">
              <input
                v-model="renameInput"
                class="rename-input"
                @keydown.enter="confirmRename(f)"
                @keydown.escape="cancelRename"
              />
              <button class="op-btn op-confirm" :disabled="opBusy" @click="confirmRename(f)"><Icon name="check" /></button>
              <button class="op-btn op-cancel" @click="cancelRename"><Icon name="cross" /></button>
            </template>
            <template v-else>
              <span class="entry-name">{{ f.name }}</span>
              <span class="entry-time">{{ formatModifiedTime(f.modifiedAt) }}</span>
              <span class="entry-size">{{ formatSize(f.size) }}</span>
              <button
                v-if="isPlayableAudio(f)"
                class="op-btn op-play"
                :title="t('files.play')"
                @click.stop="playFile(f)"
              ><Icon name="play" /></button>
              <!-- Every per-row action lives in the menu now; the row keeps
                   one trigger instead of a strip of icon buttons. -->
              <button
                class="op-btn op-menu"
                :title="t('files.moreActions')"
                @click="openRowMenu($event, { kind: 'file', file: f })"
              ><Icon name="dots" /></button>
            </template>
          </div>
          <div v-if="!dirs.length && !files.length" class="empty-state">{{ t("files.empty") }}</div>
        </template>
      </div>
    </section>

    <!-- Move / Copy modal — generalized to N files (batch move); the
         free-text destination input became a lazy-loaded folder tree: expand
         with the caret (children fetched from files/list on demand), click a
         name to pick it as the destination. -->
    <div v-if="opModal" class="modal-backdrop" @click.self="closeOpModal">
      <div class="modal">
        <div class="modal-title">
          {{ opModal.mode === "move" ? t("files.moveTo") : t("files.copyTo") }}:
          {{ opTargetCount === 1 ? opTitleName : t("files.nItems", { n: opTargetCount }) }}
        </div>
        <div class="form-group" style="margin-top:0.75rem">
          <div class="dest-heading">
            <label class="form-label">{{ t("files.destFolder") }}</label>
            <button type="button" class="btn-secondary" :disabled="destLocked" @click="selectDestPath(opModal.base)">{{ t("files.locateCurrent") }}</button>
          </div>
          <div ref="destTreeElement" class="dest-tree">
            <div v-if="!destTreeRows.length" class="dest-tree-loading">{{ t("common.loading") }}</div>
            <div
              v-for="row in destTreeRows"
              :key="row.node.path || '/'"
              :class="['dest-tree-row', { selected: opDestSelected === row.node.path, disabled: destLocked }]"
              :style="{ paddingLeft: (0.4 + row.depth * 1.1) + 'rem' }"
            >
              <button type="button" class="dest-tree-caret" :aria-label="row.node.name || t('files.root')" :aria-expanded="row.node.expanded" :disabled="destLocked || row.node.loading" @click.stop="toggleDestNode(row.node)">
                <Icon :name="row.node.loading ? 'refresh' : row.node.expanded ? 'down' : 'right'" />
              </button>
              <button type="button" class="dest-tree-name" :disabled="destLocked" :aria-pressed="opDestSelected === row.node.path" @click="opDestSelected = row.node.path">
                {{ row.node.path === "" ? t("files.root") : row.node.name }}
              </button>
            </div>
          </div>
          <DestinationPath :path="opDestSelected" :disabled="destLocked" @select="selectDestPath" />
          <p v-if="sameOpDestination" class="dest-warning">{{ t("files.destSameFolder") }}</p>
          <p v-if="destInsideSelectedDir" class="dest-warning">{{ t("files.destInsideSelf") }}</p>
          <div class="dest-newfolder">
            <input
              v-model="treeNewFolderName"
              class="form-input"
              :placeholder="t('files.folderNamePlaceholder')"
              :disabled="destLocked"
              @keydown.enter="createFolderInTree"
              @keydown.escape="closeOpModal"
            />
            <button
              class="btn-secondary"
              :disabled="destLocked || !treeNewFolderName.trim()"
              @click="createFolderInTree"
            >{{ t("files.newFolderHere") }}</button>
          </div>
        </div>
        <div v-if="opQueue.length > 1" class="cross-queue">
          <div class="cross-queue-bar">
            <div class="cross-queue-fill" :style="{ width: (opQueue.filter(i => i.status === 'done' || i.status === 'failed').length / opQueue.length * 100) + '%' }"></div>
          </div>
          <div class="cross-queue-list">
            <div v-for="item in opQueue" :key="item.key" class="cross-queue-item">
              <span class="cross-queue-status" :class="`status-${item.status}`">
                <Icon :name="item.status === 'done' ? 'check' : item.status === 'failed' ? 'cross' : item.status === 'running' ? 'dot' : 'dot'" />
              </span>
              <span class="cross-queue-name">{{ item.kind === "dir" ? `${item.name}` : item.name }}<Icon v-if="item.kind === 'dir'" name="folder" /></span>
              <span v-if="item.error" class="cross-queue-error">{{ item.error }}</span>
            </div>
          </div>
        </div>
        <div class="modal-actions">
          <button class="btn-secondary" :disabled="opBusy" @click="closeOpModal">{{ t("common.cancel") }}</button>
          <button class="btn-primary" :disabled="destLocked || destInsideSelectedDir || sameOpDestination" @click="confirmOp">{{ opModal.mode === "move" ? t("files.move") : t("files.copy") }}</button>
        </div>
        <div class="corner corner-tl"></div>
        <div class="corner corner-br"></div>
      </div>
    </div>

    <!-- New folder modal -->
    <div v-if="newFolderModal" class="modal-backdrop" @click.self="closeNewFolderModal">
      <div class="modal">
        <div class="modal-title">{{ t("files.newFolderTitle") }}: /{{ path }}</div>
        <div class="form-group" style="margin-top:0.75rem">
          <label class="form-label">{{ t("files.folderName") }}</label>
          <input
            v-model="newFolderName"
            class="form-input new-folder-input"
            :placeholder="t('files.folderNamePlaceholder')"
            @keydown.enter="confirmNewFolder"
            @keydown.escape="closeNewFolderModal"
          />
        </div>
        <div class="modal-actions">
          <button class="btn-secondary" :disabled="newFolderBusy" @click="closeNewFolderModal">{{ t("common.cancel") }}</button>
          <button class="btn-primary" :disabled="newFolderBusy || !newFolderName.trim()" @click="confirmNewFolder">
            {{ t("files.newFolderTitle") }}
          </button>
        </div>
        <div class="corner corner-tl"></div>
        <div class="corner corner-br"></div>
      </div>
    </div>

    <!-- Delete confirm modal (single + batch), replacing window.confirm().
         Same reasoning as Sources.vue's mirror-copy confirm: a native
         confirm() can't be styled and blocks the whole page's event loop
         until a human answers it. -->
    <div v-if="deleteConfirmModal" class="modal-backdrop" @click.self="cancelDeleteConfirm">
      <div class="modal">
        <div class="modal-title">{{ t("files.deleteConfirmTitle") }}</div>
        <p class="modal-confirm-text">{{ deleteConfirmText }}</p>
        <div class="modal-actions">
          <button class="btn-secondary" :disabled="opBusy" @click="cancelDeleteConfirm">{{ t("common.cancel") }}</button>
          <button class="btn-danger" :disabled="opBusy" @click="confirmDelete">{{ t("files.deleteFile") }}</button>
        </div>
        <div class="corner corner-tl"></div>
        <div class="corner corner-br"></div>
      </div>
    </div>

    <!-- Cross-source copy modal — batched + concurrent -->
    <div v-if="crossCopyModal" class="modal-backdrop" @click.self="closeCrossModal">
      <div class="modal">
        <div class="modal-title">
          {{ t("files.crossCopyTitle") }}:
          {{ crossCopyModal.files.length === 1 ? crossCopyModal.files[0].name : t("files.crossCopyNFiles", { n: crossCopyModal.files.length }) }}
        </div>
        <div class="form-group" style="margin-top:0.75rem">
          <label class="form-label">{{ t("files.source") }}</label>
          <FluentSelect v-model="crossCopyDestSource" class="form-input" :aria-label="t('files.source')" :disabled="crossCopyBusy" :options="[{ value: 'r2', label: t('files.localR2') }, ...sources.map(source => ({ value: source.id, label: source.name || source.id }))]" />
        </div>
        <div class="form-group" style="margin-top:0.75rem">
          <div class="dest-heading">
            <label class="form-label">{{ t("files.crossCopyDestDir") }}</label>
            <button type="button" class="btn-secondary" :disabled="crossCopyBusy" @click="crossCopyDestPath = path">{{ t("files.locateCurrent") }}</button>
          </div>
          <input
            v-model="crossCopyDestPath"
            class="form-input"
            :placeholder="path"
            :disabled="crossCopyBusy"
            @keydown.enter="confirmCrossOp"
            @keydown.escape="closeCrossModal"
          />
          <span class="field-hint">{{ t("files.crossCopyDestDirHint") }}</span>
          <DestinationPath :path="crossCopyDestPath" :disabled="crossCopyBusy" @select="crossCopyDestPath = $event" />
          <p v-if="sameCrossDestination" class="dest-warning">{{ t("files.destSameFolder") }}</p>
        </div>

        <!-- Per-file queue + overall progress bar — bytes are copied server-side
             (source adapter → dest adapter, never through this browser), so
             there's no per-file byte percentage to show; each item's real
             granularity is pending → copying → done/failed. -->
        <div v-if="crossCopyQueue.length" class="cross-queue">
          <div class="cross-queue-bar">
            <div class="cross-queue-fill" :style="{ width: (crossCopyQueue.filter(i => i.status === 'done' || i.status === 'failed').length / crossCopyQueue.length * 100) + '%' }"></div>
          </div>
          <div class="cross-queue-overall">
            {{ t("files.crossCopyProgress", {
              done: crossCopyQueue.filter(i => i.status === 'done').length,
              failed: crossCopyQueue.filter(i => i.status === 'failed').length,
              total: crossCopyQueue.length,
            }) }}
          </div>
          <div class="cross-queue-list">
            <div v-for="item in crossCopyQueue" :key="item.file.uri" class="cross-queue-item">
              <span class="cross-queue-status" :class="`status-${item.status}`">
                <Icon :name="item.status === 'done' ? 'check' : item.status === 'failed' ? 'cross' : item.status === 'copying' ? 'dot' : 'dot'" />
              </span>
              <span class="cross-queue-name">{{ item.file.name }}</span>
              <span v-if="item.error" class="cross-queue-error">{{ item.error }}</span>
            </div>
          </div>
        </div>

        <div class="modal-actions">
          <button class="btn-secondary" :disabled="crossCopyBusy" @click="closeCrossModal">{{ t("common.cancel") }}</button>
          <button class="btn-primary" :disabled="crossCopyBusy || sameCrossDestination" @click="confirmCrossOp">{{ t("files.crossCopyBtn") }}</button>
        </div>
        <div class="corner corner-tl"></div>
        <div class="corner corner-br"></div>
      </div>
    </div>

    <!-- Tag editor (single mode — batch lives in Library) -->
    <TagEditor
      :open="editorOpen"
      :mode="editorMode"
      :song-ids="editorMode === 'single' ? (editTargetId ? [editTargetId] : []) : editTargetIds"
      :initial-tags="editInitial"
      :existing-cover-url="editExistingCoverUrl"
      :busy="editBusy"
      :message="editMsg"
      :error="editErr"
      @submit="onTagEditorSubmit"
      @close="closeTagEditor"
    >
     <!-- Scrape button — single mode only, batch has no one obvious
          "which song" query to scrape against (same reasoning as Library.vue) -->
      <template v-if="editorMode === 'single'" #extras="{ form, apply, applyCoverUrl }">
        <ScrapeButton
          :initial-query="scrapeQueryFromForm(form)"
          :song-master-id="editTargetId || ''"
          :current-title="form.title"
          :current-artist="form.artist"
          :current-album="form.album"
          @apply="(r: ScrapeResult) => applyScrapeResult(form, apply, r, applyCoverUrl)"
        />
      </template>
    </TagEditor>

    <!-- Tidy folder modal -->
    <div v-if="tidyOpen" class="modal-backdrop" @click.self="closeTidyFolder">
      <div class="modal tidy-modal">
        <div class="modal-title">{{ t("files.tidyTitle", { n: tidyTargetIds.length }) }}</div>

        <div class="form-group" style="margin-top:0.75rem">
          <label class="form-label">{{ t("files.tidyTemplate") }}</label>
          <input v-model="tidyTemplate" class="form-input" :placeholder="DEFAULT_TIDY_TEMPLATE" />
          <span class="field-hint">{{ t("files.tidyTemplateHint", { ph: "{albumArtist} {album} {artist} {title} {year} {track} {track:02d}", ex: DEFAULT_TIDY_TEMPLATE }) }}</span>
        </div>

        <div class="dry-run-row">
          <FluentSwitch :aria-label="t('files.tidyDryRun')" v-model="tidyDryRun" />
          <span>{{ t("files.tidyDryRun") }}</span>
        </div>

        <div v-if="tidyPlanned.length" class="tidy-plan">
          <div class="tidy-plan-title mono-label">
            {{ tidyDryRun ? t("files.tidyPlanned") : t("files.tidyApplied") }} ({{ tidyPlanned.length }})
          </div>
          <div class="tidy-plan-list">
            <div v-for="(p, i) in tidyPlanned" :key="p.instanceId + i" class="tidy-row">
              <div class="tidy-from mono-label">{{ p.from }}</div>
              <div class="tidy-arrow"><Icon name="right" /></div>
              <div class="tidy-to mono-label">
                <template v-if="p.skipped">{{ t("files.tidySkipped", { reason: p.skipped }) }}</template>
                <template v-else>{{ p.to }}</template>
              </div>
            </div>
          </div>
        </div>

        <p v-if="tidyMsg" :class="['te-msg', { error: tidyErr }]">{{ tidyMsg }}</p>

        <div class="modal-actions">
          <button class="btn-secondary" @click="closeTidyFolder">{{ t("common.cancel") }}</button>
          <button class="btn-primary" :disabled="tidyBusy || !tidyTemplate.trim()" @click="runTidyFolder">
            {{ tidyBusy ? t("common.loading") : t("files.tidyRun") }}
          </button>
        </div>
        <div class="corner corner-tl"></div>
        <div class="corner corner-br"></div>
      </div>
    </div>

    <!-- Context menu — right-click in the entry list, long-press on touch.
         Teleported so no ancestor's overflow or stacking context can clip it. -->
    <Teleport to="body">
      <div
        v-if="ctxMenu"
        ref="ctxMenuEl"
        class="ctx-menu"
        :style="ctxStyle"
        @click.stop
        @contextmenu.prevent.stop
      >
        <!-- Opened on a row that belongs to a multi-selection: the menu drives
             the whole selection, mirroring the batch action bar. -->
        <template v-if="ctxOnSelection">
          <div class="ctx-header">{{ t("files.selectedCount", { n: selectedTotal }) }}</div>
          <button
            v-if="canUpload"
            class="ctx-item"
            :disabled="hasDirSelection"
            :title="hasDirSelection ? t('files.filesOnlyAction') : ''"
            @click="ctxRun(openBatchTagEditor)"
          ><Icon name="note" /> {{ t("files.batchEditTags") }}</button>
          <button v-if="canUpload && isR2" class="ctx-item" @click="ctxRun(openBatchMoveModal)"><Icon name="right" /> {{ t("files.batchMove") }}</button>
          <button
            v-if="canUpload"
            class="ctx-item"
            :disabled="hasDirSelection"
            :title="hasDirSelection ? t('files.filesOnlyAction') : ''"
            @click="ctxRun(openCrossModalBatch)"
          ><Icon name="copy" /> {{ t("files.crossCopySelected", { n: selectedTotal }) }}</button>
          <button
            v-if="canShare"
            class="ctx-item"
            :disabled="hasDirSelection || sharePreparing"
            @click="ctxRun(openSelectedShare)"
          ><Icon name="up" /> {{ t("files.shareSelected") }}</button>
          <button v-if="canDeleteFiles && isR2" class="ctx-item ctx-danger" @click="ctxRun(openBatchDeleteConfirm)"><Icon name="cross" /> {{ t("files.batchDelete") }}</button>
          <div class="ctx-sep"></div>
          <button class="ctx-item" @click="ctxRun(clearSelection)"><Icon name="empty" /> {{ t("files.clearSelection") }}</button>
        </template>

        <template v-else-if="ctxFile">
          <div class="ctx-header">{{ ctxFile.name }}</div>
          <button v-if="isPlayableAudio(ctxFile)" class="ctx-item" @click="ctxRun(() => playFile(ctxFile!))"><Icon name="play" /> {{ t("files.play") }}</button>
          <button v-if="canShare && isPlayableAudio(ctxFile)" class="ctx-item" @click="ctxRun(() => openFileShare([ctxFile!], ctxFile!.name))"><Icon name="up" /> {{ t("library.share") }}</button>
          <button
            v-if="canEditTags && isAudio(ctxFile.name)"
            class="ctx-item"
            @click="ctxRun(() => openTagEditor(ctxFile!))"
          ><Icon name="note" /> {{ t("files.editTags") }}</button>
          <button v-if="canUpload" class="ctx-item" @click="ctxRun(() => openCrossModal(ctxFile!))"><Icon name="copy" /> {{ t("files.crossCopyTo") }}</button>
          <template v-if="isR2 && canUpload">
            <div class="ctx-sep"></div>
            <button class="ctx-item" @click="ctxRun(() => startRename(ctxFile!))"><Icon name="edit" /> {{ t("files.rename") }}</button>
            <button class="ctx-item" @click="ctxRun(() => openMoveModal(ctxFile!, 'move'))"><Icon name="right" /> {{ t("files.moveTo") }}</button>
            <button class="ctx-item" @click="ctxRun(() => openMoveModal(ctxFile!, 'copy'))"><Icon name="copy" /> {{ t("files.copyTo") }}</button>
          </template>
          <button v-if="isR2 && canDeleteFiles" class="ctx-item ctx-danger" :disabled="opBusy" @click="ctxRun(() => openDeleteConfirm(ctxFile!))"><Icon name="cross" /> {{ t("files.deleteFile") }}</button>
          <div class="ctx-sep"></div>
          <button v-if="canManageFiles" class="ctx-item" @click="ctxRun(() => toggleCrossSelect(ctxFile!))">
            <Icon name="check" /> {{ selectedFiles.has(ctxFile.uri) ? t("files.deselect") : t("files.select") }}
          </button>
          <button class="ctx-item" @click="ctxRun(loadDir)"><Icon name="refresh" /> {{ t("files.refresh") }}</button>
        </template>

        <template v-else-if="ctxDir">
          <div class="ctx-header">{{ ctxDir.name }}</div>
          <button class="ctx-item" @click="ctxRun(() => enterDir(ctxDir!.name))"><Icon name="folder" /> {{ t("files.open") }}</button>
          <!-- Folder move/delete/rename all go through the R2-only
               moveFolder/deleteFolder endpoints. -->
          <template v-if="isR2 && canUpload">
            <div class="ctx-sep"></div>
            <button class="ctx-item" @click="ctxRun(() => startRenameDir(ctxDir!))"><Icon name="edit" /> {{ t("files.renameFolder") }}</button>
            <button class="ctx-item" @click="ctxRun(() => openDirMoveModal(ctxDir!))"><Icon name="right" /> {{ t("files.moveFolderTo") }}</button>
          </template>
          <button v-if="isR2 && canDeleteFiles" class="ctx-item ctx-danger" :disabled="opBusy" @click="ctxRun(() => openDirDeleteConfirm(ctxDir!))"><Icon name="cross" /> {{ t("files.deleteFolder") }}</button>
          <div class="ctx-sep"></div>
          <button v-if="canManageFiles" class="ctx-item" @click="ctxRun(() => toggleDirSelect(ctxDir!))">
            <Icon name="check" /> {{ selectedDirs.has(ctxDir.name) ? t("files.deselect") : t("files.select") }}
          </button>
          <button class="ctx-item" @click="ctxRun(loadDir)"><Icon name="refresh" /> {{ t("files.refresh") }}</button>
        </template>

        <template v-else>
          <button v-if="canUpload" class="ctx-item" @click="ctxRun(openNewFolderModal)"><Icon name="folder" /> {{ t("files.newFolderTitle") }}</button>
          <button
            v-if="canUpload && !allSelected && dirs.length + files.length > 0"
            class="ctx-item"
            @click="ctxRun(toggleSelectAll)"
          ><Icon name="check" /> {{ t("files.selectAll") }}</button>
          <button v-if="selectedTotal > 0" class="ctx-item" @click="ctxRun(clearSelection)"><Icon name="empty" /> {{ t("files.clearSelection") }}</button>
          <div class="ctx-sep"></div>
          <button class="ctx-item" @click="ctxRun(loadDir)"><Icon name="refresh" /> {{ t("files.refresh") }}</button>
        </template>
      </div>
    </Teleport>

    <ShareDialog
      :open="shareOpen"
      :song-ids="shareSongIds"
      :label="shareLabel"
      @close="closeShare"
    />

    <div v-if="toast.show" :class="['toast', `toast-${toast.type}`]">{{ toast.msg }}</div>
  </div>
</template>

<style scoped>
.page-actions { display: flex; gap: 0.5rem; align-items: center; }
.scan-progress {
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  color: var(--color-accent-primary);
  letter-spacing: 0.05em;
  animation: pulse 2s ease-in-out infinite;
}
.pending-badge {
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  letter-spacing: 0.05em;
  padding: 0.2rem 0.55rem;
  border: 1px solid var(--color-border-default);
  border-radius: 2px;
  color: var(--color-text-secondary);
  background: var(--color-bg-secondary);
}

.source-bar {
  display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap;
  margin-bottom: 1.25rem;
}
.source-bar-label {
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  color: var(--color-text-muted);
  letter-spacing: 0.1em;
  text-transform: uppercase;
  margin-right: 0.25rem;
}
.source-tab {
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  letter-spacing: 0.05em;
  padding: 0.4rem 0.9rem;
  background: var(--color-bg-secondary);
  border: 1px solid var(--color-border-subtle);
  border-radius: 2px;
  color: var(--color-text-secondary);
  cursor: pointer;
  transition: all 0.1s;
}
.source-tab:hover { background: var(--color-bg-tertiary); color: var(--color-text-primary); }
.source-tab.active {
  background: var(--color-accent-dim);
  border-color: var(--color-accent-primary);
  color: var(--color-accent-primary);
}

.upload-panel { margin-bottom: 1.25rem; }
.upload-file-row { display: flex; gap: 0.5rem; align-items: center; }
.upload-file-row .form-input { flex: 1; min-width: 0; }
.upload-type-select { width: auto; flex: 0 0 auto; }
.sync-upload-row, .sync-options-row, .local-convert-guide { display: flex; align-items: center; gap: 0.6rem; margin-top: 0.65rem; flex-wrap: wrap; }
.sync-upload-input { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
.sync-options-row { padding: 0.55rem 0; border-top: 1px solid var(--color-border-subtle); }
.local-convert-guide { justify-content: space-between; padding: 0.6rem 0.75rem; border: 1px solid var(--color-accent-primary); background: var(--color-accent-dim); font-size: var(--fs-xs); color: var(--color-text-muted); }
.local-convert-guide strong { color: var(--color-accent-primary); }
.local-convert-formats { font-family: var(--font-mono); color: var(--color-text-secondary); }
.upload-dest {
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  color: var(--color-accent-primary);
  padding: 0.45rem 0;
  word-break: break-all;
}
.upload-options-row {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  margin-top: 0.6rem;
  padding-top: 0.5rem;
  border-top: 1px solid var(--color-border-subtle);
}
.upload-options-label { font-size: var(--fs-sm); color: var(--color-text-secondary); }
.upload-options-hint { font-size: var(--fs-xs); color: var(--color-text-muted); }
.pre-transcode-block { margin-top: 0.6rem; border: 1px solid var(--color-border-default); background: var(--color-bg-primary); }
.pre-transcode-toggle {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  background: none;
  border: none;
  width: 100%; justify-content: space-between; padding: 0.55rem 0.7rem;
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  color: var(--color-text-secondary);
  cursor: pointer;
}
.pre-transcode-toggle:hover { color: var(--color-text-primary); }
.pre-transcode-caret { color: var(--color-accent-primary); }
.pre-transcode-body { padding: 0.3rem 0.7rem 0.6rem; border-top: 1px solid var(--color-border-subtle); }
.pre-transcode-profiles { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-top: 0.4rem; }
.pre-transcode-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.3rem 0.7rem;
  background: var(--color-bg-primary);
  border: 1px solid var(--color-border-subtle);
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  cursor: pointer;
  user-select: none;
}
.pre-transcode-pill input { margin: 0; }
.upload-msg { font-family: var(--font-mono); font-size: var(--fs-sm); margin-top: 0.5rem; color: var(--color-status-success); }
.upload-msg.error { color: var(--color-status-error); }

/* Upload queue — these classes existed in the template from the start
   but were never given rules, so the per-file progress bars rendered as
   invisible/unstyled divs. Fixed here alongside the analogous cross-copy
   queue below. */
.upload-queue { margin-top: 0.75rem; padding-top: 0.6rem; border-top: 1px solid var(--color-border-subtle); }
.upload-queue-header { font-size: var(--fs-xs); color: var(--color-text-muted); letter-spacing: 0.08em; text-transform: uppercase; margin-bottom: 0.4rem; }
.upload-queue-item { display: flex; align-items: center; gap: 0.6rem; padding: 0.2rem 0; font-family: var(--font-mono); font-size: var(--fs-sm); }
.upload-queue-item.excluded { opacity: 0.55; }
.upload-item-select { flex-shrink: 0; accent-color: var(--color-accent-primary); }
.upload-queue-file { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.upload-queue-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-text-secondary); }
.upload-conversion-error { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-status-error); font-size: var(--fs-xs); }
.upload-kind, .upload-pair { flex-shrink: 0; font-size: var(--fs-xs); color: var(--color-text-muted); }
.upload-kind { border: 1px solid var(--color-border-subtle); padding: 0.1rem 0.3rem; }
.upload-pair { max-width: 10rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.upload-queue-bar { width: 120px; height: 4px; background: var(--color-border); border-radius: 2px; overflow: hidden; flex-shrink: 0; }
.upload-queue-fill { height: 100%; background: var(--color-accent-primary); transition: width 0.2s; }
.upload-queue-fill.fill-error { background: var(--color-status-error); }
.upload-queue-pct { width: 3em; text-align: right; flex-shrink: 0; color: var(--color-text-muted); font-size: var(--fs-xs); }
.upload-queue-overall { margin-top: 0.4rem; font-size: var(--fs-sm); color: var(--color-text-muted); }

/* Cross-source copy batch selection + queue */
.cross-select-box { flex-shrink: 0; margin-right: 0.4rem; cursor: pointer; accent-color: var(--color-accent-primary); }

/* Select-all header row above the entry list */
.select-all-row { cursor: pointer; user-select: none; background: var(--color-bg-primary); }
.select-all-label {
  font-size: var(--fs-xs);
  color: var(--color-text-muted);
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.select-all-count { margin-left: auto; font-size: var(--fs-xs); color: var(--color-accent-primary); }

/* Destination folder tree in the move/copy modal */
.dest-heading { display: flex; align-items: center; justify-content: space-between; gap: .5rem; margin-bottom: .5rem; }
.dest-heading .form-label { margin: 0; }
.dest-heading button { font-size: var(--fs-sm); padding: .3rem .55rem; }
.dest-tree-row.disabled { cursor: default; }
.dest-tree {
  max-height: 240px;
  overflow-y: auto;
  border: 1px solid var(--color-border-subtle);
  background: var(--color-bg-primary);
}
.dest-tree-row {
  display: flex; align-items: center; gap: 0.35rem;
  padding: 0.25rem 0.5rem;
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  cursor: pointer;
  border-left: 2px solid transparent;
  color: var(--color-text-secondary);
}
.dest-tree-row:hover { background: var(--color-bg-tertiary); color: var(--color-text-primary); }
.dest-tree-row.selected {
  background: var(--color-accent-dim);
  border-left-color: var(--color-accent-primary);
  color: var(--color-accent-primary);
}
.dest-tree-caret {
  flex-shrink: 0; width: 1.4em;
  background: none; border: none; padding: 0;
  color: var(--color-text-muted);
  font-size: var(--fs-xs);
  cursor: pointer;
  line-height: 1.4;
}
.dest-tree-caret:hover { color: var(--color-text-primary); }
.dest-tree-name { flex: 1; border: none; background: transparent; padding: 0; color: inherit; text-align: left; font: inherit; cursor: inherit; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dest-tree-loading {
  padding: 0.75rem; text-align: center;
  font-family: var(--font-mono); font-size: var(--fs-sm);
  color: var(--color-text-muted);
}
.dest-warning {
  margin: 0.3rem 0 0;
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  color: var(--color-status-error);
}
.dest-newfolder { display: flex; gap: 0.5rem; margin-top: 0.5rem; }
.dest-newfolder .form-input { flex: 1; min-width: 0; }
.dest-newfolder .btn-secondary { flex-shrink: 0; font-size: var(--fs-xs); padding: 0.25rem 0.6rem; white-space: nowrap; }
.btn-new-folder { margin-left: 0.6rem; font-size: var(--fs-xs); padding: 0.25rem 0.6rem; }

/* Batch action bar (tag-edit / move / delete / cross-copy) shown under
   the breadcrumb whenever at least one file is checked. */
.batch-actions-bar {
  display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap;
  padding: 0.6rem 1rem;
  border-bottom: 1px solid var(--color-border-subtle);
  background: var(--color-bg-secondary);
}
.batch-actions-bar > button { font-size: var(--fs-xs); padding: 0.25rem 0.6rem; }
.batch-actions-count {
  font-family: var(--font-mono); font-size: var(--fs-xs);
  color: var(--color-text-muted); letter-spacing: 0.05em;
  margin-right: 0.3rem;
}
.batch-actions-clear { margin-left: auto; }
.modal-confirm-text { margin: 0.5rem 0 0; font-size: var(--fs-sm); color: var(--color-text-secondary); line-height: 1.5; }
.upload-conflict-modal { width: min(620px, 94vw); max-width: 620px; }
.upload-conflict-list {
  max-height: 220px; overflow-y: auto; margin: 1rem 0; padding: 0.65rem 0.75rem 0.65rem 2rem;
  border: 1px solid var(--color-border-subtle); background: var(--color-bg-primary);
  font-family: var(--font-mono); font-size: var(--fs-sm); color: var(--color-text-secondary);
}
.upload-conflict-list li { padding: 0.2rem 0; overflow-wrap: anywhere; }
.upload-conflict-hint { margin: 0; color: var(--color-text-muted); font-size: var(--fs-xs); line-height: 1.5; }
.upload-conflict-actions { flex-wrap: wrap; }

.cross-queue { margin-top: 0.9rem; padding-top: 0.75rem; border-top: 1px solid var(--color-border-subtle); }
.cross-queue-bar { height: 4px; background: var(--color-border); border-radius: 2px; overflow: hidden; margin-bottom: 0.5rem; }
.cross-queue-fill { height: 100%; background: var(--color-accent-primary); transition: width 0.2s; }
.cross-queue-overall { font-family: var(--font-mono); font-size: var(--fs-sm); color: var(--color-text-muted); margin-bottom: 0.5rem; }
.cross-queue-list { max-height: 220px; overflow-y: auto; }
.cross-queue-item { display: flex; align-items: baseline; gap: 0.5rem; padding: 0.15rem 0; font-family: var(--font-mono); font-size: var(--fs-sm); }
.cross-queue-status { flex-shrink: 0; width: 1.2em; text-align: center; color: var(--color-text-muted); }
.cross-queue-status.status-done { color: var(--color-status-success); }
.cross-queue-status.status-failed { color: var(--color-status-error); }
.cross-queue-status.status-copying,
.cross-queue-status.status-running { color: var(--color-accent-primary); }
.cross-queue-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-text-secondary); }
.cross-queue-error { color: var(--color-status-error); font-size: var(--fs-xs); }

.files-page { min-height: 65vh; }
.drop-overlay { position: fixed; inset: var(--nav-h) 0 var(--player-h) var(--sidebar-w); z-index: 80; display: grid; place-items: center; pointer-events: none; background: var(--color-accent-dim); border: 2px dashed var(--color-accent-primary); color: var(--color-text-primary); font-weight: 600; text-align: center; }
@media (max-width: 960px) { .drop-overlay { left: 0; } }
.file-browser {
  margin: 0 -1.75rem;
  border-top: 1px solid var(--color-border-subtle);
  border-bottom: 1px solid var(--color-border-subtle);
  background: var(--color-bg-secondary);
}
.breadcrumb {
  display: flex; align-items: center; gap: 0.3rem; flex-wrap: wrap;
  padding: 0.75rem 1.75rem;
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  border-bottom: 1px solid var(--color-border-subtle);
  background: var(--color-bg-primary);
}
.crumb {
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  letter-spacing: 0.05em;
  background: none; border: none; padding: 0;
  color: var(--color-accent-primary);
  cursor: pointer;
}
.crumb:hover { text-decoration: underline; }
.crumb:disabled { color: var(--color-text-primary); cursor: default; text-decoration: none; }
.crumb-sep { color: var(--color-text-muted); }
.browser-stats {
  margin-left: auto;
  font-size: var(--fs-xs);
  color: var(--color-text-muted);
  letter-spacing: 0.08em;
}
.file-sort-controls { display: flex; align-items: center; gap: 0.35rem; font-size: var(--fs-xs); color: var(--color-text-muted); }
.file-sort-controls .form-input { width: auto; padding: 0.2rem 0.35rem; font-size: var(--fs-xs); }
.sort-direction { padding: 0.2rem 0.45rem; font-size: var(--fs-xs); }
.entry-time { margin-left: auto; color: var(--color-text-muted); font-size: var(--fs-xs); white-space: nowrap; }
.entry-time + .entry-size { margin-left: 0; }

.entry-list { min-height: 12rem; display: flex; flex-direction: column; }
.folders-last .dir-row { order: 2; }
.folders-last .file-row { order: 1; }
.folders-last .select-all-row { order: 0; }
.list-loading {
  padding: 1.5rem; text-align: center;
  font-family: var(--font-mono); font-size: var(--fs-sm);
  color: var(--color-text-muted);
  animation: pulse 2s ease-in-out infinite;
}
.entry-row {
  display: flex; align-items: center; gap: 0.7rem;
  padding: 0.55rem 1.75rem;
  border-bottom: 1px solid var(--color-border-subtle);
  border-left: 2px solid transparent;
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
}
.entry-row:last-child { border-bottom: none; }
.dir-row { cursor: pointer; transition: all 0.1s; }
.dir-row:hover {
  background: var(--color-bg-tertiary);
  border-left-color: var(--color-accent-primary);
  color: var(--color-accent-primary);
}
.row-renaming { background: var(--color-bg-tertiary); border-left-color: var(--color-accent-primary); }
.file-row-located { background: var(--color-accent-dim); border-left-color: var(--color-accent-primary); }
.entry-icon { flex-shrink: 0; }
.file-icon { color: var(--color-text-muted); }
.entry-name {
  min-width: 0; flex: 1;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  color: var(--color-text-primary);
}
.dir-row:hover .entry-name { color: var(--color-accent-primary); }
.entry-size { flex-shrink: 0; font-size: var(--fs-xs); color: var(--color-text-muted); }
.empty-state { padding: 2rem; text-align: center; }

@media (max-width: 960px) {
  .file-browser { margin: 0 -1rem; }
  .breadcrumb, .entry-row { padding-left: 1rem; padding-right: 1rem; }
}

@media (max-width: 640px) {
  .entry-time { display: none; }
}

/* R2 operation buttons */
.op-btn {
  flex-shrink: 0;
  background: none;
  border: 1px solid var(--color-border-subtle);
  border-radius: 2px;
  padding: 0.15rem 0.45rem;
  font-size: var(--fs-xs);
  cursor: pointer;
  color: var(--color-text-muted);
  opacity: 0.55;
  transition: all 0.1s;
  line-height: 1.4;
}
.entry-row:hover .op-btn { opacity: 1; }
.op-btn:hover { color: var(--color-text-primary); border-color: var(--color-border-default); background: var(--color-bg-tertiary); }
.op-confirm:hover { color: var(--color-status-success); border-color: var(--color-status-success); }
.op-confirm, .op-cancel { opacity: 1; }
/* The row's one way in, so it stays legible without a hover — touch has none. */
.op-menu { opacity: 0.75; }

.rename-input {
  flex: 1;
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  background: var(--color-bg-primary);
  border: 1px solid var(--color-accent-primary);
  border-radius: 2px;
  padding: 0.2rem 0.5rem;
  color: var(--color-text-primary);
  outline: none;
}

/* Context menu — teleported to <body>, so it sits below the modals
   (z-index 1000) but above everything on the page. */
.ctx-menu {
  position: fixed;
  z-index: 900;
  min-width: 190px;
  max-width: 280px;
  overflow-y: auto;
  padding: 0.25rem 0;
  background: var(--color-bg-secondary);
  border: 1px solid var(--color-border-default);
  border-radius: 2px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
}
.ctx-header {
  padding: 0.35rem 0.75rem 0.4rem;
  margin-bottom: 0.2rem;
  border-bottom: 1px solid var(--color-border-subtle);
  color: var(--color-text-muted);
  font-size: var(--fs-xs);
  letter-spacing: 0.05em;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.ctx-item {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  width: 100%;
  padding: 0.4rem 0.75rem;
  background: none;
  border: none;
  text-align: left;
  font-family: inherit;
  font-size: inherit;
  color: var(--color-text-secondary);
  white-space: nowrap;
  cursor: pointer;
}
.ctx-item:hover:not(:disabled), .ctx-item:focus-visible {
  background: var(--color-bg-tertiary);
  color: var(--color-accent-primary);
  outline: none;
}
.ctx-item:disabled { opacity: 0.4; cursor: not-allowed; }
.ctx-danger:hover:not(:disabled) { color: var(--color-status-error); }
.ctx-sep { height: 1px; margin: 0.25rem 0; background: var(--color-border-subtle); }

/* A long press opens the menu; on touch it must not also start a text
   selection or raise the platform callout. */
@media (pointer: coarse) {
  .entry-row { -webkit-touch-callout: none; -webkit-user-select: none; user-select: none; }
}

.field-hint {
  display: block;
  margin-top: 0.25rem;
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  color: var(--color-text-muted);
}

.tidy-modal { width: min(720px, 94vw); max-height: 90vh; overflow-y: auto; }
.dry-run-row {
  display: flex; align-items: center; gap: 0.5rem;
  margin-top: 0.75rem;
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  color: var(--color-text-secondary);
  cursor: pointer;
}
.tidy-plan { margin-top: 0.85rem; }
.tidy-plan-title { color: var(--color-accent-primary); margin-bottom: 0.4rem; }
.tidy-plan-list {
  max-height: 45vh;
  overflow-y: auto;
  border: 1px solid var(--color-border-subtle);
  background: var(--color-bg-primary);
  padding: 0.4rem;
}
.tidy-row {
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  gap: 0.5rem;
  align-items: center;
  padding: 0.35rem 0;
  border-bottom: 1px solid var(--color-border-subtle);
  font-size: var(--fs-xs);
}
.tidy-row:last-child { border-bottom: none; }
.tidy-from { color: var(--color-text-muted); word-break: break-all; }
.tidy-arrow { color: var(--color-accent-primary); font-family: var(--font-mono); }
.tidy-to { color: var(--color-text-primary); word-break: break-all; }
.te-msg {
  margin-top: 0.6rem;
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  color: var(--color-status-success);
}
.te-msg.error { color: var(--color-status-error); }

/* the Files-page work-queue HUD (`.work-queue-card` + `.wq-*` rules)
   has been removed entirely. The canonical "Worker 预解析" panel now lives
   in Tools.vue. Keeping this comment so a future grep for "wq-" doesn't
   waste time re-discovering the deletion. */
</style>
