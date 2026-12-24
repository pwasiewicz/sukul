// Odczyt migawek aktywnosci: pierwszy od razu, potem co `intervalMs` PO zakonczeniu
// poprzedniego (bez nakladania sie). Niezmienione sesje zachowuja obiekty z poprzedniej
// migawki (`reuseUnchanged`) — wiersze memo renderuja sie tylko dla zmian.

import { useCallback, useEffect, useRef, useState } from "react";
import { closeServerActivity, serverActivity } from "../../../api/tauri";
import type { ActivitySnapshot, ServerSession } from "../../../types/database";
import { reuseUnchanged } from "../../../utils/activity";
import { formatError, normalizeError } from "../../../utils/errors";

export function useActivitySnapshot(
  connectionId: string,
  intervalMs: number,
  /** Nowa migawka (juz z zachowanymi obiektami) — np. aktualizacja wybranej sesji. */
  onSnapshot: (snapshot: ActivitySnapshot) => void
) {
  const [snapshot, setSnapshot] = useState<ActivitySnapshot | null>(null);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const inFlightRef = useRef(false);
  const aliveRef = useRef(true);
  const sessionsRef = useRef<ServerSession[]>([]);
  const onSnapshotRef = useRef(onSnapshot);
  onSnapshotRef.current = onSnapshot;

  // Zamkniecie okna: backend zwalnia polaczenie monitora
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      closeServerActivity(connectionId).catch((e) => console.warn("close_server_activity failed:", e));
    };
  }, [connectionId]);

  const refresh = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setLoading(true);
    try {
      const snap = await serverActivity(connectionId);
      if (!aliveRef.current) return;
      const sessions = reuseUnchanged(sessionsRef.current, snap.sessions);
      sessionsRef.current = sessions;
      const next = { ...snap, sessions };
      setSnapshot(next);
      setUpdatedAt(new Date());
      setError(null);
      onSnapshotRef.current(next);
    } catch (e) {
      if (aliveRef.current) setError(formatError(normalizeError(e, "Failed to read server activity")));
    } finally {
      inFlightRef.current = false;
      if (aliveRef.current) setLoading(false);
    }
  }, [connectionId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!intervalMs) return;
    let stopped = false;
    let timer = 0;
    const schedule = () => {
      timer = window.setTimeout(async () => {
        await refresh();
        if (!stopped) schedule();
      }, intervalMs);
    };
    schedule();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [intervalMs, refresh]);

  return { snapshot, updatedAt, error, loading, refresh };
}
