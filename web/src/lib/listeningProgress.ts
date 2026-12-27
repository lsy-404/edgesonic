export interface ListeningProgressUpdate {
  currentTime: number;
  duration: number;
  playing: boolean;
}

export function listeningReportId(track: { id: string; libraryId?: string; streamUrl?: string }): string {
  if (track.libraryId) return track.libraryId;
  return !track.streamUrl && !track.id.startsWith("file:") ? track.id : "";
}

export class ListeningProgress {
  private lastTime: number | null = null;
  private lastWallTime: number | null = null;
  private listened = 0;
  private reported = false;

  snapshot() {
    return { listened: this.listened, reported: this.reported };
  }

  restore({ listened, reported }: { listened: number; reported: boolean }) {
    if (Number.isFinite(listened) && listened >= 0) this.listened = listened;
    this.reported = reported === true;
  }

  reset() {
    this.lastTime = null;
    this.lastWallTime = null;
    this.listened = 0;
    this.reported = false;
  }

  anchor(currentTime: number) {
    this.lastTime = Number.isFinite(currentTime) && currentTime >= 0 ? currentTime : null;
    this.lastWallTime = performance.now();
  }

  update({ currentTime, duration, playing }: ListeningProgressUpdate): boolean {
    if (!Number.isFinite(currentTime) || currentTime < 0) return false;
    const previous = this.lastTime;
    const previousWallTime = this.lastWallTime;
    const now = performance.now();
    this.lastTime = currentTime;
    this.lastWallTime = now;

    if (playing && previous !== null) {
      const elapsed = currentTime - previous;
      if (elapsed > 0 && (elapsed <= 5 || (previousWallTime !== null && elapsed <= (now - previousWallTime) / 1000 + 1))) this.listened += elapsed;
    }

    if (this.reported || !Number.isFinite(duration) || duration <= 0) return false;
    const threshold = Math.min(240, duration / 2);
    if (this.listened < threshold) return false;
    this.reported = true;
    return true;
  }
}
