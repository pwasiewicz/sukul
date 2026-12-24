// Monitor aktywnosci: lancuchy blokad, filtr, sortowanie i formatowanie — bez Reacta.

import type { ServerSession, SessionState } from "../types/database";

/** Ile znakow zapytania niesie migawka (db/activity.rs `LIST_QUERY_CHARS`). */
export const LIST_QUERY_CHARS = 2048;

/** Kod bledu z backendu: sesji juz nie ma (db/activity.rs `SESSION_ENDED`). */
export const SESSION_ENDED = "session_ended";

/** Klucz sesji odporny na ponowne uzycie id (PID/SPID) przez nowa sesje. */
export function sessionKey(s: Pick<ServerSession, "id" | "stamp">): string {
  return `${s.id}|${s.stamp}`;
}

function sameSession(a: ServerSession, b: ServerSession): boolean {
  for (const k of Object.keys(b) as (keyof ServerSession)[]) {
    if (k === "blocked_by") {
      if (a.blocked_by.length !== b.blocked_by.length || a.blocked_by.some((x, i) => x !== b.blocked_by[i])) return false;
    } else if (a[k] !== b[k]) return false;
  }
  return true;
}

/**
 * Nowa migawka z obiektami poprzedniej tam, gdzie sesja sie nie zmienila — wiersze `memo`
 * renderuja sie tylko dla zmienionych sesji (bezczynne zwykle zmieniaja tylko czas).
 */
export function reuseUnchanged(prev: ServerSession[], next: ServerSession[]): ServerSession[] {
  if (prev.length === 0) return next;
  const byKey = new Map(prev.map((s) => [sessionKey(s), s]));
  return next.map((s) => {
    const old = byKey.get(sessionKey(s));
    return old && sameSession(old, s) ? old : s;
  });
}

export interface BlockingInfo {
  /** Sesje czekajace bezposrednio na te sesje. */
  blocks: number[];
  /** Wszystkie sesje w lancuchu pod ta sesja (bezposrednio i posrednio). */
  blockedTotal: number;
  /** Blokuje innych, sama nie czeka na nikogo (poczatek lancucha). */
  head: boolean;
}

/**
 * Graf blokad z `blocked_by`. Cykl (zakleszczenie, zanim serwer je rozwiaze) nie ma
 * poczatku — kazda sesja w nim czeka, wiec nikt nie jest `head`, ale liczniki sa skonczone.
 */
export function analyzeBlocking(sessions: ServerSession[]): Map<number, BlockingInfo> {
  const blocks = new Map<number, number[]>();
  for (const s of sessions) {
    for (const b of s.blocked_by) {
      if (b === s.id) continue;
      const list = blocks.get(b);
      if (list) {
        if (!list.includes(s.id)) list.push(s.id);
      } else blocks.set(b, [s.id]);
    }
  }
  // Czeka takze ten, kogo blokujacy jest niewidoczny (brak uprawnien) — to nie poczatek lancucha
  const waiting = new Set(sessions.filter((s) => s.blocked_by.some((b) => b !== s.id)).map((s) => s.id));

  const out = new Map<number, BlockingInfo>();
  for (const [id, direct] of blocks) {
    const seen = new Set<number>([id]);
    const stack = [...direct];
    while (stack.length) {
      const next = stack.pop()!;
      if (seen.has(next)) continue;
      seen.add(next);
      stack.push(...(blocks.get(next) ?? []));
    }
    out.set(id, { blocks: [...direct].sort((a, b) => a - b), blockedTotal: seen.size - 1, head: !waiting.has(id) });
  }
  return out;
}

export type ActivityScope = "all" | "active" | "transaction" | "blocking";

export interface ActivityFilter {
  scope: ActivityScope;
  text: string;
  showSystem: boolean;
}

const IN_TRANSACTION: SessionState[] = ["idle_in_transaction", "aborted_transaction"];

export function inScope(s: ServerSession, scope: ActivityScope, blocking: Map<number, BlockingInfo>): boolean {
  switch (scope) {
    case "all":
      return true;
    case "active":
      return s.state === "active";
    case "transaction":
      return IN_TRANSACTION.includes(s.state) || (s.state === "active" && s.transaction_ms !== null);
    case "blocking":
      return s.blocked_by.length > 0 || blocking.has(s.id);
  }
}

/** Sesje tla tylko na zyczenie; uczestnik lancucha blokad widoczny zawsze. */
export function filterSessions(
  sessions: ServerSession[],
  filter: ActivityFilter,
  blocking: Map<number, BlockingInfo>
): ServerSession[] {
  const terms = filter.text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return sessions.filter((s) => {
    if (!filter.showSystem && s.state === "background" && !blocking.has(s.id) && s.blocked_by.length === 0) return false;
    if (!inScope(s, filter.scope, blocking)) return false;
    if (terms.length === 0) return true;
    const hay = [String(s.id), s.user, s.database, s.application, s.client, s.state_label, s.wait, s.query]
      .filter(Boolean)
      .join("\n")
      .toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

export function countByScope(
  sessions: ServerSession[],
  showSystem: boolean,
  blocking: Map<number, BlockingInfo>
): Record<ActivityScope, number> {
  const visible = filterSessions(sessions, { scope: "all", text: "", showSystem }, blocking);
  return {
    all: visible.length,
    active: visible.filter((s) => inScope(s, "active", blocking)).length,
    transaction: visible.filter((s) => inScope(s, "transaction", blocking)).length,
    blocking: visible.filter((s) => inScope(s, "blocking", blocking)).length,
  };
}

export type SortKey =
  | "priority"
  | "id"
  | "user"
  | "database"
  | "application"
  | "client"
  | "state"
  | "state_ms"
  | "transaction_ms"
  | "wait"
  | "blocked_by"
  | "cpu_ms"
  | "reads"
  | "query";

export interface SortSpec {
  key: SortKey;
  desc: boolean;
}

/** Waznosc stanu: najpierw to, co moze wymagac reakcji. */
function stateRank(s: ServerSession, blocking: Map<number, BlockingInfo>): number {
  if (blocking.get(s.id)?.head) return 0;
  if (s.blocked_by.length > 0) return 1;
  switch (s.state) {
    case "active":
      return 2;
    case "aborted_transaction":
    case "idle_in_transaction":
      return 3;
    case "idle":
      return 5;
    case "background":
      return 6;
    default:
      return 4;
  }
}

function compareNullable<T>(a: T | null | undefined, b: T | null | undefined, cmp: (x: T, y: T) => number): number {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  return cmp(a, b);
}

const text = (x: string, y: string) => x.localeCompare(y, undefined, { sensitivity: "base", numeric: true });
const num = (x: number, y: number) => x - y;

/**
 * "priority": lancuchy blokad (najwiekszy na gorze), aktywne, w transakcji, reszta;
 * w grupie najdluzej trwajace pierwsze. Puste wartosci zawsze na koncu.
 */
export function sortSessions(
  sessions: ServerSession[],
  sort: SortSpec,
  blocking: Map<number, BlockingInfo>
): ServerSession[] {
  const dir = sort.desc ? -1 : 1;
  const byKey = (a: ServerSession, b: ServerSession): number => {
    switch (sort.key) {
      case "priority": {
        const r = stateRank(a, blocking) - stateRank(b, blocking);
        if (r !== 0) return r;
        const chain = (blocking.get(b.id)?.blockedTotal ?? 0) - (blocking.get(a.id)?.blockedTotal ?? 0);
        if (chain !== 0) return chain;
        return compareNullable(b.state_ms, a.state_ms, num);
      }
      case "id":
        return dir * (a.id - b.id);
      case "state":
        return dir * (stateRank(a, blocking) - stateRank(b, blocking)) || text(a.state_label, b.state_label);
      case "blocked_by":
        return compareNullable(a.blocked_by[0], b.blocked_by[0], (x, y) => dir * num(x, y));
      case "state_ms":
      case "transaction_ms":
      case "cpu_ms":
      case "reads":
        return compareNullable(a[sort.key], b[sort.key], (x, y) => dir * num(x, y));
      default:
        return compareNullable(a[sort.key], b[sort.key], (x, y) => dir * text(x, y));
    }
  };
  return [...sessions].sort((a, b) => byKey(a, b) || a.id - b.id);
}

/** Czas trwania: "850 ms", "12.4 s", "4m 05s", "2h 14m", "3d 4h". */
export function formatAge(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "";
  const v = Math.max(0, ms);
  if (v < 1000) return `${Math.round(v)} ms`;
  if (v < 10_000) return `${(Math.floor(v / 100) / 10).toFixed(1)} s`;
  const s = Math.floor(v / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** Duze liczniki skrotem: 1 234 → "1.2K", 3 400 000 → "3.4M". */
export function formatCount(n: number | null | undefined): string {
  if (n == null) return "";
  if (Math.abs(n) < 10_000) return n.toLocaleString("en-US");
  const units = [
    [1e9, "G"],
    [1e6, "M"],
    [1e3, "K"],
  ] as const;
  for (const [div, unit] of units) {
    if (Math.abs(n) >= div) return `${(n / div).toFixed(1).replace(/\.0$/, "")}${unit}`;
  }
  return String(n);
}

/** Zapytanie w jednej linii do siatki. Przyciecie przed spłaszczeniem — regex nie przechodzi
 *  calego tekstu (do kilku KB na wiersz przy kazdym renderze). */
export function oneLine(sql: string | null, max = 300): string {
  if (!sql) return "";
  // Wystarczajaco duzo, zeby po zwinieciu bialych znakow zostalo `max` znakow tresci
  const head = sql.length > max * 4 ? sql.slice(0, max * 4) : sql;
  const flat = head.replace(/\s+/g, " ").trim();
  return flat.length > max || head.length < sql.length ? `${flat.slice(0, max)}…` : flat;
}

export interface QueryScriptOptions {
  /** Pelny tekst (moze byc dluzszy niz `session.query` z migawki). */
  text: string;
  /** Tekst nadal przyciety (serwer albo limit pelnego odczytu). */
  truncated: boolean;
  production: boolean;
  capturedAt: Date;
}

/**
 * Zapytanie sesji do nowej karty: naglowek z pochodzeniem; na polaczeniu produkcyjnym tresc
 * zakomentowana — cudzy DML nie wykona sie od jednego F5.
 */
export function sessionQueryScript(s: ServerSession, opts: QueryScriptOptions): string {
  const who = [s.user, s.database, s.application].filter(Boolean).join(" · ");
  const header = [
    `-- Session ${s.id}${who ? ` · ${who}` : ""}`,
    `-- Captured ${opts.capturedAt.toLocaleString()} from the activity monitor`,
  ];
  if (opts.truncated) header.push("-- NOTE: the query text is incomplete (truncated)");
  if (!opts.production) return `${header.join("\n")}\n\n${opts.text}`;
  header.push("-- PRODUCTION connection: the query is commented out — uncomment to run it");
  const body = opts.text
    .split(/\r?\n/)
    .map((line) => `-- ${line}`)
    .join("\n");
  return `${header.join("\n")}\n\n${body}`;
}

// Ustawienia okna (localStorage)

export const REFRESH_INTERVALS = [0, 2000, 5000, 10000, 30000] as const;

export interface ActivityPrefs {
  intervalMs: number;
  showSystem: boolean;
}

const PREFS_KEY = "sukul-activity-prefs";
const DEFAULT_PREFS: ActivityPrefs = { intervalMs: 5000, showSystem: false };

export function loadActivityPrefs(): ActivityPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "null") as Partial<ActivityPrefs> | null;
    if (!raw) return DEFAULT_PREFS;
    const intervalMs = (REFRESH_INTERVALS as readonly number[]).includes(raw.intervalMs ?? -1)
      ? raw.intervalMs!
      : DEFAULT_PREFS.intervalMs;
    return { intervalMs, showSystem: raw.showSystem === true };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function saveActivityPrefs(prefs: ActivityPrefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // brak miejsca / tryb prywatny — ustawienia tylko na czas sesji
  }
}
