// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

// Ark's click feedback — a white rhombus outline expanding from the pointer
// (see elements.css .ark-click-ping), replacing the crystal engine's default
// falling-piece drop for this theme only (wired via catalog.ts's
// `clickEffect`). mountCrystalBackground already skips registering any click
// handler under prefers-reduced-motion, so this never fires there.
export function arkClickPing(e: MouseEvent): void {
  const el = document.createElement("div");
  el.className = "ark-click-ping";
  el.style.left = `${e.clientX}px`;
  el.style.top = `${e.clientY}px`;
  el.setAttribute("aria-hidden", "true");
  document.body.appendChild(el);
  el.addEventListener("animationend", () => el.remove(), { once: true });
}
