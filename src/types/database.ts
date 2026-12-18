export interface ColumnMeta {
  name: string;
  data_type: string;
}

export interface QueryResult {
  columns: ColumnMeta[];
  rows: (string | number | boolean | null | object)[][];
  row_count: number;
  execution_time_ms: number;
  /** Wynik uciety do limitu wierszy z ustawien - serwer mial wiecej. */
  truncated?: boolean;
}

export interface MultiQueryResult {
  results: QueryResult[];
  total_execution_time_ms: number;
  /** Zakladka Messages w kolejnosci nadejscia: PRINT/NOTICE, ostrzezenia, bledy, "(N rows affected)" */
  messages?: QueryMessage[];
  /** Blad serwera, na ktorym skonczylo sie wykonanie — wyniki sprzed niego sa w `results` */
  error?: DbError | null;
}

export type QueryMessageKind = "info" | "warning" | "error" | "rows";

export interface QueryMessage {
  kind: QueryMessageKind;
  /** Naglowek silnika: "Msg 208, Level 16, State 1, Line 3", "NOTICE", "Warning 1265" */
  prefix?: string;
  text: string;
  /** Linia (od 1) w wyslanym SQL */
  line?: number;
  /** Frontend: linia w edytorze karty (wyslany fragment nie musi zaczynac sie w 1. linii) */
  editorLine?: number;
}

export interface TableInfo {
  name: string;
  table_type: string;
}

export interface ColumnInfo {
  name: string;
  data_type: string;
  is_nullable: boolean;
  is_primary_key: boolean;
  ordinal_position: number;
}

/** Kolumna w drzewie obiektow. */
export interface TreeColumn {
  name: string;
  /** Typ z rozmiarem, np. nvarchar(50) */
  data_type: string;
  is_nullable: boolean;
  is_primary_key: boolean;
  is_foreign_key: boolean;
  is_generated: boolean;
}

export type TableChildKind = "pk" | "unique" | "fk" | "check" | "default" | "exclude" | "index" | "trigger";

/** Klucz, ograniczenie, indeks albo trigger tabeli. Skrypty: `scriptTableChild` (Rust). */
export interface TableChild {
  name: string;
  kind: TableChildKind;
  disabled: boolean;
  /** Klucz/indeks: kolumny (z " DESC"); FK: kolumny lokalne; DEFAULT: kolumna */
  columns: string[];
  /** Indeks: kolumny INCLUDE */
  included: string[];
  /** FK: tabela docelowa "schema.tabela" */
  references: string | null;
  /** Indeks: rodzaj/metoda (btree, clustered...) */
  index_type: string | null;
  is_primary: boolean;
  is_unique: boolean;
  /** CHECK/EXCLUDE/DEFAULT: wyrazenie; indeks: warunek WHERE */
  expression: string | null;
  /** Trigger: BEFORE / AFTER / INSTEAD OF */
  timing: string | null;
  events: string[];
  /** Trigger PG FOR EACH STATEMENT */
  per_statement: boolean;
}

export interface TableDetails {
  columns: TreeColumn[];
  keys: TableChild[];
  constraints: TableChild[];
  indexes: TableChild[];
  triggers: TableChild[];
}

/** Obiekt bazy w indeksie wyszukiwarki (Ctrl+T). */
export interface ObjectInfo {
  schema: string;
  name: string;
  kind: "table" | "view" | "function" | "procedure";
}

export interface TableColumns {
  table: string;
  columns: ColumnInfo[];
}

export interface ForeignKeyInfo {
  name: string;
  schema: string;
  table: string;
  columns: string[];
  ref_schema: string;
  ref_table: string;
  ref_columns: string[];
}

export type DatabaseEngine = "postgres" | "mssql" | "mysql";

export interface SshTunnelConfig {
  ssh_host: string;
  ssh_port: number;
  ssh_username: string;
  auth_method:
    | { type: "Password"; password: string }
    | { type: "KeyFile"; key_path: string; passphrase?: string };
}

export interface ConnectionConfig {
  id: string;
  engine: DatabaseEngine;
  connection_string: string;
  display_name: string;
}

// Workspace persistence types

export interface SavedConnectionConfig {
  engine: DatabaseEngine;
  connection_string: string;
  display_name: string;
  ssh_tunnel?: SshTunnelConfig;
  /** Nazwa koloru z palety (utils/connectionColors.ts), np. "red" dla produkcji. */
  color?: string;
}

export interface WorkspaceFolder {
  kind: "Folder";
  id: string;
  name: string;
  children: WorkspaceItem[];
  expanded: boolean;
}

export interface WorkspaceConnection {
  kind: "Connection";
  id: string;
  config: SavedConnectionConfig;
}

export type WorkspaceItem = WorkspaceFolder | WorkspaceConnection;

export interface Workspace {
  version: number;
  items: WorkspaceItem[];
}

// Error types

export interface DbError {
  message: string;
  code: string | null;
}

// Explain result

export interface ExplainResult {
  plan: string;
  execution_time_ms: number;
}

// Editor tab types

export interface EditorTab {
  id: string;
  workspaceId: string;
  title: string;
  filePath?: string;
  initialDatabase?: string;
  sqlContent: string;
  /** SQL ostatnio uruchomiony w karcie (do zgadniecia tabeli przy Copy as INSERT). */
  executedSql?: string;
  queryResults: QueryResult[] | null;
  queryError: DbError | null;
  queryMessages: QueryMessage[] | null;
  explainResult: ExplainResult | null;
  totalExecutionTimeMs: number;
  isExecuting: boolean;
  isLargeFile: boolean;
  useTextarea: boolean;
}

// Tree types

export interface RoutineInfo {
  name: string;
  routine_type: string;
  data_type: string | null;
}

export type TreeNodeType =
  | "folder"
  | "server"
  | "database"
  | "schema"
  | "category"
  | "table"
  | "view"
  | "routine"
  | "column"
  /** Klucz, ograniczenie, indeks albo trigger tabeli — `meta.child` */
  | "child";

export interface DbTreeNode {
  id: string;
  name: string;
  type: TreeNodeType;
  children?: DbTreeNode[];
  meta?: {
    connectionId?: string;
    workspaceId?: string;
    engine?: DatabaseEngine;
    database?: string;
    schema?: string;
    table?: string;
    dataType?: string;
    isPrimaryKey?: boolean;
    isConnected?: boolean;
    routineType?: string;
    color?: string;
    /** Dopisek wyszarzony za nazwa (typ kolumny, kolumny indeksu, zdarzenia triggera) */
    detail?: string;
    isForeignKey?: boolean;
    /** Klucz/ograniczenie/indeks/trigger tabeli */
    child?: TableChild;
  };
}

// Restore (SQL Server .bak)

export interface FsRoot {
  path: string;
  free_mb: number | null;
}

export interface RestoreServerInfo {
  /** "\\" (Windows) albo "/" (Linux) */
  separator: string;
  roots: FsRoot[];
  default_data_dir: string | null;
  default_log_dir: string | null;
  default_backup_dir: string | null;
  machine_name: string | null;
}

export interface FsEntry {
  name: string;
  is_dir: boolean;
  size: number | null;
  modified: string | null;
}

export interface DirListing {
  path: string;
  entries: FsEntry[];
  /** Rozmiary i daty plikow dostepne */
  detailed: boolean;
  /** Dlaczego bez rozmiarow/dat */
  details_unavailable: "subfolders" | "permissions" | null;
  dir_count: number;
  /** Pliki ukryte filtrem (nie-backupy) */
  hidden_files: number;
  truncated: boolean;
}

export interface TargetInfo {
  /** Baza istnieje na serwerze (takze systemowa) */
  exists: boolean;
  files: BackupFile[];
}

export interface BackupSet {
  position: number;
  /** 1 = pelny, 2 = log, 5 = roznicowy */
  backup_type: number;
  database_name: string | null;
  server_name: string | null;
  backup_name: string | null;
  start_date: string | null;
  finish_date: string | null;
  size: number | null;
  compressed_size: number | null;
  software_version: string | null;
  recovery_model: string | null;
  is_copy_only: boolean;
}

export interface BackupFile {
  logical_name: string;
  physical_name: string;
  /** D = dane, L = log, F = full-text, S = FILESTREAM */
  file_type: string;
  filegroup: string | null;
  size: number | null;
}

export interface RestoreOptions {
  backup_path: string;
  position: number;
  database: string;
  files: { logical_name: string; physical_name: string }[];
  replace: boolean;
  close_connections: boolean;
  recovery: boolean;
}

export interface RestoreProgressEvent {
  restore_id: string;
  percent: number;
  eta_ms: number | null;
}
