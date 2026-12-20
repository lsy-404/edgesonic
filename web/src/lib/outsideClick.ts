// SPDX-License-Identifier: LicenseRef-AGPLNC-1.0
export function isOutsideElements(target: EventTarget | null, elements: Array<HTMLElement | null>): boolean {
  if (!target) return true;
  return elements.every((element) => !element || !element.contains(target as Node));
}
