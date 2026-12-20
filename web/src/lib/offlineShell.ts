// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

import { readonly, ref } from "vue";

const ready = ref<boolean | null>(null);
export const offlineShellReady = readonly(ready);
let observed = false;
let revision = 0;
let checking: { controller: ServiceWorker; result: Promise<boolean> } | null = null;

export async function checkOfflineShell(): Promise<void> {
  const check = ++revision;
  if (!("serviceWorker" in navigator)) {
    ready.value = false;
    return;
  }

  const serviceWorker = navigator.serviceWorker;
  if (!observed) {
    observed = true;
    serviceWorker.addEventListener("controllerchange", () => { void checkOfflineShell(); });
  }

  const controller = serviceWorker.controller;
  if (!controller) {
    ready.value = false;
    return;
  }

  let result = checking?.controller === controller ? checking.result : null;
  if (!result) {
    result = probeShell(controller);
    checking = { controller, result };
  }
  const available = await result;
  if (checking?.result === result) checking = null;
  if (check === revision) ready.value = available;
}

function probeShell(controller: ServiceWorker): Promise<boolean> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const finish = (value: boolean) => {
      clearTimeout(timeout);
      channel.port1.close();
      resolve(value);
    };
    const timeout = setTimeout(() => finish(false), 1500);
    channel.port1.onmessage = (event) => finish(event.data === true);
    try {
      controller.postMessage("edgesonic:offline-shell-ready", [channel.port2]);
    } catch {
      finish(false);
    }
  });
}
