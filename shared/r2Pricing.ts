// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

// R2 storage prices in USD per GB-month; Standard moves to the second rate on 2027-03-15.
export const R2_STANDARD_RATES: { from: number; perGb: number }[] = [
  { from: Date.UTC(2027, 2, 15), perGb: 0.0185 },
  { from: 0, perGb: 0.015 },
];
export const R2_IA_USD_PER_GB_MONTH = 0.01;
const GB = 1024 ** 3;

export function r2StandardPricePerGb(at: number = Date.now()): number {
  return R2_STANDARD_RATES.find((r) => at >= r.from)!.perGb;
}

export function r2MonthlyStorageUsd(standardBytes: number, iaBytes: number, at: number = Date.now()): number {
  return (standardBytes / GB) * r2StandardPricePerGb(at) + (iaBytes / GB) * R2_IA_USD_PER_GB_MONTH;
}
