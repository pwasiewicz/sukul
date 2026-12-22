import { listen } from "@tauri-apps/api/event";
import { useSyncExternalStore } from "react";

/** Postep zapytania karty: start (zegar w UI) i wiersze odebrane z serwera (`query-progress`). */
export interface QueryProgress {
  /** `Date.now()` przy starcie */
  startedAt: number;
  rows: number;
}

interface QueryProgressEvent {
  query_id: string;
  rows: number;
}

const running = new Map<string, QueryProgress>();
const subscribers = new Set<() => void>();
let listening = false;

function notify() {
  for (const fn of subscribers) fn();
}

function ensureListener() {
  if (listening) return;
  listening = true;
  // Jeden nasluch na cala aplikacje, na stale; zdarzenia kart bez wpisu (spoznione) pomijane
  void listen<QueryProgressEvent>("query-progress", ({ payload }) => {
    const p = running.get(payload.query_id);
    if (!p || p.rows === payload.rows) return;
    running.set(payload.query_id, { ...p, rows: payload.rows });
    notify();
  }).catch(() => {
    listening = false;
  });
}

/**
 * Oznacza zapytanie karty `tabId` jako trwajace na czas `promise`. Nowy start tej samej
 * karty zastepuje poprzedni wpis; konczy go tylko ostatni (starszy nie skasuje nowszego).
 */
export async function trackQueryProgress<T>(tabId: string, promise: Promise<T>): Promise<T> {
  ensureListener();
  const entry: QueryProgress = { startedAt: Date.now(), rows: 0 };
  running.set(tabId, entry);
  notify();
  try {
    return await promise;
  } finally {
    if (running.get(tabId)?.startedAt === entry.startedAt) {
      running.delete(tabId);
      notify();
    }
  }
}

function subscribe(fn: () => void) {
  subscribers.add(fn);
  return () => subscribers.delete(fn);
}

/** Postep zapytania karty albo `undefined`, gdy nic w niej nie trwa. */
export function useQueryProgress(tabId: string | undefined): QueryProgress | undefined {
  return useSyncExternalStore(subscribe, () => (tabId ? running.get(tabId) : undefined));
}

/** Czas trwania na zywo: `0.4 s`, `12.3 s`, `1:05`, `1:02:03`. */
export function formatElapsed(ms: number): string {
  const ms0 = Math.max(0, ms);
  if (ms0 < 60_000) return `${(Math.floor(ms0 / 100) / 10).toFixed(1)} s`;
  const total = Math.floor(ms0 / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}
