// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

export interface TimedCue {
  start: number;
  end?: number;
}

export interface TimedLyricLine {
  time: number;
  synced: boolean;
  cues: TimedCue[];
}

export function fillProgress(start: number, end: number, currentTime: number): number {
  if (!Number.isFinite(end) || end <= start) return currentTime >= start ? 1 : 0;
  return Math.min(1, Math.max(0, (currentTime - start) / (end - start)));
}

// Resolves every cue's end time once so per-frame progress is O(1).
export function resolveCueEnds(lines: TimedLyricLine[], duration: number): number[][] {
  const nextSynced: number[] = new Array(lines.length);
  let upcoming = duration;
  for (let i = lines.length - 1; i >= 0; i--) {
    nextSynced[i] = upcoming;
    if (lines[i].synced) upcoming = lines[i].time;
  }
  return lines.map((line, li) =>
    line.cues.map((cue, ci) => cue.end ?? line.cues[ci + 1]?.start ?? nextSynced[li]),
  );
}

export function cuePlaybackProgress(
  lines: TimedLyricLine[],
  lineIndex: number,
  cueIndex: number,
  currentTime: number,
  duration: number,
): number {
  const line = lines[lineIndex];
  const cue = line?.cues[cueIndex];
  if (!cue || !line.synced) return 0;
  const end = resolveCueEnds(lines.slice(lineIndex), duration)[0][cueIndex];
  return fillProgress(cue.start, end, currentTime);
}
