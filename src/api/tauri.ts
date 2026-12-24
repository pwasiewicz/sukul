import { invoke } from "@tauri-apps/api/core";
import { trackQueryProgress } from "../utils/queryProgress";
import type {
  Workspace,
  MultiQueryResult,
  EndTransactionResult,
  TxStatus,
  ExplainResult,
  TableInfo,
  TableChildKind,
  TableDetails,
  RoutineInfo,
  ObjectInfo,
  SavedConnectionConfig,
  ForeignKeyInfo,
  TableColumns,
  ColumnMeta,
  DatabaseEngine,
  RestoreServerInfo,
  DirListing,
  BackupSet,
  BackupFile,
  RestoreOptions,
  TargetInfo,
  SecurityFolder,
  PrincipalItem,
  PrincipalRef,
  PrincipalEditor,
  Principal,
  DumpSetup,
  DumpServer,
  DumpStats,
  DumpToolChoice,
  DumpOptions,
  DumpResult,
  ActivitySnapshot,
  EndSessionMode,
  EndSessionOutcome,
  ServerSession,
  SessionQuery,
} from "../types/database";
import { getMaxRows } from "../utils/querySettings";

export async function loadWorkspace(): Promise<Workspace> {
  return invoke<Workspace>("load_workspace");
}

export async function saveWorkspace(workspace: Workspace): Promise<void> {
  await invoke("save_workspace", { workspace });
}

export async function testConnection(
  engine: SavedConnectionConfig["engine"],
  connectionString: string,
  sshTunnel: SavedConnectionConfig["ssh_tunnel"] | null
): Promise<void> {
  await invoke("test_connection", { engine, connectionString, sshTunnel });
}

export async function connect(
  engine: SavedConnectionConfig["engine"],
  connectionString: string,
  sshTunnel: SavedConnectionConfig["ssh_tunnel"] | null
): Promise<string> {
  return invoke<string>("connect", { engine, connectionString, sshTunnel });
}

export async function disconnect(connectionId: string): Promise<void> {
  await invoke("disconnect", { connectionId });
}

export async function executeQuery(
  connectionId: string,
  queryId: string,
  sql: string,
  database: string | null
): Promise<MultiQueryResult> {
  // Czas i wiersze na zywo (pasek statusu, panel wynikow) — `queryId` = id karty
  return trackQueryProgress(queryId, (runId) =>
    invoke<MultiQueryResult>("execute_query", {
      connectionId,
      queryId,
      sql,
      database,
      maxRows: getMaxRows(),
      runId,
    })
  );
}

/** Zamyka dedykowana sesje DB karty (wolane przy zamknieciu karty). */
export async function closeQuerySession(connectionId: string, queryId: string): Promise<void> {
  await invoke("close_query_session", { connectionId, queryId });
}

/** COMMIT / ROLLBACK otwartej transakcji w sesji karty; zwraca stan po operacji. */
export async function endTransaction(
  connectionId: string,
  queryId: string,
  commit: boolean
): Promise<EndTransactionResult> {
  return invoke<EndTransactionResult>("end_transaction", { connectionId, queryId, commit });
}

/** Biezacy stan transakcji sesji karty (np. po bledzie polaczenia); null = nieznany. */
export async function getTransactionStatus(connectionId: string, queryId: string): Promise<TxStatus | null> {
  return invoke<TxStatus | null>("get_transaction_status", { connectionId, queryId });
}

export async function cancelQuery(connectionId: string, queryId: string): Promise<void> {
  await invoke("cancel_query", { connectionId, queryId });
}

/** `tabId` — karta, w ktorej trwa EXPLAIN (czas na zywo; plan idzie z puli, nie z sesji karty). */
export async function explainQuery(
  connectionId: string,
  tabId: string,
  sql: string,
  database: string | null
): Promise<ExplainResult> {
  return trackQueryProgress(tabId, () => invoke<ExplainResult>("explain_query", { connectionId, sql, database }));
}

export async function getDatabases(connectionId: string): Promise<string[]> {
  return invoke<string[]>("get_databases", { connectionId });
}

/** `force` = tryb wylaczny: najpierw zamyka wszystkie polaczenia do bazy. */
export async function dropDatabase(connectionId: string, database: string, force: boolean): Promise<void> {
  return invoke<void>("drop_database", { connectionId, database, force });
}

export async function renameDatabase(connectionId: string, database: string, newName: string): Promise<void> {
  return invoke<void>("rename_database", { connectionId, database, newName });
}

// Security: konta i role

export async function securityList(connectionId: string, folder: SecurityFolder): Promise<PrincipalItem[]> {
  return invoke<PrincipalItem[]>("security_list", { connectionId, folder });
}

export async function securityLoad(connectionId: string, target: PrincipalRef): Promise<PrincipalEditor> {
  return invoke<PrincipalEditor>("security_load", { connectionId, target });
}

/** Skrypt zmian `original` → `desired`. Haslo nie jest wysylane: `passwordSet` = maska w skrypcie. */
export async function securityScript(
  original: Principal | null,
  desired: Principal,
  passwordSet: boolean
): Promise<string> {
  return invoke<string>("security_script", { original, desired, passwordSet });
}

/**
 * Zmiany `original` → `desired`. `original` = stan z okna: serwer odmawia, gdy obiekt
 * zmienil sie w miedzyczasie. `password` = nowe haslo (null = bez zmian).
 */
export async function securityApply(
  connectionId: string,
  original: Principal | null,
  desired: Principal,
  password: string | null
): Promise<void> {
  await invoke("security_apply", { connectionId, original, desired, password });
}

export async function securityDrop(connectionId: string, target: PrincipalRef): Promise<void> {
  await invoke("security_drop", { connectionId, target });
}

export async function securityScriptObject(
  connectionId: string,
  target: PrincipalRef,
  action: "create" | "drop"
): Promise<string> {
  return invoke<string>("security_script_object", { connectionId, target, action });
}

// Restore z .bak (tylko SQL Server). Sciezki sa sciezkami na serwerze.

export async function restoreServerInfo(connectionId: string): Promise<RestoreServerInfo> {
  return invoke<RestoreServerInfo>("restore_server_info", { connectionId });
}

/** Jeden poziom katalogu; `allFiles = false` = tylko katalogi i pliki backupu (filtr na serwerze). */
export async function restoreListDir(connectionId: string, path: string, allFiles: boolean): Promise<DirListing> {
  return invoke<DirListing>("restore_list_dir", { connectionId, path, allFiles });
}

export async function restoreReadHeaders(connectionId: string, backupPath: string): Promise<BackupSet[]> {
  return invoke<BackupSet[]>("restore_read_headers", { connectionId, backupPath });
}

export async function restoreReadFiles(connectionId: string, backupPath: string, position: number): Promise<BackupFile[]> {
  return invoke<BackupFile[]>("restore_read_files", { connectionId, backupPath, position });
}

/** Czy baza istnieje (wg serwera, takze systemowe) i jej pliki. */
export async function restoreTargetInfo(connectionId: string, database: string): Promise<TargetInfo> {
  return invoke<TargetInfo>("restore_target_info", { connectionId, database });
}

export async function buildRestoreScript(options: RestoreOptions): Promise<string> {
  return invoke<string>("build_restore_script", { options });
}

/** Postep: zdarzenie `restore-progress`; przerwanie: `cancelQuery(connectionId, restoreId)`. */
export async function restoreDatabase(connectionId: string, restoreId: string, options: RestoreOptions): Promise<void> {
  await invoke("restore_database", { connectionId, restoreId, options });
}

// Backup do pliku lokalnego narzedziem zewnetrznym (pg_dump, mysqldump). Silnik wg polaczenia.

/**
 * Serwer + narzedzia z ocena zgodnosci: wykryte (cache backendu, `rescan` = skan od nowa)
 * i wskazane wczesniej recznie (`customPaths` — nieistniejace sa pomijane).
 */
export async function dumpSetup(
  connectionId: string,
  database: string,
  customPaths: string[],
  rescan = false
): Promise<DumpSetup> {
  return invoke<DumpSetup>("dump_setup", { connectionId, database, customPaths, rescan });
}

/** Liczba tabel i rozmiar bazy — osobno, bo bywa wolne (nie blokuje okna). */
export async function dumpStats(connectionId: string, database: string): Promise<DumpStats> {
  return invoke<DumpStats>("dump_stats", { connectionId, database });
}

/** Sprawdza wskazany plik (czy to narzedzie silnika, wersja) wzgledem serwera z `dumpSetup`. */
export async function dumpProbe(connectionId: string, path: string, server: DumpServer): Promise<DumpToolChoice> {
  return invoke<DumpToolChoice>("dump_probe", { connectionId, path, server });
}

/** Kod bledu `dumpDatabase`: plik istnieje, a `overwrite` nie bylo potwierdzone. */
export const DUMP_OUTPUT_EXISTS = "output_exists";

/** Postep: zdarzenie `dump-progress`; przerwanie: `cancelDump(dumpId)` (dziala od pierwszej chwili). */
export async function dumpDatabase(
  connectionId: string,
  dumpId: string,
  database: string,
  toolPath: string,
  outputPath: string,
  overwrite: boolean,
  options: DumpOptions
): Promise<DumpResult> {
  return invoke<DumpResult>("dump_database", {
    connectionId,
    dumpId,
    database,
    toolPath,
    outputPath,
    overwrite,
    options,
  });
}

export async function cancelDump(dumpId: string): Promise<void> {
  await invoke("cancel_dump", { dumpId });
}

export async function getSchemas(connectionId: string, database: string): Promise<string[]> {
  return invoke<string[]>("get_schemas", { connectionId, database });
}

export async function getTables(
  connectionId: string,
  database: string,
  schema: string
): Promise<TableInfo[]> {
  return invoke<TableInfo[]>("get_tables", { connectionId, database, schema });
}

/** Kolumny, klucze, ograniczenia, indeksy i triggery tabeli/widoku (drzewo obiektow). */
export async function getTableDetails(
  connectionId: string,
  database: string,
  schema: string,
  table: string
): Promise<TableDetails> {
  return invoke<TableDetails>("get_table_details", { connectionId, database, schema, table });
}

export async function getRoutines(
  connectionId: string,
  database: string,
  schema: string
): Promise<RoutineInfo[]> {
  return invoke<RoutineInfo[]>("get_routines", { connectionId, database, schema });
}

/** Tabele, widoki i procedury calej bazy jednym zapytaniem (wyszukiwarka Ctrl+T). */
export async function getObjectIndex(connectionId: string, database: string): Promise<ObjectInfo[]> {
  return invoke<ObjectInfo[]>("get_object_index", { connectionId, database });
}

/** Kolumny wszystkich tabel schematu jednym zapytaniem (autouzupelnianie). */
export async function getSchemaColumns(
  connectionId: string,
  database: string,
  schema: string
): Promise<TableColumns[]> {
  return invoke<TableColumns[]>("get_schema_columns", { connectionId, database, schema });
}

export async function getForeignKeys(
  connectionId: string,
  database: string,
  schema: string
): Promise<ForeignKeyInfo[]> {
  return invoke<ForeignKeyInfo[]>("get_foreign_keys", { connectionId, database, schema });
}

export async function getRoutineDefinition(
  connectionId: string,
  database: string,
  schema: string,
  routineName: string
): Promise<string> {
  return invoke<string>("get_routine_definition", { connectionId, database, schema, routineName });
}

export type ScriptAction = "create" | "drop" | "drop_create" | "select" | "insert" | "update" | "delete";

/** "Script as" dla tabeli/widoku (SQL generowany w Rust). */
export async function scriptObject(
  connectionId: string,
  database: string,
  schema: string,
  name: string,
  isView: boolean,
  action: ScriptAction
): Promise<string> {
  return invoke<string>("script_object", { connectionId, database, schema, name, isView, action });
}

export type ChildScriptAction = "create" | "drop" | "drop_create";

/** Script as dla klucza/ograniczenia/indeksu/triggera — z aktualnego katalogu serwera. */
export async function scriptTableChild(
  connectionId: string,
  database: string,
  schema: string,
  table: string,
  kind: TableChildKind,
  name: string,
  action: ChildScriptAction
): Promise<string> {
  return invoke<string>("script_table_child", { connectionId, database, schema, table, kind, name, action });
}

export async function buildSelectQuery(
  connectionId: string,
  schema: string,
  table: string,
  limit: number
): Promise<string> {
  return invoke<string>("build_select_query", { connectionId, schema, table, limit });
}

export async function writeFile(path: string, content: string): Promise<void> {
  await invoke("write_file", { path, content });
}

/** Zapis duzej tresci jako surowe bajty (bez JSON-a w IPC). Sciezka w naglowku. */
export async function writeFileRaw(path: string, content: string | Uint8Array): Promise<void> {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  await invoke("write_file_raw", bytes, { headers: { path: encodeURIComponent(path) } });
}

export async function readFileRaw(path: string): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>("read_file_raw", { path });
}

export async function fileSize(path: string): Promise<number> {
  return invoke<number>("file_size", { path });
}

export async function importDbeaver(dataSourcesPath: string): Promise<SavedConnectionConfig[]> {
  return invoke<SavedConnectionConfig[]>("import_dbeaver", { dataSourcesPath });
}

export async function generateInsertSql(
  engine: DatabaseEngine,
  table: string,
  columns: ColumnMeta[],
  rows: unknown[][]
): Promise<string> {
  return invoke<string>("generate_insert_sql", { engine, table, columns, rows });
}

export async function exportXlsx(path: string, columns: ColumnMeta[], rows: unknown[][]): Promise<void> {
  await invoke("export_xlsx", { path, columns, rows });
}

// Monitor aktywnosci serwera

export async function serverActivity(connectionId: string): Promise<ActivitySnapshot> {
  return invoke<ActivitySnapshot>("server_activity", { connectionId });
}

type SessionTarget = Pick<ServerSession, "id" | "stamp">;

const target = (s: SessionTarget) => ({ id: s.id, stamp: s.stamp });

export async function sessionQuery(connectionId: string, session: SessionTarget): Promise<SessionQuery> {
  return invoke<SessionQuery>("session_query", { connectionId, target: target(session) });
}

export async function endServerSession(
  connectionId: string,
  session: SessionTarget,
  mode: EndSessionMode
): Promise<EndSessionOutcome> {
  return invoke<EndSessionOutcome>("end_server_session", { connectionId, target: target(session), mode });
}

/** Okno monitora zamkniete — backend zwalnia polaczenie monitora (MSSQL). */
export async function closeServerActivity(connectionId: string): Promise<void> {
  await invoke("close_server_activity", { connectionId });
}
