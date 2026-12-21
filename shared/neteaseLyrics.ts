// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

/** Convert NetEase's JSON-per-line lyric payload to ordinary timestamped LRC. */
export interface NetEaseLyricLine {
  time: number;
  text: string;
}

/** Parse one NetEase JSON lyric line for consumers that already have structure. */
export function parseNetEaseLyricLine(payload: unknown): NetEaseLyricLine | null {
  let value: Record<string, unknown>;
  if (typeof payload === "string") {
    const source = payload.trim();
    if (!source.startsWith("{")) return null;
    try {
      value = JSON.parse(source) as Record<string, unknown>;
    } catch {
      return null;
    }
  } else if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    value = payload as Record<string, unknown>;
  } else {
    return null;
  }

  const rawTime = value.t ?? value.time ?? value.startTime ?? value.start;
  const time = rawTime === undefined && Array.isArray(value.c) ? 0 : typeof rawTime === "number" ? rawTime : typeof rawTime === "string" ? Number(rawTime) : NaN;
  if (!Number.isFinite(time) || time < 0) return null;

  const text = Array.isArray(value.c)
    ? value.c.map((part) => lyricText(part)).join("")
    : lyricText(value);
  return text ? { time: Math.round(time), text } : null;
}

function lyricText(part: unknown): string {
  if (typeof part === "string") return part;
  if (!part || typeof part !== "object") return "";
  const value = part as Record<string, unknown>;
  for (const key of ["tx", "text", "lyric", "content"]) {
    if (typeof value[key] === "string") return value[key] as string;
  }
  return "";
}

function parsePayloadLines(payload: string): Array<{ time: number; text: string; index: number }> {
  const source = payload.trim();
  if (!source) return [];
  try {
    const whole = JSON.parse(source) as unknown;
    let entries: unknown[] = [];
    if (Array.isArray(whole)) entries = whole;
    else if (whole && typeof whole === "object") {
      const record = whole as Record<string, unknown>;
      entries = Array.isArray(record.lines) ? record.lines
        : Array.isArray(record.lyrics) ? record.lyrics
          : Array.isArray(record.data) ? record.data
            : [record];
    }
    const parsed = entries
      .map((entry, index) => {
        const line = parseNetEaseLyricLine(entry);
        return line ? { ...line, index } : null;
      })
      .filter((line): line is { time: number; text: string; index: number } => line !== null);
    if (parsed.length > 0) return parsed;
  } catch {
    // Fall through to the historical newline-delimited form.
  }

  return payload.split(/\r?\n/).flatMap((raw, index) => {
    const line = parseNetEaseLyricLine(raw);
    return line ? [{ ...line, index }] : [];
  });
}

export function parseNetEaseLyrics(payload: unknown): string {
  if (typeof payload !== "string" || !payload.trim()) return typeof payload === "string" ? payload : "";
  const parsed = parsePayloadLines(payload);
  if (parsed.length === 0) return payload;
  return joinTimedLines([
    ...parsed.map(({ time, text, index }) => ({ time, index, text: `[${formatLrcTime(time)}]${text}` })),
    ...lrcLines(payload),
  ]);
}

/** Convert NetEase `yrc` lyrics to LRC with a `<mm:ss.xxx>` stamp before each word. */
export function parseNetEaseWordLyrics(payload: unknown): string {
  if (typeof payload !== "string") return "";
  let hasWords = false;
  const lines = payload.split(/\r?\n/).flatMap((raw, index) => {
    const credit = parseNetEaseLyricLine(raw);
    if (credit) return [{ time: credit.time, index, text: `[${formatLrcTime(credit.time)}]${credit.text}` }];
    const line = /^\[(\d+),\d+\](.*)$/.exec(raw.trim());
    if (!line) return [];
    const words = [...line[2].matchAll(/\((\d+),(\d+),-?\d+\)(.*?)(?=\(\d+,\d+,-?\d+\)|$)/g)]
      .map((word) => ({ start: Number(word[1]), end: Number(word[1]) + Number(word[2]), text: word[3] }))
      .filter((word) => word.text);
    if (!words.some((word) => word.text.trim())) return [];
    hasWords = true;
    const time = Number(line[1]);
    const body = words.map((word, i) => {
      const next = words[i + 1];
      const end = next && next.start <= word.end ? "" : `<${formatLrcTime(word.end)}>`;
      return `<${formatLrcTime(word.start)}>${word.text}${end}`;
    }).join("");
    return [{ time, index, text: `[${formatLrcTime(time)}]${body}` }];
  });
  return hasWords ? joinTimedLines(lines) : "";
}

interface TimedLine { time: number; index: number; text: string }

function joinTimedLines(lines: TimedLine[]): string {
  return lines.sort((a, b) => a.time - b.time || a.index - b.index).map((line) => line.text).join("\n");
}

/** NetEase mixes JSON credit lines with ordinary LRC lines in one payload. */
function lrcLines(payload: string): TimedLine[] {
  return payload.split(/\r?\n/).flatMap((raw, index) => {
    const text = raw.trim();
    const stamp = /^\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/.exec(text);
    if (!stamp) return [];
    const time = Number(stamp[1]) * 60000 + Number(stamp[2]) * 1000 + Number((stamp[3] ?? "").padEnd(3, "0"));
    return [{ time, index, text }];
  });
}

function formatLrcTime(milliseconds: number): string {
  const minutes = Math.floor(milliseconds / 60000);
  const seconds = Math.floor(milliseconds / 1000) % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(milliseconds % 1000).padStart(3, "0")}`;
}
