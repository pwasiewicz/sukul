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

export type TreeNodeType = "folder" | "server" | "database" | "schema" | "category" | "table" | "view" | "routine" | "column";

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
  };
}
