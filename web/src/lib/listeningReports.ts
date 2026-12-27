// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { useAuth } from "../api";
import { notifyListeningRecorded } from "./listeningRevision";

const prefix = "edgesonic:pending-play:";
const sending = new Set<string>();
interface Report { owner: string; id: string; time: string; playId: string }

export function reportListening(id: string) {
  const { username, hasPerm } = useAuth();
  if (!id || !username.value || !hasPerm("edit_annotations")) return;
  const report = { owner: username.value, id, time: String(Date.now()), playId: crypto.randomUUID() };
  try {
    sessionStorage.setItem(prefix + report.playId, JSON.stringify(report));
  } catch {
    // Storage quota must not prevent a live submission.
  }
  void send(report);
}

export async function resumeListeningReports() {
  for (const key of Object.keys(sessionStorage).filter(key => key.startsWith(prefix))) {
    try {
      const report = JSON.parse(sessionStorage.getItem(key)!) as Report;
      if (!report.id || key !== prefix + report.playId || !(Date.now() - Number(report.time) < 86400000)) {
        sessionStorage.removeItem(key);
        continue;
      }
      await send(report);
    } catch {
      sessionStorage.removeItem(key);
    }
  }
}

export function discardListeningReports() {
  for (const key of Object.keys(sessionStorage)) if (key.startsWith(prefix)) sessionStorage.removeItem(key);
}

async function send({ owner, id, time, playId }: Report) {
  if (sending.has(playId)) return;
  const { restUrl, hasPerm, username } = useAuth();
  const key = prefix + playId;
  sending.add(playId);
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt && !sessionStorage.getItem(key)) return;
      if (username.value !== owner || localStorage.getItem("edgesonic_user") !== owner || !hasPerm("edit_annotations")) {
        sessionStorage.removeItem(key);
        return;
      }
      if (!navigator.onLine) return;
      try {
        const response = await fetch(restUrl("scrobble", { id, time, playId, submission: "true" }), {
          credentials: "same-origin", keepalive: true, signal: AbortSignal.timeout(15000),
        });
        if (response.ok) {
          const xml = await response.text();
          sessionStorage.removeItem(key);
          if (username.value === owner && /<subsonic-response\b[^>]*\bstatus=["']ok["']/i.test(xml) && !/<error\b/i.test(xml))
            notifyListeningRecorded();
          return;
        }
        if (response.status < 500 && response.status !== 408 && response.status !== 429) {
          sessionStorage.removeItem(key);
          return;
        }
      } catch {
        // Retain unacknowledged plays for the next connection in this tab.
      }
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, (attempt + 1) * 1000));
    }
  } finally {
    sending.delete(playId);
  }
}
