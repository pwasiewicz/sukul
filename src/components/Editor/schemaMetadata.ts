// Metadane do autouzupelniania: cache modulowy per (runtime connectionId, baza), wspolny dla
// wszystkich kart i przetrwa przelaczanie kart. Bez importu Monaco — AppLayout/drzewo moga
// uniewazniac cache bez wciagania edytora do chunku startowego.
import type { ColumnInfo, ForeignKeyInfo, RoutineInfo } from "../../types/database";
import {
  getDatabases,
  getForeignKeys,
  getRoutines,
  getSchemaColumns,
  getSchemas,
  getTables,
} from "../../api/tauri";

export interface CachedTable {
  name: string;
  schema: string;
  columns: ColumnInfo[];
}

export interface SchemaCache {
  /** key = "schema.table" (lowercase) */
  tables: Map<string, CachedTable>;
  schemas: string[];
  foreignKeys: ForeignKeyInfo[];
  routines: (RoutineInfo & { schema: string })[];
  /** Rosnie przy kazdej zmianie (cache jest wypelniany w miejscu) — klucz pochodnych struktur. */
  version: number;
}

export const emptySchemaCache = (): SchemaCache => ({
  tables: new Map(),
  schemas: [],
  foreignKeys: [],
  routines: [],
  version: 0,
});

const schemaCaches = new Map<string, SchemaCache>();
const databaseLists = new Map<string, Promise<string[]>>();
/** Ladowanie per polaczenie po kolei — MSSQL ma jedno polaczenie metadanych (mutex). */
const queues = new Map<string, Promise<void>>();

const cacheKey = (connectionId: string, database: string) => `${connectionId}|${database}`;

/** Lista baz polaczenia (cache; blad nie jest zapamietywany). */
export function getDatabaseList(connectionId: string): Promise<string[]> {
  let p = databaseLists.get(connectionId);
  if (!p) {
    const created = getDatabases(connectionId);
    databaseLists.set(connectionId, created);
    created.catch(() => {
      if (databaseLists.get(connectionId) === created) databaseLists.delete(connectionId);
    });
    p = created;
  }
  return p;
}

/** Cache metadanych bazy; przy pierwszym uzyciu startuje ladowanie w tle (podpowiedzi dzialaja juz w trakcie). */
export function getSchemaCache(connectionId: string, database: string): SchemaCache {
  const key = cacheKey(connectionId, database);
  let cache = schemaCaches.get(key);
  if (!cache) {
    const created = emptySchemaCache();
    cache = created;
    schemaCaches.set(key, created);
    const isCurrent = () => schemaCaches.get(key) === created;
    const prev = queues.get(connectionId) ?? Promise.resolve();
    const next = prev.then(() => loadSchemaMetadata(connectionId, database, created, isCurrent));
    queues.set(connectionId, next);
    void next.finally(() => {
      if (queues.get(connectionId) === next) queues.delete(connectionId);
    });
  }
  return cache;
}

/** Odswiezenie (drzewo → Refresh): baza albo cale polaczenie (z lista baz). */
export function invalidateSchemaCache(connectionId: string, database?: string) {
  if (database !== undefined) {
    schemaCaches.delete(cacheKey(connectionId, database));
    return;
  }
  databaseLists.delete(connectionId);
  for (const key of [...schemaCaches.keys()]) {
    if (key.startsWith(`${connectionId}|`)) schemaCaches.delete(key);
  }
}

type DatabaseRenameListener = (connectionId: string, from: string, to: string) => void;
const renameListeners = new Set<DatabaseRenameListener>();

/** Edytor slucha zmian nazw baz: lista baz w selektorze i wybrana baza karty. */
export function subscribeDatabaseRenames(listener: DatabaseRenameListener): () => void {
  renameListeners.add(listener);
  return () => {
    renameListeners.delete(listener);
  };
}

/** Po zmianie nazwy bazy: lista baz polaczenia i metadane tej bazy od nowa (inne bazy zostaja). */
export function databaseRenamed(connectionId: string, from: string, to: string) {
  databaseLists.delete(connectionId);
  schemaCaches.delete(cacheKey(connectionId, from));
  renameListeners.forEach((l) => l(connectionId, from, to));
}

/** Usuwa cache rozlaczonych polaczen (runtime id po ponownym polaczeniu jest nowe). */
export function pruneSchemaCaches(activeConnectionIds: Set<string>) {
  for (const key of [...schemaCaches.keys()]) {
    if (!activeConnectionIds.has(key.slice(0, key.indexOf("|")))) schemaCaches.delete(key);
  }
  for (const id of [...databaseLists.keys()]) {
    if (!activeConnectionIds.has(id)) databaseLists.delete(id);
  }
}

/** Na schemat: tabele, kolumny (jednym zapytaniem), klucze obce, funkcje. */
async function loadSchemaMetadata(
  connectionId: string,
  database: string,
  cache: SchemaCache,
  isCurrent: () => boolean
): Promise<void> {
  try {
    const schemas = await getSchemas(connectionId, database);
    if (!isCurrent()) return;
    cache.schemas = schemas;
    cache.version++;
    // Sekwencyjnie — rownolegle Promise.all zablokowaloby execute_query na MSSQL (jeden mutex)
    for (const schema of schemas) {
      const tables = await getTables(connectionId, database, schema);
      if (!isCurrent()) return;
      for (const t of tables) {
        cache.tables.set(`${schema}.${t.name}`.toLowerCase(), { name: t.name, schema, columns: [] });
      }
      cache.version++;
      const columns = await getSchemaColumns(connectionId, database, schema);
      if (!isCurrent()) return;
      for (const { table, columns: cols } of columns) {
        const entry = cache.tables.get(`${schema}.${table}`.toLowerCase());
        if (entry) entry.columns = cols;
      }
      cache.version++;
      try {
        const fks = await getForeignKeys(connectionId, database, schema);
        cache.foreignKeys.push(...fks);
        const routines = await getRoutines(connectionId, database, schema);
        cache.routines.push(...routines.map((r) => ({ ...r, schema })));
        cache.version++;
      } catch {
        // Brak uprawnien do katalogu — podpowiedzi bez FK/funkcji
      }
      if (!isCurrent()) return;
    }
  } catch (e) {
    console.error("Autocomplete metadata:", e);
    // Polaczenie padlo — niepelny cache nie zostaje na stale, nastepne uzycie sprobuje ponownie
    if (isCurrent()) schemaCaches.delete(cacheKey(connectionId, database));
  }
}
