// Indeks obiektow wszystkich polaczonych serwerow dla wyszukiwarki (Ctrl+T).
// Modulowy (przetrwa zamkniecie palety), kluczem jest runtime connectionId — po
// rozlaczeniu wpis znika. Bazy indeksowane po kolei (for...of: jedno polaczenie
// metadanych MSSQL), kazda jednym zapytaniem `get_object_index`.

import { getDatabases, getObjectIndex } from "../api/tauri";
import { formatError, normalizeError } from "./errors";
import { onDatabaseRenamed } from "./databaseEvents";
import type { ObjectInfo } from "../types/database";

export interface ConnectionIndex {
  /** null = lista baz jeszcze sie laduje */
  databases: string[] | null;
  objects: Map<string, ObjectInfo[]>;
  /** baza → komunikat bledu */
  failed: Map<string, string>;
  /** blad juz przy liscie baz */
  error: string | null;
  crawling: boolean;
}

const indexes = new Map<string, ConnectionIndex>();
const listeners = new Set<() => void>();
let version = 0;
let notifyScheduled = false;

/** Powiadomienia zbijane do jednej klatki — przy wielu malych bazach nie przeliczamy listy co zapytanie. */
function notify() {
  if (notifyScheduled) return;
  notifyScheduled = true;
  requestAnimationFrame(() => {
    notifyScheduled = false;
    version++;
    listeners.forEach((l) => l());
  });
}

export function subscribeObjectIndex(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function objectIndexVersion(): number {
  return version;
}

export function getConnectionIndex(connectionId: string): ConnectionIndex | undefined {
  return indexes.get(connectionId);
}

/**
 * Indeksuje polaczenia, ktorych jeszcze nie ma w indeksie (albo wszystkie przy `force`).
 * `priority` = baza indeksowana jako pierwsza (np. baza aktywnej karty).
 * Wpisy polaczen spoza `connectionIds` (rozlaczone) sa usuwane.
 */
export function ensureObjectIndex(
  connectionIds: string[],
  priority: Map<string, string | undefined>,
  force = false
): void {
  const active = new Set(connectionIds);
  for (const id of [...indexes.keys()]) {
    if (!active.has(id)) indexes.delete(id);
  }
  for (const id of connectionIds) {
    const existing = indexes.get(id);
    if (existing && !force) continue;
    const idx: ConnectionIndex = {
      databases: null,
      objects: new Map(),
      failed: new Map(),
      error: null,
      crawling: true,
    };
    indexes.set(id, idx);
    void crawl(id, idx, priority.get(id));
  }
  notify();
}

/**
 * Po zmianie nazwy bazy: wpisy przechodza pod nowa nazwe (bez ponownego indeksowania).
 * W trakcie indeksowania lista baz jest juz nieaktualna — wpis polaczenia jest odrzucany
 * (nastepne otwarcie palety zindeksuje je od nowa).
 */
onDatabaseRenamed(({ connectionId, from, to }) => renameIndexedDatabase(connectionId, from, to));

export function renameIndexedDatabase(connectionId: string, from: string, to: string): void {
  const idx = indexes.get(connectionId);
  if (!idx) return;
  if (idx.crawling || !idx.databases) {
    indexes.delete(connectionId);
  } else {
    idx.databases = idx.databases.map((d) => (d === from ? to : d));
    for (const map of [idx.objects, idx.failed] as Map<string, unknown>[]) {
      if (!map.has(from)) continue;
      map.set(to, map.get(from));
      map.delete(from);
    }
  }
  notify();
}

async function crawl(connectionId: string, idx: ConnectionIndex, priorityDb: string | undefined) {
  // Odswiezenie albo rozlaczenie podmienia/usuwa wpis — stary crawl konczy sie po cichu
  const current = () => indexes.get(connectionId) === idx;
  try {
    const dbs = await getDatabases(connectionId);
    if (!current()) return;
    idx.databases = dbs;
    notify();
    const ordered = priorityDb && dbs.includes(priorityDb)
      ? [priorityDb, ...dbs.filter((d) => d !== priorityDb)]
      : dbs;
    for (const db of ordered) {
      if (!current()) return;
      try {
        const objects = await getObjectIndex(connectionId, db);
        if (!current()) return;
        idx.objects.set(db, objects);
      } catch (e) {
        if (!current()) return;
        idx.failed.set(db, formatError(normalizeError(e, "Failed to index database")));
      }
      notify();
    }
  } catch (e) {
    if (current()) idx.error = formatError(normalizeError(e, "Failed to load databases"));
  } finally {
    idx.crawling = false;
    if (current()) notify();
  }
}
