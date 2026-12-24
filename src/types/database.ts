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
  /** Stan transakcji sesji karty po wykonaniu; null = nieznany */
  transaction?: TxStatus | null;
}

/** Stan transakcji sesji karty: idle = autocommit, active = otwarta, failed = po bledzie (tylko ROLLBACK) */
export type TxStatus = "idle" | "active" | "failed";

/** Co sie stalo przy COMMIT/ROLLBACK: done = wykonano; no_transaction = nie bylo czego konczyc (nic nie
 *  wyslano — po Stop/zerwaniu serwer juz wycofal zmiany); refused = COMMIT przerwanej transakcji odrzucony;
 *  failed = blad serwera (stan po nim w `status`) */
export type TxOutcome = "done" | "no_transaction" | "refused" | "failed";

/** Wynik COMMIT/ROLLBACK: stan po operacji takze przy bledzie serwera (np. odroczony FK przy COMMIT) */
export interface EndTransactionResult {
  outcome: TxOutcome;
  status: TxStatus;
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
  /** Stan transakcji sesji karty — wazny tylko dla polaczenia `connectionId` (po rozlaczeniu sesji nie ma) */
  tx?: { status: TxStatus; connectionId: string };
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
  | "child"
  /** Folder kont/rol pod Security (ladowany leniwie) — `meta.security` */
  | "security"
  /** Login, uzytkownik albo rola — `meta.security` + `meta.principal` */
  | "principal";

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
    /** Folder Security (folder i jego wpisy) */
    security?: SecurityFolder;
    principal?: PrincipalItem;
    /** Id folderu Security wpisu (do przeladowania po zmianie) */
    parentId?: string;
    /** Kategoria bez licznika dzieci (Security) */
    hideCount?: boolean;
  };
}

// Security: konta i role (folder Security w drzewie, okno wlasciwosci)

/** Folder pod Security; foldery bazy (SQL Server) niosa baze. */
export type SecurityFolder =
  | { kind: "logins" }
  | { kind: "server_roles" }
  | { kind: "db_users"; database: string }
  | { kind: "db_roles"; database: string }
  | { kind: "login_roles" }
  | { kind: "group_roles" }
  | { kind: "users" }
  | { kind: "roles" };

export type SecurityFolderKind = SecurityFolder["kind"];

export interface PrincipalItem {
  name: string;
  /** MySQL: host konta ("" = rola MariaDB) */
  host: string | null;
  detail: string | null;
  disabled: boolean;
  /** Stala rola / konto systemowe: bez zmiany nazwy i DROP */
  builtin: boolean;
}

/** `name = null` = nowy obiekt w folderze */
export interface PrincipalRef {
  folder: SecurityFolder;
  name: string | null;
  /** MySQL: host konta */
  host: string | null;
}

export interface MssqlMapping {
  database: string;
  user: string;
  default_schema: string | null;
  roles: string[];
}

export type MssqlLoginType = "sql" | "windows" | "windows_group" | "other";

/** Haslo nie jest czescia stanu (nie da sie go odczytac) — osobny parametr Apply. */
export interface MssqlLogin {
  kind: "mssql_login";
  name: string;
  login_type: MssqlLoginType;
  must_change: boolean;
  check_policy: boolean;
  check_expiration: boolean;
  default_database: string;
  enabled: boolean;
  server_roles: string[];
  mappings: MssqlMapping[];
}

export interface MssqlRole {
  kind: "mssql_server_role" | "mssql_db_role";
  name: string;
  database: string | null;
  builtin: boolean;
  owner: string | null;
  members: string[];
}

export type MssqlUserType = "login" | "without_login" | "other";

export interface MssqlDbUser {
  kind: "mssql_db_user";
  database: string;
  name: string;
  user_type: MssqlUserType;
  login: string | null;
  default_schema: string | null;
  roles: string[];
  builtin: boolean;
}

export interface PgMembership {
  role: string;
  admin: boolean;
}

export interface PgDatabaseAccess {
  database: string;
  connect: boolean;
  create: boolean;
  temporary: boolean;
}

export interface PgRole {
  kind: "pg_role";
  name: string;
  can_login: boolean;
  superuser: boolean;
  create_db: boolean;
  create_role: boolean;
  inherit: boolean;
  replication: boolean;
  bypass_rls: boolean;
  /** -1 = bez limitu */
  connection_limit: number;
  valid_until: string | null;
  member_of: PgMembership[];
  databases: PgDatabaseAccess[];
  builtin: boolean;
}

export interface MysqlRoleRef {
  name: string;
  host: string;
}

export interface MysqlSchemaAccess {
  /** Nazwa bazy; przy `pattern` — wzorzec dokladnie jak w katalogu */
  database: string;
  /** Wpis z `_`/`%` jako wzorcem (pasuje do wielu baz) */
  pattern: boolean;
  privileges: string[];
}

export interface MysqlAccount {
  kind: "mysql_account";
  name: string;
  host: string;
  plugin: string | null;
  locked: boolean;
  is_role: boolean;
  mariadb: boolean;
  global_privileges: string[];
  grant_option: boolean;
  roles: MysqlRoleRef[];
  schemas: MysqlSchemaAccess[];
}

export type Principal = MssqlLogin | MssqlRole | MssqlDbUser | PgRole | MysqlAccount;

/** Listy wyboru w oknie — wg rodzaju obiektu (`kind` jak w `Principal`). */
export type SecurityOptions =
  | {
      kind: "mssql_login";
      server_roles: string[];
      databases: string[];
      mapping_databases: { database: string; roles: string[] }[];
    }
  | { kind: "mssql_server_role"; members: string[] }
  | { kind: "mssql_db_user"; roles: string[]; logins: string[]; schemas: string[] }
  | { kind: "mssql_db_role"; members: string[]; owners: string[] }
  | { kind: "pg_role"; roles: string[]; databases: string[] }
  | {
      kind: "mysql_account";
      databases: string[];
      roles: MysqlRoleRef[];
      global_privileges: string[];
      schema_privileges: string[];
      supports_roles: boolean;
    };

/** Opcje dla danego rodzaju obiektu. */
export type OptionsFor<K extends Principal["kind"]> = Extract<SecurityOptions, { kind: K }>;

export interface PrincipalEditor {
  principal: Principal;
  options: SecurityOptions;
  is_new: boolean;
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

// Backup bazy do pliku lokalnego narzedziem zewnetrznym (pg_dump, mysqldump / mariadb-dump)

export interface Version {
  major: number;
  minor: number;
  patch: number;
}

export type DumpFlavor = "PostgreSQL" | "MySQL" | "MariaDB";

/** Serwer zrzucanej bazy (lekki odczyt, przed kazdym backupem). */
export interface DumpServer {
  flavor: DumpFlavor;
  version: Version;
  version_label: string;
}

/** Statystyki bazy (osobne wywolanie — moze byc wolne). */
export interface DumpStats {
  /** Tabele z danymi do zrzutu (przyblizenie — postep "N z M"). */
  data_tables: number;
  database_size: number;
}

export interface DumpToolChoice {
  path: string;
  flavor: DumpFlavor;
  version: Version;
  version_label: string;
  /** Ocena wzgledem serwera; `incompatible` = uruchomienie zablokowane. */
  compat: { level: "ok" | "warning" | "incompatible"; message: string | null };
}

export interface DumpSetup {
  server: DumpServer;
  tool_name: string;
  tools: DumpToolChoice[];
  install_hint: string;
}

export type DumpContent = "all" | "schema_only" | "data_only";
export type PgDumpFormat = "custom" | "directory" | "plain" | "tar";
export type PgCompression = "default" | "none" | "gzip" | "lz4" | "zstd";

export interface PgDumpOptions {
  engine: "postgres";
  format: PgDumpFormat;
  content: DumpContent;
  no_owner: boolean;
  no_privileges: boolean;
  /** Tylko plain: DROP ... IF EXISTS przed CREATE. */
  clean: boolean;
  /** Tylko plain: CREATE DATABASE + \connect. */
  create: boolean;
  /** Tylko custom/directory; lz4/zstd — pg_dump 16+. */
  compression: PgCompression;
  /** Tylko directory: rownolegle watki (1 = bez). */
  jobs: number;
}

export interface MysqlDumpOptions {
  engine: "mysql";
  content: DumpContent;
  routines: boolean;
  events: boolean;
  single_transaction: boolean;
  /** CREATE DATABASE + USE na poczatku pliku. */
  create_database: boolean;
  /** Kompresja ruchu klient-serwer (wolne lacze, tunel). */
  compress: boolean;
}

export type DumpOptions = PgDumpOptions | MysqlDumpOptions;

export interface DumpProgressEvent {
  dump_id: string;
  tables_done: number;
  current_table: string | null;
  bytes: number;
}

export interface DumpResult {
  path: string;
  bytes: number;
  tables: number;
  elapsed_ms: number;
  warnings: string[];
}

// Monitor aktywnosci serwera (db/activity.rs)

/** monitor = polaczenie tej migawki, tab = karta edytora, app = inne polaczenie aplikacji (pula metadanych). */
export type SessionOrigin = "other" | "monitor" | "tab" | "app";

export type SessionState =
  | "active"
  | "idle"
  | "idle_in_transaction"
  | "aborted_transaction"
  | "background"
  | "other";

export interface ServerSession {
  /** PID (PG), SPID (MSSQL), id polaczenia (MySQL). */
  id: number;
  /** Znacznik tozsamosci (nieprzezroczysty) — konczenie sesji sprawdza, ze to wciaz ta sama sesja. */
  stamp: string;
  origin: SessionOrigin;
  state: SessionState;
  state_label: string;
  user: string | null;
  database: string | null;
  client: string | null;
  application: string | null;
  wait: string | null;
  blocked_by: number[];
  /** Poczatek zapytania (pelny tekst: `sessionQuery`, gdy `query_truncated`). */
  query: string | null;
  query_truncated: boolean;
  /** Aktywna: czas zapytania; bezczynna: czas bezczynnosci. */
  state_ms: number | null;
  transaction_ms: number | null;
  connected_ms: number | null;
  cpu_ms: number | null;
  reads: number | null;
  writes: number | null;
}

export interface ActivitySnapshot {
  sessions: ServerSession[];
  notes: string[];
  can_cancel_query: boolean;
}

export type EndSessionMode = "cancel_query" | "terminate";

export interface EndSessionOutcome {
  /** Karty edytora, ktorych sesja to byla (stan transakcji do odswiezenia). */
  tabs: string[];
}

export interface SessionQuery {
  text: string | null;
  truncated: boolean;
}
