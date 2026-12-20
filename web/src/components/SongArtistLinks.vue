<script setup lang="ts">
// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { computed } from "vue";
import type { SongArtist } from "../lib/xmlAttrs";
import type { Track } from "../stores/player";

const props = defineProps<{
  track: Pick<Track, "artist" | "artistId" | "artists">;
  search?: (name: string) => void;
}>();
const emit = defineEmits<{ open: [artist: SongArtist] }>();

const credits = computed(() => {
  const { artist, artistId, artists } = props.track;
  if (artists?.length) return artists;
  return artist && artistId ? [{ id: artistId, name: artist }] : [];
});
</script>

<template>
  <span class="song-artists">
    <template v-if="credits.length">
      <template v-for="(credit, index) in credits" :key="credit.id">
        <span v-if="index">, </span>
        <button type="button" class="song-artist" @click.stop="emit('open', credit)">{{ credit.name }}</button>
      </template>
    </template>
    <button v-else-if="track.artist && search" type="button" class="song-artist" @click.stop="search(track.artist)">{{ track.artist }}</button>
    <template v-else>{{ track.artist }}</template>
  </span>
</template>

<style scoped>
.song-artists { min-width: 0; overflow-wrap: anywhere; }
.song-artist {
  max-width: 100%;
  min-height: 24px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--color-accent-primary);
  font: inherit;
  text-align: inherit;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.song-artist:hover { text-decoration: underline; }
</style>
