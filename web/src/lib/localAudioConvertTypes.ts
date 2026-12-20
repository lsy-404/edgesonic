// SPDX-License-Identifier: LicenseRef-AGPLNC-1.0

export type LocalAudioConversionErrorCode = "invalid_file" | "missing_key" | "unsupported_format";

export function convertedFileName(sourceName: string, extension: string) {
  const stem = sourceName.replace(/\.[^.]+$/, "");
  return `${stem}.${extension.replace(/^\./, "").toLowerCase()}`;
}
