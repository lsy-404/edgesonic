<!-- SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS -->
<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { FluentTheme } from "@lsypkg/fluent/vue";
import { themeMode } from "./theme";
import { useWizard } from "./stores/wizard";
import WizardShell from "./components/WizardShell.vue";
import StepWelcome from "./components/steps/StepWelcome.vue";
import StepCredentials from "./components/steps/StepCredentials.vue";
import StepTarget from "./components/steps/StepTarget.vue";
import StepVersion from "./components/steps/StepVersion.vue";
import StepLicense from "./components/steps/StepLicense.vue";
import StepReview from "./components/steps/StepReview.vue";
import StepExecute from "./components/steps/StepExecute.vue";
import StepDone from "./components/steps/StepDone.vue";

const wizard = useWizard();
const TOTAL_STEPS = 8;

const current = computed(() => {
  switch (wizard.step) {
    case 1:
      return StepWelcome;
    case 2:
      return StepCredentials;
    case 3:
      return StepTarget;
    case 4:
      return StepVersion;
    case 5:
      return StepLicense;
    case 6:
      return StepReview;
    case 7:
      return StepExecute;
    default:
      return StepDone;
  }
});

const transitionName = ref("slide-left");
watch(
  () => wizard.step,
  (next, prev) => {
    transitionName.value = next >= prev ? "slide-left" : "slide-right";
  },
);
</script>

<template>
  <FluentTheme curve="easy-ease-max" :mode="themeMode === 'auto' ? 'system' : themeMode">
    <WizardShell :step="Math.min(wizard.step, TOTAL_STEPS)" :total="TOTAL_STEPS">
      <Transition :name="transitionName">
        <component :is="current" :key="wizard.step" />
      </Transition>
    </WizardShell>
  </FluentTheme>
</template>
