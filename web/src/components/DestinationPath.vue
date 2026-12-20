<script setup lang="ts">
// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { computed } from "vue";
import { useI18n } from "vue-i18n";

const { t } = useI18n();
const props = defineProps<{ path: string; disabled: boolean }>();
const emit = defineEmits<{ select: [path: string] }>();
const parts = computed(() => props.path.split("/").filter(Boolean));
</script>

<template>
  <nav class="destination" :aria-label="t('files.destPath')">
    <span>{{ t("files.destPath") }}</span>
    <button type="button" :disabled="disabled" @click="emit('select', '')">{{ t("files.root") }}</button>
    <button
      v-for="(name, index) in parts" :key="index" type="button" :disabled="disabled"
      :aria-current="index === parts.length - 1 ? 'location' : undefined"
      @click="emit('select', parts.slice(0, index + 1).join('/'))"
    >/{{ name }}</button>
  </nav>
</template>

<style scoped>
.destination { display: flex; align-items: center; flex-wrap: wrap; gap: .25rem; margin-top: .4rem; font-size: var(--fs-sm); color: var(--color-text-secondary); }
.destination button { background: none; border: 0; padding: .25rem; color: var(--color-accent-primary); cursor: pointer; font: inherit; min-width: 0; overflow-wrap: anywhere; }
.destination button:hover:not(:disabled) { text-decoration: underline; }
.destination button:disabled { cursor: default; opacity: .6; }
</style>
