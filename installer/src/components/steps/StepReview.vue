<!-- SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS -->
<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { useWizard } from "../../stores/wizard";
import { DEFAULT_ADMIN_USERNAME } from "../../lib/deploy/admin";
import { FluentButton } from "@lsypkg/fluent/vue";

const { t } = useI18n();
const wizard = useWizard();

const CONFIRM_LOCK_SECONDS = 3;
const lockSecondsLeft = ref(CONFIRM_LOCK_SECONDS);
let lockTimer: ReturnType<typeof setInterval> | undefined;

onMounted(() => {
  lockTimer = setInterval(() => {
    lockSecondsLeft.value -= 1;
    if (lockSecondsLeft.value <= 0) clearInterval(lockTimer);
  }, 1000);
});
onUnmounted(() => clearInterval(lockTimer));

function goNext() {
  wizard.resetExecution();
  wizard.step = 7;
}
function goBack() {
  wizard.step = 5;
}
</script>

<template>
  <div>
    <h1 class="step-title">{{ t("review.title") }}</h1>
    <p class="step-subtitle">{{ t("review.subtitle") }}</p>

    <dl class="kv-list">
      <div class="kv-row">
        <dt>{{ t("review.modeLabel") }}</dt>
        <dd>{{ wizard.mode === "fresh" ? t("review.modeFresh") : t("review.modeOverwrite") }}</dd>
      </div>
      <div class="kv-row">
        <dt>{{ t("review.accountLabel") }}</dt>
        <dd>{{ wizard.accountName || wizard.credentials.accountId }}</dd>
      </div>
      <div class="kv-row">
        <dt>{{ t("review.workerLabel") }}</dt>
        <dd>{{ wizard.workerName }}</dd>
      </div>
      <div class="kv-row">
        <dt>{{ t("review.dbLabel") }}</dt>
        <dd>{{ wizard.dbName }}</dd>
      </div>
      <div class="kv-row">
        <dt>{{ t("review.bucketLabel") }}</dt>
        <dd>{{ wizard.bucketName }}</dd>
      </div>
      <div class="kv-row">
        <dt>{{ t("review.domainLabel") }}</dt>
        <dd>{{ wizard.domain || t("review.domainNone") }}</dd>
      </div>
      <div class="kv-row">
        <dt>{{ t("review.ssoModeLabel") }}</dt>
        <dd>{{ t(wizard.ssoMode === "disabled" ? "target.ssoDisabled" : wizard.ssoMode === "optional" ? "target.ssoOptional" : "target.ssoRequired") }}</dd>
      </div>
      <template v-if="wizard.ssoMode !== 'disabled'">
        <div class="kv-row">
          <dt>{{ t("review.ssoProviderLabel") }}</dt>
          <dd>{{ wizard.ssoProviderName || "SSO" }}</dd>
        </div>
        <div class="kv-row">
          <dt>{{ t("review.ssoIssuerLabel") }}</dt>
          <dd>{{ wizard.ssoIssuer }}</dd>
        </div>
        <div class="kv-row">
          <dt>{{ t("review.ssoClientIdLabel") }}</dt>
          <dd>{{ wizard.ssoClientId }}</dd>
        </div>
        <div class="kv-row">
          <dt>{{ t("review.ssoClientSecretLabel") }}</dt>
          <dd>{{ t("review.ssoClientSecretConfigured") }}</dd>
        </div>
      </template>
      <div class="kv-row">
        <dt>{{ t("review.versionLabel") }}</dt>
        <dd>{{ wizard.selectedTag }}</dd>
      </div>
      <div class="kv-row">
        <dt>{{ t("review.containerLabel") }}</dt>
        <dd>{{ t(`target.container${wizard.containerMode === "deploy" ? "Deploy" : wizard.containerMode === "off" ? "Off" : "Keep"}`) }}</dd>
      </div>
      <div v-if="wizard.mode === 'overwrite'" class="kv-row">
        <dt>{{ t("review.fullRebuildLabel") }}</dt>
        <dd>{{ wizard.fullRebuild ? t("review.fullRebuildYes") : t("review.fullRebuildNo") }}</dd>
      </div>
      <div v-if="wizard.mode === 'overwrite'" class="kv-row">
        <dt>{{ t("review.adminResetLabel") }}</dt>
        <dd>{{ wizard.resetAdmin ? t("review.adminResetYes") : t("review.adminResetNo") }}</dd>
      </div>
      <div v-if="wizard.mode === 'fresh' || wizard.resetAdmin" class="kv-row">
        <dt>{{ t("review.adminUsernameLabel") }}</dt>
        <dd>{{ wizard.adminUsername.trim() || DEFAULT_ADMIN_USERNAME }}</dd>
      </div>
      <!-- Shown in the clear because the field it was typed into is masked and
           this is the last chance to catch a typo. Left out entirely when no
           password was set, since one is generated during the deploy instead. -->
      <div v-if="(wizard.mode === 'fresh' || wizard.resetAdmin) && wizard.adminPassword" class="kv-row">
        <dt>{{ t("review.adminPasswordLabel") }}</dt>
        <dd><code>{{ wizard.adminPassword }}</code></dd>
      </div>
    </dl>

    <Teleport defer to=".shell-card-actions">
      <div class="step-actions">
        <FluentButton @click="goBack">{{ t("common.back") }}</FluentButton>
        <div class="spacer" />
        <FluentButton tone="primary" :disabled="lockSecondsLeft > 0" @click="goNext">
          {{ lockSecondsLeft > 0 ? t("review.confirmWait", { seconds: lockSecondsLeft }) : t("review.confirm") }}
        </FluentButton>
      </div>
    </Teleport>
  </div>
</template>
