<script setup lang="ts">
// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { computed, nextTick, onBeforeUnmount, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useDetailStore } from "../stores/detail";
import { usePlayerStore } from "../stores/player";
import { FluentButton } from "@platform-kit/fluent/vue";
import Icon from "./Icon.vue";
import NowPlaying from "../views/NowPlaying.vue";
import Library from "../views/Library.vue";

const detail = useDetailStore();
const player = usePlayerStore();
const { t } = useI18n();
let previousFocus: HTMLElement | null = null;
const title = computed(() =>
  detail.kind === "now-playing"
    ? t("pageTitles.Now Playing")
    : t("app.mediaDetails"),
);
const mediaKind = computed<"album" | "artist">(() =>
  detail.kind === "artist" ? "artist" : "album",
);

function close() {
  detail.close();
}
function onKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented) return;
  if ((event.target as HTMLElement | null)?.closest(".modal, dialog, [role='dialog']"))
    return;
  if (event.key === "Escape" && detail.isOpen) {
    event.preventDefault();
    close();
  }
}

watch(
  () => detail.isOpen,
  async (open) => {
    if (open) {
      previousFocus =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      await nextTick();
      document.querySelector<HTMLElement>(".detail-host__close")?.focus();
    } else {
      previousFocus?.focus({ preventScroll: true });
      previousFocus = null;
    }
  },
);
watch(
  () => player.hasTrack,
  (hasTrack) => {
    if (!hasTrack && detail.kind === "now-playing") detail.close();
  },
);
window.addEventListener("keydown", onKeydown);
onBeforeUnmount(() => window.removeEventListener("keydown", onKeydown));
</script>

<template>
  <Teleport to="body">
    <Transition name="detail-sheet">
      <section
        v-if="detail.isOpen"
        class="detail-host"
        role="region"
        :aria-label="title"
      >
        <header class="detail-host__header">
          <h2 class="detail-host__title">{{ title }}</h2>
          <FluentButton
            class="detail-host__close"
            type="button"
            tone="subtle"
            icon-only
            :aria-label="t('common.close')"
            :title="t('common.close')"
            @click="close"
          >
            <Icon name="cross" :size="18" />
          </FluentButton>
        </header>
        <div class="detail-host__body">
          <NowPlaying v-if="detail.kind === 'now-playing' && player.hasTrack" />
          <Library
            v-else-if="detail.target"
            :key="`${mediaKind}:${detail.target}`"
            embedded
            :detail-target="{ kind: mediaKind, id: detail.target }"
          />
        </div>
      </section>
    </Transition>
  </Teleport>
</template>

<style scoped>
.detail-host {
  position: fixed;
  z-index: 90;
  top: var(--nav-h);
  left: var(--sidebar-w);
  right: 0;
  bottom: calc(var(--player-h) + var(--bottom-nav-space, 0px));
  display: flex;
  flex-direction: column;
  background: var(--color-bg-secondary);
  border: 1px solid var(--card-stroke);
  border-bottom: 0;
  border-radius: var(--ContentDialogCornerRadius) var(--ContentDialogCornerRadius) 0 0;
  box-shadow: var(--ElevationControlFlyoutShadow, 0 -12px 40px rgb(0 0 0 / 0.3));
  overflow: hidden;
}
.detail-host__header {
  min-height: 52px;
  flex-shrink: 0;
  padding: 0 20px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  border-bottom: 1px solid var(--card-stroke);
  background: var(--layer-default);
}
.detail-host__title {
  margin: 0;
  min-width: 0;
  font-size: 15px;
  color: var(--color-text-secondary);
  font-weight: 600;
}
.detail-host__close {
  width: 36px;
  height: 36px;
  flex: 0 0 auto;
}
.detail-host__body {
  min-height: 0;
  flex: 1;
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-color: var(--ctrl-border-accent) transparent;
}
.detail-host__body :deep(.page) {
  padding: 24px;
}
.detail-host__body :deep(.nowplaying) {
  height: 100%;
}
.detail-sheet-enter-active,
.detail-sheet-leave-active {
  transition:
    transform var(--fluent-normal) var(--fluent-ease),
    opacity var(--fluent-fast) var(--fluent-ease);
}
.detail-sheet-enter-from,
.detail-sheet-leave-to {
  transform: translateY(100%);
  opacity: 0;
}
@media (max-width: 960px) {
  .detail-host {
    top: var(--nav-h);
    left: 0;
    bottom: calc(var(--player-h) + var(--bottom-nav-space, 0px));
  }
}
@media (max-width: 600px) {
  .detail-host__header { min-height: 48px; padding: 0 12px; }
  .detail-host__body :deep(.page) {
    padding: 16px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .detail-sheet-enter-active,
  .detail-sheet-leave-active {
    transition: none;
  }
}
</style>
