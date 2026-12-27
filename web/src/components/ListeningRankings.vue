<script setup lang="ts">
// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import type { RankedArtist, RankedAlbum, RankedTrack } from "../../../shared/listeningPeriod";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useAuth } from "../api";
import { useDetailStore } from "../stores/detail";
import { usePlayerStore } from "../stores/player";
import BudgetedImage from "./BudgetedImage.vue";
import Icon from "./Icon.vue";

interface Item { id: string | null; name: string; artist: string; album: string; coverArt: string | null; plays: number; playable: boolean }
type Kind = "artists" | "albums" | "tracks";

const props = defineProps<{ topArtists: RankedArtist[]; topAlbums: RankedAlbum[]; topTracks: RankedTrack[] }>();
const { locale } = useI18n();
const { coverArtUrl, hasPerm } = useAuth();
const detail = useDetailStore();
const player = usePlayerStore();
const failedCovers = ref(new Set<string>());
const label = (cn: string, en: string) => locale.value === "zh-CN" ? cn : en;
const plays = (count: number) => `${count} ${label("次", count === 1 ? "play" : "plays")}`;
const boards = computed(() => [
  { kind: "artists" as const, title: label("歌手榜", "Top artists"), items: props.topArtists.slice(0, 10).map(item => ({ ...item, name: item.artist, album: "", playable: false })) },
  { kind: "albums" as const, title: label("专辑榜", "Top albums"), items: props.topAlbums.slice(0, 10).map(item => ({ ...item, name: item.album, playable: false })) },
  { kind: "tracks" as const, title: label("歌曲榜", "Top tracks"), items: props.topTracks.slice(0, 10).map(item => ({ ...item, name: item.title })) },
]);
watch(() => [props.topArtists, props.topAlbums, props.topTracks], () => { failedCovers.value = new Set(); });
function canOpen(kind: Kind, item: Item) {
  return !!item.id && (kind !== "tracks" || (item.playable && hasPerm("stream")));
}
function open(kind: Kind, item: Item) {
  if (!item.id || !canOpen(kind, item)) return;
  if (kind === "artists") detail.openArtist(item.id);
  else if (kind === "albums") detail.openAlbum(item.id);
  else player.setQueue([{ id: item.id, title: item.name, artist: item.artist, album: item.album, coverArt: item.coverArt || item.id, duration: 0 }], 0);
}
function failCover(cover: string | null) { if (cover) failedCovers.value.add(cover); }
</script>

<template>
  <div class="rankings-container">
    <div class="rankings">
      <section v-for="board in boards" :key="board.kind" class="board">
        <h3>{{ board.title }}</h3>
        <div v-if="board.items.length" class="podium">
          <div v-for="rank in [2, 1, 3]" :key="rank" class="podium-slot" :class="`place-${rank}`">
            <button v-if="board.items[rank - 1]" class="podium-item" :key="board.items[rank - 1].coverArt || rank" :disabled="!canOpen(board.kind, board.items[rank - 1])" @click="open(board.kind, board.items[rank - 1])">
              <span class="podium-art cover" :class="{ artist: board.kind === 'artists' }">
                <BudgetedImage v-if="board.items[rank - 1].coverArt && !failedCovers.has(board.items[rank - 1].coverArt!)" :src="coverArtUrl(board.items[rank - 1].coverArt!, 192)" alt="" @error="failCover(board.items[rank - 1].coverArt!)" />
                <Icon v-else :name="board.kind === 'artists' ? 'users' : board.kind === 'albums' ? 'album' : 'music'" />
              </span>
              <span class="medal">{{ rank }}</span>
              <strong :title="board.items[rank - 1].name">{{ board.items[rank - 1].name }}</strong>
              <small>{{ plays(board.items[rank - 1].plays) }}</small>
            </button>
          </div>
        </div>
        <div v-else class="podium empty">{{ label("暂无记录", "No plays yet") }}</div>
        <ol class="ranking-list">
          <li v-for="(item, index) in board.items" :key="JSON.stringify([item.id, item.name, item.artist, item.album])">
            <span class="rank" :class="{ leading: index < 3 }">{{ String(index + 1).padStart(2, '0') }}</span>
            <button class="list-item" :disabled="!canOpen(board.kind, item)" @click="open(board.kind, item)">
              <span class="list-art cover" :class="{ artist: board.kind === 'artists' }">
                <BudgetedImage v-if="item.coverArt && !failedCovers.has(item.coverArt)" :src="coverArtUrl(item.coverArt, index < 3 ? 192 : 96)" alt="" @error="failCover(item.coverArt)" />
                <Icon v-else :name="board.kind === 'artists' ? 'users' : board.kind === 'albums' ? 'album' : 'music'" />
              </span>
              <span class="name"><strong :title="item.name">{{ item.name }}</strong><small v-if="board.kind !== 'artists' && item.artist">{{ item.artist }}</small></span>
              <span class="plays">{{ plays(item.plays) }}</span>
            </button>
          </li>
        </ol>
      </section>
    </div>
  </div>
</template>

<style scoped>
.rankings-container { container-type: inline-size; min-width: 0; }
.rankings { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1rem; }
.board { min-width: 0; padding: 1.1rem; border: 1px solid var(--color-border-subtle); border-radius: 1rem; background: var(--color-bg-secondary); color: var(--color-text-primary); }
.board h3 { margin: 0; font-size: 1rem; letter-spacing: .01em; }
.podium { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); align-items: end; gap: .35rem; height: 13rem; padding: .95rem 0 0; border-bottom: 1px solid var(--color-border-subtle); }
.podium.empty { display: flex; align-items: center; justify-content: center; color: var(--color-text-secondary); font-size: .85rem; }
.podium-slot { min-width: 0; --metal: rgb(141 152 166); --step: 1.25rem; }
.place-1 { --metal: rgb(215 163 58); --step: 2rem; }
.place-3 { --metal: rgb(188 124 80); --step: .7rem; }
.podium-item::after {
  content: ""; width: 100%; height: var(--step); margin-top: .5rem; border-radius: .45rem .45rem 0 0;
  background: linear-gradient(color-mix(in srgb, var(--metal) 35%, transparent), color-mix(in srgb, var(--metal) 8%, transparent));
  border-top: 2px solid var(--metal);
}
.podium-item { display: flex; width: 100%; min-width: 0; flex-direction: column; align-items: center; padding: 0; border: 0; background: transparent; color: inherit; cursor: pointer; }
.podium-item:disabled, .list-item:disabled { cursor: default; }
.cover { display: grid; place-items: center; overflow: hidden; background: var(--color-bg-tertiary); color: var(--color-text-secondary); }
.cover img { width: 100%; height: 100%; object-fit: cover; }
.cover.artist { border-radius: 50%; }
.podium-art { width: min(100%, 4rem); aspect-ratio: 1; border-radius: .55rem; box-shadow: 0 4px 12px rgb(0 0 0 / 13%); }
.place-1 .podium-art { width: min(100%, 5rem); outline: 2px solid var(--metal); outline-offset: 3px; }
.medal { position: relative; display: grid; place-items: center; width: 1.35rem; height: 1.35rem; margin-top: -.5rem; border-radius: 50%; background: var(--metal); color: white; font-size: .7rem; font-weight: 700; box-shadow: 0 1px 4px rgb(0 0 0 / 20%); }
.place-1 .medal { color: rgb(49 32 0); }
.podium-item strong { display: block; max-width: 100%; margin-top: .35rem; overflow: hidden; font-size: .8rem; text-overflow: ellipsis; white-space: nowrap; }
.podium-item small { margin-top: .15rem; color: var(--color-text-secondary); font-size: .7rem; white-space: nowrap; }
.ranking-list { list-style: none; margin: .45rem 0 0; padding: 0; }
.ranking-list li { display: flex; align-items: center; gap: .55rem; }
.rank { width: 1.25rem; flex: 0 0 1.25rem; color: var(--color-text-secondary); font-size: .73rem; font-variant-numeric: tabular-nums; text-align: center; }
.rank.leading { color: #c18d30; font-weight: 700; }
.list-item { display: flex; align-items: center; flex: 1; min-width: 0; gap: .6rem; padding: .38rem 0; border: 0; background: transparent; color: inherit; text-align: left; cursor: pointer; }
.list-item:not(:disabled):hover, .podium-item:not(:disabled):hover { color: var(--color-accent-primary); }
.list-item:focus-visible, .podium-item:focus-visible { outline: 2px solid var(--color-accent-primary); outline-offset: 2px; border-radius: .35rem; }
.list-art { width: 2.45rem; height: 2.45rem; flex: 0 0 2.45rem; border-radius: .35rem; }
.name { display: flex; flex: 1; min-width: 0; flex-direction: column; gap: .12rem; }
.name strong, .name small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.name strong { font-size: .8rem; }
.name small, .plays { color: var(--color-text-secondary); font-size: .7rem; }
.plays { white-space: nowrap; font-variant-numeric: tabular-nums; }
@container (max-width: 760px) { .rankings { grid-template-columns: 1fr; } }
</style>
