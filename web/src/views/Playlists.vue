
<script setup lang="ts">
// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { ref, computed, onMounted, onBeforeUnmount, nextTick, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useRoute, useRouter } from "vue-router";
import { SMART_PLAYLIST_PRESETS, isSmartPlaylistId, type SmartPlaylistRules } from "../../../shared/smartPlaylists";
import SmartPlaylistDialog from "../components/SmartPlaylistDialog.vue";
import { useAuth, parseXmlAttrs, formatDuration } from "../api";
import { usePlayerStore, type Track } from "../stores/player";
import { useDetailStore } from "../stores/detail";
import type { XmlSong } from "../lib/xmlAttrs";
import SongArtistLinks from "../components/SongArtistLinks.vue";
import Icon from "../components/Icon.vue";
import OfflineCollectionAction from "../components/OfflineCollectionAction.vue";
import ShareDialog from "../components/ShareDialog.vue";

const { t, locale } = useI18n();
const route = useRoute();
const router = useRouter();
const { authFetch, authPost, coverArtUrl, username, hasPerm, edgesonicFetch, edgesonicPost } = useAuth();
const player = usePlayerStore();
const detail = useDetailStore();

interface Playlist {
  id: string;
  name: string;
  comment: string;
  owner: string;
  public: boolean;
  songCount: number;
  duration: number;
  created: string;
  changed: string;
  coverArt: string;
}
interface PlaylistEntry extends Track {
  position: number; // 1-based for display; index in array is what we send back
}

type SmartPreset = keyof typeof SMART_PLAYLIST_PRESETS;
interface SmartPlaylist { id: string; name: string; rules: SmartPlaylistRules }
const smartPlaylists = ref<SmartPlaylist[]>([]);
const smartDialog = ref(false);
const smartEdit = ref<SmartPlaylist>();
const smartPreset = ref<SmartPreset>();
const smartLabel = (cn: string, en: string) => locale.value === "zh-CN" ? cn : en;
const isSmart = isSmartPlaylistId;
function createSmart(preset?: SmartPreset) { smartEdit.value = undefined; smartPreset.value = preset; smartDialog.value = true; }
function editSmart() {
  smartEdit.value = smartPlaylists.value.find((item) => item.id === currentPlaylist.value?.id);
  if (smartEdit.value) { smartPreset.value = undefined; smartDialog.value = true; }
}
async function smartSaved(id: string) {
  smartDialog.value = false;
  await loadPlaylists();
  const refreshed = playlists.value.find((item) => item.id === id);
  if (currentPlaylist.value && refreshed) await openPlaylist(refreshed);
}

const playlists = ref<Playlist[]>([]);
const loading = ref(false);

const currentPlaylist = ref<Playlist | null>(null);
const entries = ref<PlaylistEntry[]>([]);
const detailLoading = ref(false);
let playlistRequest = 0;
let playlistFocus: HTMLElement | null = null;
const canShare = computed(() => hasPerm("share"));

const shareOpen = ref(false);
const shareSongIds = ref<string[]>([]);
const shareLabel = ref("");

function openPlaylistShare() {
  if (!currentPlaylist.value) return;
  const ids = Array.from(new Set(entries.value.map((entry) => entry.id).filter(Boolean)));
  if (!ids.length) {
    showToast(t("shares.addFailed"), "error");
    return;
  }
  shareSongIds.value = ids;
  shareLabel.value = currentPlaylist.value.name;
  shareOpen.value = true;
}

function closeShare() {
  shareOpen.value = false;
  shareSongIds.value = [];
  shareLabel.value = "";
}

const showCreate = ref(false);
const createForm = ref({ name: "", comment: "", public: false });
const createBusy = ref(false);

const showEdit = ref(false);
const editForm = ref({ name: "", comment: "", public: false });
const editBusy = ref(false);

const showAddSong = ref(false);
const addSongQuery = ref("");
const addSongResults = ref<Array<{ id: string; title: string; artist: string; album: string }>>([]);
const addSongBusy = ref(false);

let dialogFocus: HTMLElement | null = null;
watch([showCreate, showEdit, showAddSong], async (states) => {
  if (states.some(Boolean)) {
    dialogFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    await nextTick();
    document.querySelector<HTMLDialogElement>("dialog.playlist-dialog:not([open])")?.showModal();
  } else {
    const target = dialogFocus;
    dialogFocus = null;
    await nextTick();
    target?.focus({ preventScroll: true });
  }
});

const toast = ref({ show: false, msg: "", type: "success" as "success" | "error" });
function showToast(msg: string, type: "success" | "error" = "success") {
  toast.value = { show: true, msg, type };
  setTimeout(() => { toast.value.show = false; }, 2500);
}

function failed(xml: string): boolean { return /status="failed"/.test(xml); }
function extractError(xml: string): string | null {
  const m = /<error[^>]+message="([^"]+)"/.exec(xml);
  return m ? m[1] : null;
}
function decodeAttr(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'");
}

function parsePlaylist(attrs: Record<string, string>): Playlist {
  return {
    id: attrs.id || "",
    name: decodeAttr(attrs.name || ""),
    comment: decodeAttr(attrs.comment || ""),
    owner: attrs.owner || "",
    public: attrs.public === "true",
    songCount: parseInt(attrs.songCount || "0", 10) || 0,
    duration: parseInt(attrs.duration || "0", 10) || 0,
    created: attrs.created || "",
    changed: attrs.changed || "",
    coverArt: attrs.coverArt || "",
  };
}

function parseEntry(attrs: XmlSong, idx: number): PlaylistEntry {
  return {
    id: attrs.id || "",
    title: attrs.title || "",
    artist: attrs.artist || "",
    artistId: attrs.artistId || undefined,
    artists: attrs.artists,
    album: attrs.album || "",
    albumId: attrs.albumId || undefined,
    coverArt: attrs.coverArt || undefined,
    duration: parseInt(attrs.duration || "0", 10) || 0,
    starred: !!attrs.starred,
    starredAt: attrs.starred || undefined,
    position: idx + 1,
  };
}

async function loadPlaylists() {
  loading.value = true;
  try {
    const xml = await authFetch("getPlaylists");
    playlists.value = parseXmlAttrs(xml, "playlist").map(parsePlaylist);
    const result = JSON.parse(await edgesonicFetch("smart-playlists")) as { playlists: SmartPlaylist[] };
    smartPlaylists.value = result.playlists;
  } catch {
    playlists.value = [];
  } finally {
    loading.value = false;
  }
}

async function openPlaylist(p: Playlist) {
  const request = ++playlistRequest;
  playlistFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  currentPlaylist.value = p;
  void nextTick(() => document.querySelector<HTMLButtonElement>(".playlist-detail-sheet .back-link")?.focus({ preventScroll: true }));
  entries.value = [];
  detailLoading.value = true;
  try {
    const xml = await authFetch("getPlaylist", { id: p.id });
    if (request !== playlistRequest) return;
    // Refresh the playlist meta from the latest server snapshot — counts may
    // have shifted between list load and detail open.
    const meta = parseXmlAttrs(xml, "playlist")[0];
    if (meta) currentPlaylist.value = parsePlaylist(meta);
    entries.value = parseXmlAttrs(xml, "entry").map(parseEntry);
  } catch {
    if (request === playlistRequest) entries.value = [];
  } finally {
    if (request === playlistRequest) detailLoading.value = false;
  }
}

function backToList() {
  playlistRequest++;
  currentPlaylist.value = null;
  entries.value = [];
  showEdit.value = false;
  showAddSong.value = false;
  addSongResults.value = [];
  addSongQuery.value = "";
  const focusTarget = playlistFocus;
  playlistFocus = null;
  void nextTick(() => focusTarget?.focus({ preventScroll: true }));
}

function openCreate() {
  createForm.value = { name: "", comment: "", public: false };
  showCreate.value = true;
}
function closeCreate() { showCreate.value = false; }

async function submitCreate() {
  const name = createForm.value.name.trim();
  if (!name) { showToast(t("playlists.nameRequired"), "error"); return; }
  createBusy.value = true;
  try {
    const xml = await authFetch("createPlaylist", { name });
    if (failed(xml)) throw new Error(extractError(xml) || "create failed");
    // Created playlist might need comment/public set via updatePlaylist
    // (createPlaylist only takes name + songId). Round-trip if needed.
    const created = parseXmlAttrs(xml, "playlist")[0];
    const newId = created?.id;
    const comment = createForm.value.comment.trim();
    const wantPublic = createForm.value.public;
    if (newId && (comment || wantPublic)) {
      const patch: Record<string, string> = { playlistId: newId };
      if (comment) patch.comment = comment;
      if (wantPublic) patch.public = "true";
      const xml2 = await authFetch("updatePlaylist", patch);
      if (failed(xml2)) {
        showToast(t("playlists.updateFailed"), "error");
      }
    }
    showToast(t("playlists.created"));
    closeCreate();
    await loadPlaylists();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    showToast(`${t("playlists.createFailed")}: ${msg}`, "error");
  } finally {
    createBusy.value = false;
  }
}

function openEdit() {
  if (!currentPlaylist.value) return;
  editForm.value = {
    name: currentPlaylist.value.name,
    comment: currentPlaylist.value.comment,
    public: currentPlaylist.value.public,
  };
  showEdit.value = true;
}
function closeEdit() { showEdit.value = false; }

async function submitEdit() {
  if (!currentPlaylist.value) return;
  const id = currentPlaylist.value.id;
  const params: Record<string, string> = { playlistId: id };
  const name = editForm.value.name.trim();
  if (name) params.name = name;
  // Send empty string to clear comment per worker semantics (comment === "" → null).
  params.comment = editForm.value.comment.trim();
  params.public = editForm.value.public ? "true" : "false";
  editBusy.value = true;
  try {
    const xml = await authFetch("updatePlaylist", params);
    if (failed(xml)) throw new Error(extractError(xml) || "update failed");
    showToast(t("playlists.updated"));
    closeEdit();
    // Refresh detail to pick up the new meta.
    if (currentPlaylist.value) await openPlaylist(currentPlaylist.value);
    // Also refresh the cached list so list view is consistent on back-nav.
    await loadPlaylists();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    showToast(`${t("playlists.updateFailed")}: ${msg}`, "error");
  } finally {
    editBusy.value = false;
  }
}

async function deletePlaylist(p: Playlist) {
  if (!confirm(t("playlists.confirmDelete", { name: p.name }))) return;
  try {
    if (isSmart(p.id)) {
      const result = JSON.parse(await edgesonicPost("smart-playlists/delete", { id: p.id })) as { ok?: boolean; error?: string };
      if (!result.ok) throw new Error(result.error || "delete failed");
      smartPlaylists.value = smartPlaylists.value.filter((item) => item.id !== p.id);
    } else {
      const xml = await authFetch("deletePlaylist", { id: p.id });
      if (failed(xml)) throw new Error(extractError(xml) || "delete failed");
    }
    showToast(t("playlists.deleted"));
    // If we deleted the currently-open playlist, pop back to the list.
    if (currentPlaylist.value?.id === p.id) backToList();
    playlists.value = playlists.value.filter((x) => x.id !== p.id);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    showToast(`${t("playlists.deleteFailed")}: ${msg}`, "error");
  }
}

function openAddSong() {
  addSongQuery.value = "";
  addSongResults.value = [];
  showAddSong.value = true;
}
function closeAddSong() {
  showAddSong.value = false;
  addSongResults.value = [];
}

async function searchAddSong() {
  const q = addSongQuery.value.trim();
  if (!q) { addSongResults.value = []; return; }
  addSongBusy.value = true;
  try {
    const xml = await authFetch("search3", {
      query: q,
      songCount: "20",
      albumCount: "0",
      artistCount: "0",
    });
    addSongResults.value = parseXmlAttrs(xml, "song").map((s) => ({
      id: s.id || "",
      title: decodeAttr(s.title || ""),
      artist: decodeAttr(s.artist || ""),
      album: decodeAttr(s.album || ""),
    }));
  } catch {
    addSongResults.value = [];
  } finally {
    addSongBusy.value = false;
  }
}

async function addSong(songId: string) {
  if (!currentPlaylist.value) return;
  try {
    const xml = await authFetch("updatePlaylist", {
      playlistId: currentPlaylist.value.id,
      songIdToAdd: songId,
    });
    if (failed(xml)) throw new Error(extractError(xml) || "add failed");
    showToast(t("playlists.songAdded"));
    closeAddSong();
    await openPlaylist(currentPlaylist.value);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    showToast(`${t("playlists.songAddFailed")}: ${msg}`, "error");
  }
}

const reorderBusy = ref(false);
async function removeSong(idx: number) {
  if (!currentPlaylist.value || reorderBusy.value) return;
  const id = currentPlaylist.value.id;
  const expectedIds = entries.value.map((entry) => entry.id);
  reorderBusy.value = true;
  try {
    const xml = await authPost("removePlaylistSong", { id, index: idx, expectedIds });
    if (failed(xml) || !xml) throw new Error(extractError(xml) || "remove failed");
    showToast(t("playlists.songRemoved"));
    if (currentPlaylist.value?.id === id) await openPlaylist(currentPlaylist.value);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    showToast(`${t("playlists.songRemoveFailed")}: ${msg}`, "error");
    if (currentPlaylist.value?.id === id) await openPlaylist(currentPlaylist.value);
  } finally { reorderBusy.value = false; }
}

async function moveSong(idx: number, dir: -1 | 1) {
  if (!currentPlaylist.value || reorderBusy.value) return;
  const target = idx + dir;
  if (target < 0 || target >= entries.value.length) return;
  const id = currentPlaylist.value.id;
  const expectedIds = entries.value.map((entry) => entry.id);
  reorderBusy.value = true;
  try {
    const xml = await authPost("movePlaylistSong", { id, from: idx, to: target, expectedIds });
    if (failed(xml) || !xml) throw new Error(extractError(xml) || "reorder failed");
    if (currentPlaylist.value?.id === id) await openPlaylist(currentPlaylist.value);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    showToast(`${t("playlists.reorderFailed")}: ${msg}`, "error");
    if (currentPlaylist.value?.id === id) await openPlaylist(currentPlaylist.value);
  } finally { reorderBusy.value = false; }
}

function playFromEntry(i: number) {
  // entries already share the Track shape (id/title/artist/album/coverArt/duration).
  player.setQueue(entries.value as Track[], i);
}
function playAll() {
  if (entries.value.length) player.setQueue(entries.value as Track[], 0);
}

const canEdit = computed(() =>
  currentPlaylist.value ? currentPlaylist.value.owner === username.value && hasPerm("manage_playlists") : false,
);

async function openRoutePreset(preset: unknown) {
  if (typeof preset === "string" && Object.hasOwn(SMART_PLAYLIST_PRESETS, preset) && hasPerm("manage_playlists")) {
    createSmart(preset as SmartPreset);
    const query = { ...route.query };
    delete query.newSmart;
    void router.replace({ query });
  }
}
watch(() => route.query.newSmart, openRoutePreset);
onMounted(async () => { await loadPlaylists(); await openRoutePreset(route.query.newSmart); });
function onKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented) return;
  if (detail.isOpen || (event.target as HTMLElement | null)?.closest(".modal, dialog, [role='dialog']")) return;
  if (event.key === "Escape" && currentPlaylist.value) backToList();
}
onMounted(() => window.addEventListener("keydown", onKeydown));
onBeforeUnmount(() => {
  playlistRequest++;
  window.removeEventListener("keydown", onKeydown);
});
</script>

<template>
  <div class="page">
    <div :style="{ visibility: currentPlaylist ? 'hidden' : undefined }" class="page-header" :inert="!!currentPlaylist">
      <div>
        <div class="mono-label">{{ t("playlists.label") }}</div>
        <h1 class="page-title">
          <span>{{ t("playlists.title") }}</span>
        </h1>
      </div>
      <div class="header-actions" v-if="hasPerm('manage_playlists')">
        <button class="btn-secondary" @click="createSmart()"><Icon name="plus" />{{ smartLabel("新建智能歌单", "New smart playlist") }}</button>
        <button class="btn-primary" @click="openCreate"><Icon name="plus" />{{ t("playlists.create") }}</button>
      </div>
    </div>

    <!-- ===========================================================
         List view
         =========================================================== -->
    <div :style="{ visibility: currentPlaylist ? 'hidden' : undefined }" :inert="!!currentPlaylist">
      <div v-if="loading && !playlists.length" class="empty-state">
        <div class="empty-state-icon"><Icon name="empty" /></div>
        <div>{{ t("common.loading") }}</div>
      </div>
      <div v-else-if="!playlists.length" class="empty-state">
        <div class="empty-state-icon"><Icon name="empty" /></div>
        <div>{{ t("playlists.empty") }}</div>
      </div>
      <div v-else class="playlist-list">
        <div
          v-for="p in playlists"
          :key="p.id"
          class="card playlist-card"
          role="button"
          tabindex="0"
          @click="openPlaylist(p)"
          @keydown.enter.prevent="openPlaylist(p)"
          @keydown.space.prevent="openPlaylist(p)"
        >
         <div class="playlist-cover">
            <img v-if="p.coverArt" :src="coverArtUrl(p.coverArt, 256)" :alt="p.name" loading="lazy" />
            <span v-else class="playlist-cover-placeholder"><Icon name="music" /></span>
          </div>
          <div class="playlist-body">
            <div class="playlist-name">{{ p.name }}</div>
            <div class="playlist-meta mono-label">
              <span v-if="isSmart(p.id)">{{ smartLabel("智能", "Smart") }} · </span><span>{{ t("playlists.songCount", { n: p.songCount }) }}</span>
              <span>·</span>
              <span>{{ formatDuration(p.duration) }}</span>
              <span>·</span>
              <span :class="['visibility', p.public ? 'public' : 'private']">
                {{ p.public ? t("playlists.public") : t("playlists.private") }}
              </span>
            </div>
            <div v-if="p.comment" class="playlist-comment">{{ p.comment }}</div>
          </div>
          <div class="corner corner-tr"></div>
          <div class="corner corner-bl"></div>
        </div>
      </div>
    </div>

    <!-- ===========================================================
         Detail view
         =========================================================== -->
    <Teleport to="body">
    <Transition name="playlist-detail">
    <section v-if="currentPlaylist" class="playlist-detail-sheet" :inert="detail.isOpen" role="region" :aria-label="currentPlaylist.name">
      <div class="page-header">
        <div>
          <div class="mono-label">{{ t("playlists.label") }}</div>
          <h1 class="page-title"><button class="back-link" type="button" @click="backToList"><Icon name="left" /> {{ t("playlists.back") }}</button></h1>
        </div>
        <div v-if="canEdit" class="header-actions">
          <button v-if="!isSmart(currentPlaylist.id)" class="btn-secondary btn-sm" @click="openAddSong"><Icon name="plus" />{{ t("playlists.addSong") }}</button>
          <button class="btn-secondary btn-sm" @click="isSmart(currentPlaylist.id) ? editSmart() : openEdit()"><Icon name="edit" />{{ t("playlists.edit") }}</button>
          <button class="btn-danger btn-sm" @click="deletePlaylist(currentPlaylist)"><Icon name="cross" />{{ t("playlists.delete") }}</button>
        </div>
      </div>
      <div class="detail-header">
        <div class="detail-cover">
          <img v-if="currentPlaylist.coverArt" :src="coverArtUrl(currentPlaylist.coverArt, 256)" :alt="currentPlaylist.name" />
          <span v-else class="playlist-cover-placeholder"><Icon name="music" /></span>
        </div>
        <div class="detail-meta">
          <div class="mono-label">{{ currentPlaylist.public ? t("playlists.public") : t("playlists.private") }}</div>
          <h2 class="detail-title">{{ currentPlaylist.name }}</h2>
          <div class="detail-row mono-label">
            <span>{{ t("playlists.songCount", { n: currentPlaylist.songCount }) }}</span>
            <span>·</span>
            <span>{{ formatDuration(currentPlaylist.duration) }}</span>
            <span v-if="currentPlaylist.owner">·</span>
            <span v-if="currentPlaylist.owner">{{ currentPlaylist.owner }}</span>
          </div>
          <div v-if="currentPlaylist.comment" class="detail-comment">{{ currentPlaylist.comment }}</div>
          <button v-if="entries.length" class="btn-primary" style="margin-top: 0.75rem" @click="playAll">
            <Icon name="play" />
            {{ t("playlists.playAll") }}
          </button>
          <button v-if="canShare && entries.length && !isSmart(currentPlaylist.id)" class="btn-secondary" style="margin-top: 0.75rem; margin-left: 0.5rem" @click="openPlaylistShare">
            <Icon name="up" />
            {{ t("playlists.share") }}
          </button>
          <OfflineCollectionAction class="playlist-offline-actions" kind="playlist" :id="currentPlaylist.id"
            :title="currentPlaylist.name" :tracks="entries" :loading="detailLoading" />
        </div>
      </div>

      <h3 class="songs-title mono-label">{{ t("playlists.songsTitle") }}</h3>

      <div v-if="detailLoading && !entries.length" class="empty-state">
        <div class="empty-state-icon"><Icon name="empty" /></div>
        <div>{{ t("common.loading") }}</div>
      </div>
      <div v-else-if="!entries.length" class="empty-state">
        <div class="empty-state-icon"><Icon name="note" /></div>
        <div>{{ t("playlists.noSongs") }}</div>
      </div>
      <div v-else class="entry-table">
        <div class="entry-row" v-for="(e, i) in entries" :key="`${e.id}-${i}`">
          <span class="entry-num" @click="playFromEntry(i)"><Icon v-if="player.current?.id === e.id && player.playing" name="play" /><template v-else>{{ i + 1 }}</template></span>
          <span class="entry-title-cell" @click="playFromEntry(i)">{{ e.title }}</span>
          <SongArtistLinks class="entry-artist" :track="e" @open="detail.openArtist($event.id)" />
          <span class="entry-time" @click="playFromEntry(i)">{{ formatDuration(e.duration) }}</span>
          <div v-if="canEdit && !isSmart(currentPlaylist.id)" class="entry-actions">
            <button
              class="row-btn"
              :title="t('playlists.moveUp')"
              :disabled="reorderBusy || i === 0"
              @click.stop="moveSong(i, -1)"
            ><Icon name="up" /></button>
            <button
              class="row-btn"
              :title="t('playlists.moveDown')"
              :disabled="reorderBusy || i === entries.length - 1"
              @click.stop="moveSong(i, 1)"
            ><Icon name="down" /></button>
            <button
              class="row-btn danger"
              :title="t('playlists.removeSong')"
              :disabled="reorderBusy"
              @click.stop="removeSong(i)"
            ><Icon name="cross" /></button>
          </div>
        </div>
      </div>
    </section>
    </Transition>
    </Teleport>

    <Teleport to="body">
    <!-- ===========================================================
         Create modal
         =========================================================== -->
    <dialog v-if="showCreate" class="modal-backdrop playlist-dialog" :aria-label="t('playlists.create')" @cancel.prevent="closeCreate" @click.self="closeCreate">
      <div class="modal">
        <div class="modal-title">{{ t("playlists.create") }}</div>
        <div style="display:flex; flex-direction:column; gap:0.7rem">
          <div class="form-group">
            <label class="form-label">{{ t("playlists.name") }}</label>
            <input v-model="createForm.name" class="form-input" :placeholder="t('playlists.namePlaceholder')" autofocus />
          </div>
          <div class="form-group">
            <label class="form-label">{{ t("playlists.comment") }} <span class="optional">({{ t("playlists.optional") }})</span></label>
            <input v-model="createForm.comment" class="form-input" />
          </div>
          <div class="checkbox-row">
            <FluentSwitch :aria-label="t('playlists.publicFlag')" v-model="createForm.public" />
            <span>{{ t("playlists.publicFlag") }}</span>
          </div>
        </div>
        <div class="modal-actions">
          <button class="btn-secondary" @click="closeCreate">{{ t("playlists.cancel") }}</button>
          <button class="btn-primary" :disabled="createBusy" @click="submitCreate">
            {{ createBusy ? t("common.loading") : t("playlists.save") }}
          </button>
        </div>
        <div class="corner corner-tl"></div>
        <div class="corner corner-br"></div>
      </div>
    </dialog>

    <!-- ===========================================================
         Edit modal
         =========================================================== -->
    <dialog v-if="showEdit" class="modal-backdrop playlist-dialog" :aria-label="t('playlists.edit')" @cancel.prevent="closeEdit" @click.self="closeEdit">
      <div class="modal">
        <div class="modal-title">{{ t("playlists.edit") }}</div>
        <div style="display:flex; flex-direction:column; gap:0.7rem">
          <div class="form-group">
            <label class="form-label">{{ t("playlists.name") }}</label>
            <input v-model="editForm.name" class="form-input" />
          </div>
          <div class="form-group">
            <label class="form-label">{{ t("playlists.comment") }}</label>
            <input v-model="editForm.comment" class="form-input" />
          </div>
          <div class="checkbox-row">
            <FluentSwitch :aria-label="t('playlists.publicFlag')" v-model="editForm.public" />
            <span>{{ t("playlists.publicFlag") }}</span>
          </div>
        </div>
        <div class="modal-actions">
          <button class="btn-secondary" @click="closeEdit">{{ t("playlists.cancel") }}</button>
          <button class="btn-primary" :disabled="editBusy" @click="submitEdit">
            {{ editBusy ? t("common.loading") : t("playlists.save") }}
          </button>
        </div>
        <div class="corner corner-tl"></div>
        <div class="corner corner-br"></div>
      </div>
    </dialog>

    <!-- ===========================================================
         Add-song modal
         =========================================================== -->
    <dialog v-if="showAddSong" class="modal-backdrop playlist-dialog" :aria-label="t('playlists.addSong')" @cancel.prevent="closeAddSong" @click.self="closeAddSong">
      <div class="modal add-song-modal">
        <div class="modal-title">{{ t("playlists.addSong") }}</div>
        <div class="search-row">
          <input
            v-model="addSongQuery"
            class="form-input"
            :placeholder="t('playlists.searchSong')"
            @keydown.enter.prevent="searchAddSong"
            autofocus
          />
          <button class="btn-secondary" :disabled="addSongBusy" @click="searchAddSong">
            {{ addSongBusy ? t("common.loading") : t("playlists.searchBtn") }}
          </button>
        </div>
        <div v-if="addSongResults.length" class="search-results">
          <div
            v-for="r in addSongResults"
            :key="r.id"
            class="search-result"
            @click="addSong(r.id)"
          >
           <div class="result-label">{{ r.title }}</div>
            <div class="result-sub">{{ r.artist }}<template v-if="r.album"> — {{ r.album }}</template></div>
          </div>
        </div>
        <div v-else-if="!addSongBusy && addSongQuery" class="empty-state empty-search">
          {{ t("playlists.noSearchResults") }}
        </div>
        <div class="modal-actions">
          <button class="btn-secondary" @click="closeAddSong">{{ t("playlists.cancel") }}</button>
        </div>
        <div class="corner corner-tl"></div>
        <div class="corner corner-br"></div>
      </div>
    </dialog>

    </Teleport>

    <SmartPlaylistDialog v-if="smartDialog" :initial="smartEdit" :preset="smartPreset" @close="smartDialog = false" @saved="smartSaved" />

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
.playlist-offline-actions { margin-top: 0.65rem; }
.playlist-dialog { width: 100vw; height: 100dvh; max-width: none; max-height: none; margin: 0; border: 0; padding: 16px; }
.playlist-detail-sheet > .page-header { flex-wrap: wrap; gap: 16px; }
.playlist-detail-sheet > .page-header .page-title { font-size: 14px; }
@media (max-width: 600px) {
  .playlist-detail-sheet { padding: 16px; }
  .playlist-detail-sheet .detail-header { align-items: start; gap: 16px; }
  .playlist-detail-sheet .detail-cover { width: 100px; height: 100px; flex: 0 0 100px; }
  .playlist-detail-sheet .detail-title { font-size: 24px; }
}

.back-link { cursor: pointer; color: var(--color-accent-primary); background: none; border: 0; padding: 0; font: inherit; }
.back-link:hover { color: var(--color-text-primary); }
.playlist-detail-sheet { position: fixed; z-index: 80; top: var(--nav-h); left: var(--sidebar-w); right: 0; bottom: calc(var(--player-h) + var(--bottom-nav-space, 0px)); overflow: auto; padding: 24px; background: var(--color-bg-secondary); border-top: 1px solid var(--color-border-subtle); border-radius: 8px 8px 0 0; }
.playlist-detail-enter-active, .playlist-detail-leave-active { transition: transform var(--fluent-normal) var(--fluent-ease), opacity var(--fluent-fast) var(--fluent-ease); }
.playlist-detail-enter-from, .playlist-detail-leave-to { transform: translateY(100%); opacity: 0; }
@media (max-width: 960px) { .playlist-detail-sheet { left: 0; bottom: calc(var(--player-h) + var(--bottom-nav-space, 0px)); } }
@media (prefers-reduced-motion: reduce) { .playlist-detail-enter-active, .playlist-detail-leave-active { transition: none; } }

.header-actions { display: flex; gap: 0.5rem; flex-wrap: wrap; justify-content: flex-end; }

/* ===== list view ===== */
.playlist-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 1rem;
}
.playlist-card {
  display: grid;
  grid-template-columns: 86px 1fr;
  gap: 0.85rem;
  padding: 0.75rem;
  cursor: pointer;
  position: relative;
}
.playlist-cover {
  width: 86px; height: 86px;
  background: var(--color-bg-primary);
  border: 1px solid var(--color-border-subtle);
  display: flex; align-items: center; justify-content: center;
  overflow: hidden;
}
.playlist-cover img { width: 100%; height: 100%; object-fit: cover; }
.playlist-cover-placeholder { font-size: 1.8rem; color: var(--color-text-muted); }
.playlist-body { display: flex; flex-direction: column; gap: 0.3rem; min-width: 0; }
.playlist-name {
  font-weight: 700; font-size: var(--fs-md); color: var(--color-text-primary);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.playlist-meta { display: flex; gap: 0.35rem; flex-wrap: wrap; align-items: center; }
.visibility.public { color: var(--color-accent-primary); }
.visibility.private { color: var(--color-text-muted); }
.playlist-comment {
  font-size: var(--fs-sm);
  color: var(--color-text-secondary);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}

/* ===== detail view ===== */
.detail-header {
  display: grid;
  grid-template-columns: 180px 1fr;
  gap: 1.25rem;
  margin-bottom: 1.5rem;
}
.detail-cover {
  width: 180px; height: 180px;
  background: var(--color-bg-primary);
  border: 1px solid var(--color-border-subtle);
  display: flex; align-items: center; justify-content: center;
  overflow: hidden;
}
.detail-cover img { width: 100%; height: 100%; object-fit: cover; }
.detail-meta { display: flex; flex-direction: column; gap: 0.4rem; min-width: 0; }
.detail-title { font-size: 1.75rem; color: var(--color-text-primary); margin: 0; }
.detail-row { display: flex; gap: 0.35rem; flex-wrap: wrap; align-items: center; }
.detail-comment {
  font-size: var(--fs-sm);
  color: var(--color-text-secondary);
  padding: 0.45rem 0.6rem;
  background: var(--color-bg-tertiary);
  border-left: 2px solid var(--color-accent-primary);
  margin-top: 0.4rem;
}

.songs-title {
  margin: 0 0 0.5rem;
  padding-bottom: 0.3rem;
  border-bottom: 1px solid var(--color-border-subtle);
}

.entry-table { display: flex; flex-direction: column; gap: 0; }
.entry-row {
  display: grid;
  grid-template-columns: 36px 1fr 1fr auto auto;
  gap: 0.6rem;
  align-items: center;
  padding: 0.5rem 0.4rem;
  border-bottom: 1px solid var(--color-border-subtle);
  transition: background 0.12s;
}
.entry-row:hover { background: var(--color-bg-tertiary); }
.entry-num {
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  color: var(--color-text-muted);
  text-align: right;
  cursor: pointer;
}
.entry-title-cell { font-size: var(--fs-md); color: var(--color-text-primary); cursor: pointer; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.entry-artist { font-family: var(--font-mono); font-size: var(--fs-sm); color: var(--color-text-secondary); }
.entry-time { font-family: var(--font-mono); font-size: var(--fs-sm); color: var(--color-text-muted); cursor: pointer; }
.entry-actions { display: flex; gap: 0.25rem; }
@media (max-width: 600px) {
  .entry-row {
    grid-template-columns: 2ch minmax(0, 1fr) auto auto;
    grid-template-areas: "number title time actions" "number artist artist actions";
    gap: 0 0.5rem;
  }
  .entry-num { grid-area: number; }
  .entry-title-cell { grid-area: title; }
  .entry-artist { grid-area: artist; }
  .entry-time { grid-area: time; }
  .entry-actions { grid-area: actions; }
}
.row-btn {
  background: none;
  border: 1px solid var(--color-border-subtle);
  color: var(--color-text-secondary);
  cursor: pointer;
  width: 26px; height: 26px;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: var(--fs-sm);
  transition: all 0.12s;
}
.row-btn:hover:not(:disabled) { color: var(--color-accent-primary); border-color: var(--color-accent-primary); }
.row-btn:disabled { opacity: 0.35; cursor: not-allowed; }
.row-btn.danger:hover:not(:disabled) { color: #e74c3c; border-color: #e74c3c; }

/* ===== modal-shared ===== */
.checkbox-row {
  display: inline-flex; align-items: center; gap: 0.45rem;
  font-size: var(--fs-sm); color: var(--color-text-secondary);
  cursor: pointer;
}
.checkbox-row input { accent-color: var(--color-accent-primary); }
.optional {
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  color: var(--color-text-muted);
  letter-spacing: 0.05em;
}

/* add-song modal */
.add-song-modal { max-width: 560px; }
.search-row { display: flex; gap: 0.5rem; margin-bottom: 0.5rem; }
.search-row .form-input { flex: 1; }
.search-results {
  max-height: 320px; overflow-y: auto;
  border: 1px solid var(--color-border-subtle);
  background: var(--color-bg-secondary);
}
.search-result {
  padding: 0.5rem 0.7rem;
  border-bottom: 1px solid var(--color-border-subtle);
  cursor: pointer;
}
.search-result:last-child { border-bottom: none; }
.search-result:hover { background: var(--color-bg-tertiary); }
.result-label { color: var(--color-text-primary); font-weight: 600; font-size: var(--fs-sm); }
.result-sub {
  color: var(--color-text-secondary);
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  margin-top: 0.1rem;
}
.empty-search { padding: 0.75rem; }
</style>
