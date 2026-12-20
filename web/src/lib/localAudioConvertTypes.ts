// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

export type LocalAudioConversionErrorCode = "invalid_file" | "missing_key" | "unsupported_format";

export function convertedFileName(sourceName: string, extension: string) {
  const stem = sourceName.replace(/\.[^.]+$/, "");
  return `${stem}.${extension.replace(/^\./, "").toLowerCase()}`;
}
