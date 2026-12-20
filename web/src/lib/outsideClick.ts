// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
export function isOutsideElements(target: EventTarget | null, elements: Array<HTMLElement | null>): boolean {
  if (!target) return true;
  return elements.every((element) => !element || !element.contains(target as Node));
}
