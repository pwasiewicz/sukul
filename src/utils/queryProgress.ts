import { listen } from "@tauri-apps/api/event";
import { useSyncExternalStore } from "react";

/** Nazwa zdarzenia z postepem — ta sama co `QUERY_PROGRESS_EVENT` w `db/progress.rs`. */
const QUERY_PROGRESS_EVENT = "query-progress";

/** Postep zapytania karty: start (zegar w UI) i wiersze odebrane z serwera. */
export interface QueryProgress {
  /** Uruchomienie — zdarzenia innych uruchomien tej karty sa pomijane */
  runId: number;
  /** `Date.now()` przy starcie */
  startedAt: number;
  rows: number;
}

interface QueryProgressEvent {
  query_id: string;
  run_id: number;
  rows: number;
}

const running = new Map<string, QueryProgress>();
const subscribers = new Set<() => void>();
let listening = false;
let lastRunId = 0;

function notify() {
  for (const fn of subscribers) fn();
}

function ensureListener() {
  if (listening) return;
  listening = true;
  // Jeden nasluch na cala aplikacje, na stale. Zdarzenie przyjete tylko dla biezacego
  // uruchomienia karty — spoznione albo z rownoleglego uruchomienia sa pomijane.
  void listen<QueryProgressEvent>(QUERY_PROGRESS_EVENT, ({ payload }) => {
    const p = running.get(payload.query_id);
    if (!p || p.runId !== payload.run_id || p.rows === payload.rows) return;
    running.set(payload.query_id, { ...p, rows: payload.rows });
    notify();
  }).catch(() => {
    listening = false;
  });
}

/** Czy w karcie trwa zapytanie (takze EXPLAIN) — blokuje drugie uruchomienie w tej samej karcie. */
export function isQueryRunning(tabId: string): boolean {
  return running.has(tabId);
}

/**
 * Oznacza zapytanie karty `tabId` jako trwajace na czas `start(runId)`; `runId` trzeba
 * przekazac do backendu (wraca w zdarzeniach postepu). Nowy start tej samej karty zastepuje
 * poprzedni wpis; konczy go tylko jego wlasne uruchomienie.
 */
export async function trackQueryProgress<T>(
  tabId: string,
  start: (runId: number) => Promise<T>
): Promise<T> {
  ensureListener();
  const runId = ++lastRunId;
  running.set(tabId, { runId, startedAt: Date.now(), rows: 0 });
  notify();
  try {
    return await start(runId);
  } finally {
    if (running.get(tabId)?.runId === runId) {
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
export function getQueryProgress(tabId: string | undefined): QueryProgress | undefined {
  return tabId ? running.get(tabId) : undefined;
}

/** `getQueryProgress` z re-renderem przy zmianie. */
export function useQueryProgress(tabId: string | undefined): QueryProgress | undefined {
  return useSyncExternalStore(subscribe, () => getQueryProgress(tabId));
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
