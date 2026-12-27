<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useRouter } from "vue-router";
import { parseXmlAttrs, useAuth } from "../api";
import { SMART_PLAYLIST_PRESETS } from "../../../shared/smartPlaylists";
import type { Track } from "../stores/player";
import BudgetedImage from "../components/BudgetedImage.vue";
import Icon from "../components/Icon.vue";
import {
  albumsFromXml,
  isSuccessfulSubsonicResponse,
  shuffled,
  tracksFromXml,
  type HomeAlbum,
  type HomeSection,
} from "../lib/homeMusic";
import { homeMessages } from "../locales/home";
import { useDetailStore } from "../stores/detail";
import { usePlayerStore } from "../stores/player";
import { listeningRevision } from "../lib/listeningRevision";
import { FluentButton, FluentProgressRing } from "@platform-kit/fluent/vue";

const { locale, t } = useI18n();
const router = useRouter();
const { authFetch, edgesonicPost, coverArtUrl, hasPerm } = useAuth();
const player = usePlayerStore();
const detail = useDetailStore();
const sections: HomeSection[] = ["newest", "frequent", "recent"];
const albums = ref<Record<HomeSection, HomeAlbum[]>>({
  newest: [],
  frequent: [],
  recent: [],
});
const loading = ref<Record<HomeSection, boolean>>({
  newest: true,
  frequent: true,
  recent: true,
});
const failed = ref(new Set<HomeSection>());
const brokenCovers = ref(new Set<string>());
const playingAlbum = ref("");
const playError = ref(false);
type MixKey = keyof typeof SMART_PLAYLIST_PRESETS;
const mixes: MixKey[] = ["neverPlayed", "forgottenFavorites", "recentlyAdded"];
const mixing = ref<MixKey | null>(null);
const mixStatus = ref<"empty" | "failed" | null>(null);
const similarSongs = ref<Track[]>([]);
const similarLoading = ref(false);
const similarFailed = ref(false);
let similarGeneration = 0;
let similarAbort: AbortController | null = null;
let loadGeneration = 0;
let playGeneration = 0;
const sectionGeneration: Record<HomeSection, number> = {
  newest: 0,
  frequent: 0,
  recent: 0,
};
const sectionAbort: Partial<Record<HomeSection, AbortController>> = {};
let playAbort: AbortController | null = null;

function msg(
  key: keyof typeof homeMessages.en,
  params: Record<string, string | number> = {},
) {
  const messages = homeMessages[locale.value === "zh-CN" ? "zh-CN" : "en"];
  return messages[key].replace(/\{(\w+)\}/g, (_, name) =>
    String(params[name] ?? ""),
  );
}
function validRows(xml: string) {
  if (!isSuccessfulSubsonicResponse(xml))
    throw new Error("album list unavailable");
  return parseXmlAttrs(xml, "album");
}
const anyLoading = computed(() => Object.values(loading.value).some(Boolean));
const empty = computed(
  () =>
    !anyLoading.value &&
    failed.value.size === 0 &&
    sections.every((section) => albums.value[section].length === 0),
);
const featured = computed(
  () =>
    albums.value.newest[0] ||
    albums.value.frequent[0] ||
    albums.value.recent[0],
);
const currentTrack = computed(() => player.current);
const canAdd = computed(() => hasPerm("manage_files"));
const canSources = computed(() => hasPerm("manage_sources"));

async function loadSection(section: HomeSection, generation: number) {
  sectionAbort[section]?.abort();
  const controller = new AbortController();
  sectionAbort[section] = controller;
  const token = ++sectionGeneration[section];
  loading.value = { ...loading.value, [section]: true };
  try {
    const xml = await authFetch(
      "getAlbumList2",
      { type: section, size: "12" },
      controller.signal,
    );
    if (
      controller.signal.aborted ||
      generation !== loadGeneration ||
      token !== sectionGeneration[section]
    )
      return;
    albums.value = {
      ...albums.value,
      [section]: albumsFromXml(validRows(xml)),
    };
    const next = new Set(failed.value);
    next.delete(section);
    failed.value = next;
  } catch {
    if (
      controller.signal.aborted ||
      generation !== loadGeneration ||
      token !== sectionGeneration[section]
    )
      return;
    failed.value = new Set([...failed.value, section]);
  } finally {
    if (generation === loadGeneration && token === sectionGeneration[section])
      loading.value = { ...loading.value, [section]: false };
  }
}
function loadAll() {
  const generation = ++loadGeneration;
  for (const section of sections) void loadSection(section, generation);
}
watch(listeningRevision, () => {
  void loadSection("frequent", loadGeneration);
  void loadSection("recent", loadGeneration);
});
function retry(section: HomeSection) {
  void loadSection(section, loadGeneration);
}
async function play(album: HomeAlbum, shuffle = false) {
  playAbort?.abort();
  const controller = new AbortController();
  playAbort = controller;
  const token = ++playGeneration;
  playingAlbum.value = album.id;
  mixing.value = null;
  mixStatus.value = null;
  playError.value = false;
  try {
    const xml = await authFetch(
      "getAlbum",
      { id: album.id },
      controller.signal,
    );
    const tracks = tracksFromXml(parseXmlAttrs(xml, "song"), album);
    if (!isSuccessfulSubsonicResponse(xml) || !tracks.length)
      throw new Error("album unavailable");
    if (!controller.signal.aborted && token === playGeneration)
      player.setQueue(shuffle ? shuffled(tracks) : tracks, 0);
  } catch {
    if (!controller.signal.aborted && token === playGeneration)
      playError.value = true;
  } finally {
    if (token === playGeneration) playingAlbum.value = "";
  }
}
async function playMix(key: MixKey) {
  playAbort?.abort();
  const controller = new AbortController();
  playAbort = controller;
  const token = ++playGeneration;
  mixing.value = key;
  playingAlbum.value = "";
  playError.value = false;
  mixStatus.value = null;
  try {
    const result = JSON.parse(await edgesonicPost("smart-playlists/preview", { rules: SMART_PLAYLIST_PRESETS[key] }, controller.signal)) as { songs?: Array<Partial<Track>>; error?: string };
    if (!result.songs) throw new Error(result.error || "Mix unavailable");
    const songs: Track[] = result.songs.filter((song) => song.id && song.title).map((song) => ({ id: song.id!, title: song.title!, artist: song.artist ?? "", album: song.album ?? "", coverArt: song.coverArt, duration: song.duration ?? 0, starred: song.starred }));
    if (controller.signal.aborted || token !== playGeneration) return;
    if (!songs.length) { mixStatus.value = "empty"; return; }
    player.setQueue(shuffled(songs), 0);
  } catch {
    if (!controller.signal.aborted && token === playGeneration) mixStatus.value = "failed";
  } finally { if (token === playGeneration) mixing.value = null; }
}
function editMix(key: MixKey) { void router.push({ path: "/playlists", query: { newSmart: key } }); }
async function loadSimilar(id: string | undefined) {
  similarAbort?.abort();
  const generation = ++similarGeneration;
  similarSongs.value = [];
  similarFailed.value = false;
  if (!id || !hasPerm("browse")) { similarLoading.value = false; return; }
  const controller = new AbortController();
  similarAbort = controller;
  similarLoading.value = true;
  try {
    const xml = await authFetch("getSimilarSongs", { id, count: "8", localOnly: "true" }, controller.signal);
    if (!isSuccessfulSubsonicResponse(xml)) throw new Error("Similar songs unavailable");
    if (generation !== similarGeneration || controller.signal.aborted) return;
    similarSongs.value = tracksFromXml(parseXmlAttrs(xml, "song"), { id: "", name: "", artist: "", songCount: 0 });
  } catch {
    if (generation === similarGeneration && !controller.signal.aborted) similarFailed.value = true;
  } finally { if (generation === similarGeneration) similarLoading.value = false; }
}
watch(() => currentTrack.value?.id, (id) => { void loadSimilar(id); }, { immediate: true });
function playSimilar(index: number) {
  playAbort?.abort();
  playGeneration++;
  mixing.value = null;
  playingAlbum.value = "";
  player.setQueue(similarSongs.value, index);
}
function hideCover(id: string) {
  brokenCovers.value = new Set([...brokenCovers.value, id]);
}
function open(album: HomeAlbum) {
  detail.openAlbum(album.id);
}
function go(path: string) {
  void router.push(path);
}
onMounted(loadAll);
onBeforeUnmount(() => {
  loadGeneration++;
  playGeneration++;
  for (const section of sections) sectionAbort[section]?.abort();
  playAbort?.abort();
  similarGeneration++;
  similarAbort?.abort();
});
</script>

<template>
  <main class="music-home" aria-labelledby="home-title">
    <header class="heading">
      <div>
        <p class="eyebrow"><Icon name="headphones" /> EdgeSonic</p>
        <h1 id="home-title">{{ msg("title") }}</h1>
        <p>{{ msg("subtitle") }}</p>
      </div>
      <FluentButton
        class="quiet"
        :disabled="anyLoading"
        :aria-label="msg('refresh')"
        @click="loadAll"
      >
        <FluentProgressRing v-if="anyLoading" :Width="16" :Height="16" :MinWidth="16" :MinHeight="16" />
        <Icon v-else name="refresh" /><span>{{ msg("refresh") }}</span>
      </FluentButton>
    </header>
    <p v-if="playError" class="play-error" role="status">
      {{ msg("albumLoadFailed") }}
    </p>
    <section v-if="featured || currentTrack" class="listen-panel">
      <template v-if="currentTrack"
        ><p class="eyebrow">
          <Icon name="headphones" />{{ msg("nowListening") }}
        </p>
        <strong>{{ currentTrack.title }}</strong
        ><span>{{ currentTrack.artist }} · {{ currentTrack.album }}</span
        ><FluentButton
          class="text-action"
          tone="subtle"
          @click="detail.openNowPlaying()"
        >
          <Icon name="headphones" />{{ msg("openNowPlaying") }}
        </FluentButton></template
      >
      <template v-else-if="featured"
        ><p class="eyebrow"><Icon name="album" />{{ msg("featured") }}</p>
        <strong>{{ featured.name }}</strong
        ><span>{{ featured.artist }}</span
        ><FluentButton
          class="listen-action"
          tone="primary"
          :disabled="playingAlbum === featured.id"
          @click="play(featured)"
          ><Icon name="play" />{{ msg("play") }}</FluentButton
        ></template
      >
    </section>
    <nav class="shortcuts" :aria-label="msg('shortcuts')">
      <FluentButton @click="go('/library')">
        <Icon name="library" />{{ msg("library") }}</FluentButton
      ><FluentButton @click="go('/starred')">
        <Icon name="heart" />{{ msg("liked") }}</FluentButton
      ><FluentButton @click="go('/playlists')">
        <Icon name="playlist" />{{ msg("playlists") }}
      </FluentButton><FluentButton @click="go('/listening-history')"><Icon name="clock" />{{ t("app.menu.listeningReport") }}</FluentButton>
    </nav>
    <section v-if="!empty && hasPerm('browse') && hasPerm('stream')" class="mix-section" :aria-label="msg('mixes')">
      <header class="section-heading"><div><h2>{{ msg("mixes") }}</h2><p>{{ msg("mixesHint") }}</p></div></header>
      <div class="mix-list">
        <div v-for="(key, index) in mixes" :key="key" class="mix-row">
          <span class="mix-number">0{{ index + 1 }}</span>
          <button class="mix-play" type="button" :disabled="!!mixing" @click="playMix(key)"><Icon name="play" />{{ msg(key) }}</button>
          <button v-if="hasPerm('manage_playlists')" class="mix-edit" type="button" :aria-label="msg('editMix', { name: msg(key) })" :title="msg('editMix', { name: msg(key) })" @click="editMix(key)"><Icon name="edit" /></button>
        </div>
      </div>
      <p v-if="mixStatus" class="section-empty" role="status">{{ msg(mixStatus === "empty" ? "mixEmpty" : "mixFailed") }}</p>
    </section>
    <section v-if="currentTrack && hasPerm('browse') && hasPerm('stream')" class="similar-section" :aria-label="msg('similarTitle')" :aria-busy="similarLoading">
      <header class="section-heading"><div><h2>{{ msg("similarTitle") }}</h2><p>{{ msg("similarHint") }}</p></div></header>
      <p v-if="similarLoading" class="section-empty">{{ msg("similarLoading") }}</p>
      <p v-else-if="similarFailed" class="section-empty" role="status">{{ msg("similarFailed") }}</p>
      <p v-else-if="!similarSongs.length" class="section-empty">{{ msg("similarEmpty") }}</p>
      <div v-else class="similar-list">
        <button v-for="(song, index) in similarSongs" :key="song.id" type="button" class="similar-row" :aria-label="msg('playSimilar', { name: song.title })" @click="playSimilar(index)">
          <Icon name="play" /><span class="similar-text"><strong>{{ song.title }}</strong><small>{{ song.artist }}<template v-if="song.album"> · {{ song.album }}</template></small></span>
        </button>
      </div>
    </section>
    <section v-if="empty" class="empty-library">
      <span class="empty-icon"><Icon name="album" size="32" /></span>
      <h2>{{ msg("emptyTitle") }}</h2>
      <p>{{ msg("emptyBody") }}</p>
      <FluentButton
        v-if="canAdd || canSources"
        tone="primary"
        @click="go(canAdd ? '/files' : '/sources')"
        ><Icon :name="canAdd ? 'upload' : 'tools'" />{{
          canAdd ? msg("addMusic") : msg("manageSources")
        }}</FluentButton
      >
    </section>
    <div v-else class="sections">
      <section
        v-for="section in sections"
        :key="section"
        class="album-section"
        :aria-busy="loading[section]"
      >
        <header class="section-heading">
          <div>
            <h2>{{ msg(section) }}</h2>
            <p>{{ msg(`${section}Hint` as keyof typeof homeMessages.en) }}</p>
          </div>
          <Icon
            :name="
              section === 'newest'
                ? 'clock'
                : section === 'frequent'
                  ? 'trending'
                  : 'headphones'
            "
          />
        </header>
        <div
          v-if="loading[section]"
          class="grid loading-grid"
          :aria-label="msg('loadingAlbums')"
        >
          <i v-for="index in 4" :key="index" />
        </div>
        <template v-else
          ><div v-if="failed.has(section)" class="section-error" role="status">
            <span>{{ msg("sectionLoadFailed") }}</span
            ><FluentButton @click="retry(section)">
              {{ msg("retry") }}
            </FluentButton>
          </div>
          <p
            v-if="!albums[section].length && !failed.has(section)"
            class="section-empty"
          >
            {{
              section === "recent"
                ? msg("noRecent")
                : section === "frequent"
                  ? msg("noFrequent")
                  : msg("noAlbums")
            }}
          </p>
          <div v-if="albums[section].length" class="grid">
            <article
              v-for="album in albums[section]"
              :key="album.id"
              class="album-card"
            >
              <button
                class="cover"
                type="button"
                :aria-label="msg('openAlbum', { name: album.name })"
                @click="open(album)"
              >
                <BudgetedImage
                  v-if="album.coverArt && !brokenCovers.has(album.id)"
                  :src="coverArtUrl(album.coverArt, 320)"
                  :alt="album.name"
                  @error="hideCover(album.id)"
                /><Icon v-else name="album" size="34" />
              </button>
              <div class="card-body">
                <button class="album-name" type="button" @click="open(album)">
                  {{ album.name }}
                </button>
                <p>{{ album.artist || "—" }}</p>
                <small>{{
                  msg("albumMeta", {
                    count: album.songCount,
                    year: album.year || "—",
                  })
                }}</small>
                <div class="actions">
                  <button
                    type="button"
                    :disabled="playingAlbum === album.id"
                    :aria-label="msg('playAlbum', { name: album.name })"
                    @click="play(album)"
                  >
                    <Icon name="play" /></button
                  ><button
                    type="button"
                    :disabled="playingAlbum === album.id"
                    :aria-label="msg('shuffleAlbum', { name: album.name })"
                    @click="play(album, true)"
                  >
                    <Icon name="shuffle" />
                  </button>
                </div>
              </div>
            </article></div
        ></template>
      </section>
    </div>
  </main>
</template>

<style scoped>
.music-home {
  max-width: 1440px;
  margin: auto;
  color: var(--color-text-primary);
}
.heading,
.section-heading {
  display: flex;
  justify-content: space-between;
  gap: 1rem;
}
.heading {
  align-items: flex-start;
  margin-bottom: 1.4rem;
}
.eyebrow {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  margin: 0 0 0.55rem;
  color: var(--color-accent-primary);
  font-size: 0.8rem;
  font-weight: 650;
}
h1,
h2,
p {
  margin-top: 0;
}
h1 {
  margin-bottom: 0.4rem;
  font-size: clamp(1.7rem, 3vw, 2.35rem);
  font-weight: 600;
}
.heading p:last-child,
.section-heading p,
.album-card p,
.album-card small,
.listen-panel span {
  color: var(--color-text-secondary);
}
.quiet,
.shortcuts button,
.section-error button,
.actions button {
  border: 1px solid
    color-mix(in srgb, var(--color-text-primary) 16%, transparent);
  border-radius: 4px;
  background: var(--color-bg-secondary);
  color: var(--color-text-primary);
  font: inherit;
  cursor: pointer;
}
.quiet,
.shortcuts button,
.text-action {
  display: flex;
  align-items: center;
  gap: 0.4rem;
}
.quiet {
  padding: 0.5rem 0.7rem;
}
button:focus-visible {
  outline: 2px solid var(--color-accent-primary);
  outline-offset: 3px;
}
button:disabled {
  opacity: 0.55;
  cursor: wait;
}
.play-error,
.section-error {
  padding: 0.65rem 0.8rem;
  border-left: 3px solid #d83b01;
  border-radius: 4px;
  background: color-mix(in srgb, #d83b01 10%, var(--color-bg-secondary));
}
.play-error {
  margin: 0 0 0.8rem;
}
.listen-panel {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 0.35rem 1rem;
  padding: 1rem 1.15rem;
  margin-bottom: 0.8rem;
  border: 1px solid
    color-mix(in srgb, var(--color-accent-primary) 30%, transparent);
  border-radius: 8px;
  background: color-mix(
    in srgb,
    var(--color-accent-primary) 8%,
    var(--color-bg-secondary)
  );
}
.listen-panel .eyebrow {
  grid-column: 1 / -1;
  margin: 0;
}
.listen-action,
.text-action {
  grid-column: 2;
  grid-row: 2 / span 2;
}
.text-action {
  border: 0;
  background: transparent;
  color: var(--color-accent-primary);
  font: inherit;
  cursor: pointer;
}
.shortcuts {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-bottom: 2.25rem;
}
.shortcuts button {
  padding: 0.45rem 0.65rem;
}
.mix-section, .similar-section { margin: 0 0 2.35rem; }
.mix-list { display: flex; gap: 0.5rem; flex-wrap: wrap; }
.mix-row { display: flex; align-items: center; gap: 0.55rem; padding: 0.45rem 0.65rem; border: 1px solid var(--color-border-subtle); border-radius: 6px; background: var(--color-bg-secondary); }
.mix-number { color: var(--color-text-secondary); font-size: 0.75rem; }
.mix-play, .mix-edit, .similar-row { border: 0; background: transparent; color: var(--color-text-primary); cursor: pointer; font: inherit; }
.mix-play { display: inline-flex; align-items: center; gap: 0.45rem; font-weight: 600; }
.mix-edit { color: var(--color-text-secondary); padding: 0.3rem; }
.similar-list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 1.5rem; }
.similar-row { display: flex; align-items: center; gap: 0.7rem; min-width: 0; padding: 0.6rem 0.35rem; border-bottom: 1px solid var(--color-border-subtle); text-align: left; }
.similar-row:hover, .mix-play:hover { color: var(--color-accent-primary); }
.similar-text { display: flex; min-width: 0; flex-direction: column; gap: 0.2rem; }
.similar-text strong, .similar-text small { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.similar-text small { color: var(--color-text-secondary); }
.sections {
  display: grid;
  gap: 2.35rem;
}
.section-heading {
  align-items: center;
  margin-bottom: 0.8rem;
}
.section-heading h2 {
  margin-bottom: 0.2rem;
  font-size: 1.13rem;
}
.section-heading p {
  margin-bottom: 0;
  font-size: 0.87rem;
}
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(148px, 1fr));
  gap: 1rem;
}
.album-card {
  min-width: 0;
  padding: 0.5rem;
  border-radius: 8px;
}
.album-card:hover {
  background: color-mix(in srgb, var(--color-text-primary) 6%, transparent);
}
.cover {
  display: grid;
  width: 100%;
  aspect-ratio: 1;
  place-items: center;
  overflow: hidden;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: linear-gradient(
    145deg,
    color-mix(
      in srgb,
      var(--color-accent-primary) 25%,
      var(--color-bg-secondary)
    ),
    var(--color-bg-secondary)
  );
  color: var(--color-text-secondary);
  cursor: pointer;
}
.cover :deep(img) {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.card-body {
  padding: 0.65rem 0.1rem 0;
}
.album-name {
  display: block;
  width: 100%;
  overflow: hidden;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--color-text-primary);
  font: 600 0.92rem/1.35 var(--font-body);
  text-align: left;
  white-space: nowrap;
  text-overflow: ellipsis;
  cursor: pointer;
}
.album-card p,
.album-card small {
  display: block;
  overflow: hidden;
  margin: 0.2rem 0 0;
  font-size: 0.8rem;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.album-card small {
  font-size: 0.73rem;
}
.actions {
  display: flex;
  gap: 0.35rem;
  margin-top: 0.55rem;
}
.actions button {
  display: grid;
  place-items: center;
  width: 2rem;
  height: 2rem;
  padding: 0;
  color: #fff;
  background: #303030;
  border-color: #606060;
  border-radius: 50%;
}
.actions button:hover:not(:disabled) {
  color: #101010;
  background: var(--color-accent-primary);
  border-color: var(--color-accent-primary);
}
.section-empty {
  color: var(--color-text-secondary);
}
.section-error {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}
.section-error button {
  padding: 0.3rem 0.55rem;
}
.loading-grid i {
  aspect-ratio: 0.74;
  border-radius: 8px;
  background: color-mix(in srgb, var(--color-text-primary) 7%, transparent);
}
.empty-library {
  max-width: 510px;
  padding: 3.4rem 1.5rem;
  margin: 9vh auto 0;
  text-align: center;
  border: 1px solid
    color-mix(in srgb, var(--color-text-primary) 10%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, var(--color-bg-secondary) 88%, transparent);
}
.empty-icon {
  display: inline-grid;
  place-items: center;
  width: 4rem;
  height: 4rem;
  margin-bottom: 1rem;
  border-radius: 50%;
  background: color-mix(in srgb, var(--color-accent-primary) 14%, transparent);
  color: var(--color-accent-primary);
}
@media (max-width: 680px) {
  .mix-row { flex: 1 1 100%; }
  .mix-play { flex: 1; text-align: left; }
  .similar-list { grid-template-columns: 1fr; }
  .quiet span {
    display: none;
  }
  .grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.6rem;
  }
  .album-card {
    padding: 0.35rem;
  }
  .listen-panel {
    grid-template-columns: 1fr;
  }
  .listen-action,
  .text-action {
    grid-column: auto;
    grid-row: auto;
    justify-self: start;
  }
}
</style>
