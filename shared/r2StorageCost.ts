// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

import { R2_IA_USD_PER_GB_MONTH, r2StandardPricePerGb } from "./r2Pricing";

export const R2_IA_RETRIEVAL_USD_PER_GB = 0.01;
export const R2_IA_MIN_DAYS = 30;
export const R2_CLASS_A_USD = 4.5 / 1_000_000;
export const R2_STANDARD_FREE_GB = 10;
const GB = 1024 ** 3;
const DAY_SEC = 86400;
const MONTH_SEC = 30 * DAY_SEC;

export interface R2CostMargins {
  demoteMargin: number;
  promoteMargin: number;
  horizonMonths: number;
}

// Reads per month at which Standard and Infrequent Access cost the same.
export function breakEvenReadsPerMonth(nowSec: number): number {
  return (r2StandardPricePerGb(nowSec * 1000) - R2_IA_USD_PER_GB_MONTH) / R2_IA_RETRIEVAL_USD_PER_GB;
}

// Reads per month expected from an object: the lifetime average, capped by 1 / months since the last play.
export function estimateReadRate(o: { plays: number; lastPlay: number | null; storedAt: number }, nowSec: number): number {
  const lifetime = o.plays / Math.max(1, (nowSec - o.storedAt) / MONTH_SEC);
  const sinceLast = (nowSec - (o.lastPlay || o.storedAt)) / MONTH_SEC;
  return Math.min(lifetime, 1 / Math.max(sinceLast, 1 / 30));
}

export function shouldDemote(readRate: number, margins: R2CostMargins, nowSec: number): boolean {
  return readRate < breakEvenReadsPerMonth(nowSec) * margins.demoteMargin;
}

// iaSinceSec: when the object entered Infrequent Access.
export function shouldPromote(o: { sizeBytes: number; iaReads: number; iaSinceSec: number }, margins: R2CostMargins, nowSec: number): boolean {
  const rate = o.iaReads / Math.max(1, (nowSec - o.iaSinceSec) / MONTH_SEC);
  if (rate <= breakEvenReadsPerMonth(nowSec) * margins.promoteMargin) return false;
  const gb = o.sizeBytes / GB;
  const p = r2StandardPricePerGb(nowSec * 1000);
  const gain = margins.horizonMonths * gb * (R2_IA_RETRIEVAL_USD_PER_GB * rate - (p - R2_IA_USD_PER_GB_MONTH));
  const daysInIa = (nowSec - o.iaSinceSec) / DAY_SEC;
  const cost = gb * R2_IA_RETRIEVAL_USD_PER_GB
    + gb * R2_IA_USD_PER_GB_MONTH * Math.max(0, (R2_IA_MIN_DAYS - daysInIa) / R2_IA_MIN_DAYS)
    + R2_CLASS_A_USD;
  return gain > cost;
}

// Monthly bill for a mix; the first R2_STANDARD_FREE_GB of Standard is free.
export function monthlyCostUsd(standardBytes: number, iaBytes: number, expectedIaReadGb: number, nowSec: number): number {
  const standardGb = Math.max(0, standardBytes / GB - R2_STANDARD_FREE_GB);
  return standardGb * r2StandardPricePerGb(nowSec * 1000)
    + (iaBytes / GB) * R2_IA_USD_PER_GB_MONTH
    + expectedIaReadGb * R2_IA_RETRIEVAL_USD_PER_GB;
}
