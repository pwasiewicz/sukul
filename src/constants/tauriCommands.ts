export const TAURI_COMMANDS = {
  loadWorkspace: {
    logPrefix: "load_workspace",
    errorMessage: "Failed to load workspace",
  },
  saveWorkspace: {
    logPrefix: "save_workspace",
    errorMessage: "Failed to save workspace",
  },
  testConnection: {
    logPrefix: "test_connection",
    errorMessage: "Connection failed",
  },
  connect: {
    logPrefix: "connect",
    errorMessage: "Failed to connect",
  },
  disconnect: {
    logPrefix: "disconnect",
    errorMessage: "Failed to disconnect",
  },
  executeQuery: {
    logPrefix: "execute_query",
    errorMessage: "Query failed",
  },
  cancelQuery: {
    logPrefix: "cancel_query",
    errorMessage: "Failed to cancel query",
  },
  closeQuerySession: {
    logPrefix: "close_query_session",
    errorMessage: "Failed to close query session",
  },
  endTransaction: {
    logPrefix: "end_transaction",
    errorMessage: "Failed to end transaction",
  },
  getTransactionStatus: {
    logPrefix: "get_transaction_status",
    errorMessage: "Failed to read transaction status",
  },
  explainQuery: {
    logPrefix: "explain_query",
    errorMessage: "Failed to generate execution plan",
  },
  getDatabases: {
    logPrefix: "get_databases",
    errorMessage: "Failed to load databases",
  },
  getSchemas: {
    logPrefix: "get_schemas",
    errorMessage: "Failed to load schemas",
  },
  getTables: {
    logPrefix: "get_tables",
    errorMessage: "Failed to load tables",
  },
  getTableDetails: {
    logPrefix: "get_table_details",
    errorMessage: "Failed to load table details",
  },
  getObjectIndex: {
    logPrefix: "get_object_index",
    errorMessage: "Failed to index database objects",
  },
  getRoutines: {
    logPrefix: "get_routines",
    errorMessage: "Failed to load routines",
  },
  getRoutineDefinition: {
    logPrefix: "get_routine_definition",
    errorMessage: "Failed to load routine definition",
  },
  buildSelectQuery: {
    logPrefix: "build_select_query",
    errorMessage: "Failed to build query",
  },
  fileSize: {
    logPrefix: "file_size",
    errorMessage: "Failed to read file info",
  },
  readFileRaw: {
    logPrefix: "read_file_raw",
    errorMessage: "Failed to read file",
  },
  writeFile: {
    logPrefix: "write_file",
    errorMessage: "Failed to write file",
  },
  scriptObject: {
    logPrefix: "script_object",
    errorMessage: "Failed to generate script",
  },
  scriptTableChild: {
    logPrefix: "script_table_child",
    errorMessage: "Failed to generate script",
  },
  dropDatabase: {
    logPrefix: "drop_database",
    errorMessage: "Failed to drop database",
  },
  renameDatabase: {
    logPrefix: "rename_database",
    errorMessage: "Failed to rename database",
  },
  getSchemaColumns: {
    logPrefix: "get_schema_columns",
    errorMessage: "Failed to load columns",
  },
  getForeignKeys: {
    logPrefix: "get_foreign_keys",
    errorMessage: "Failed to load foreign keys",
  },
  generateInsertSql: {
    logPrefix: "generate_insert_sql",
    errorMessage: "Failed to generate INSERT statements",
  },
  exportXlsx: {
    logPrefix: "export_xlsx",
    errorMessage: "Failed to export XLSX",
  },
  securityList: {
    logPrefix: "security_list",
    errorMessage: "Failed to load accounts",
  },
  securityLoad: {
    logPrefix: "security_load",
    errorMessage: "Failed to load properties",
  },
  securityScript: {
    logPrefix: "security_script",
    errorMessage: "Failed to generate script",
  },
  securityApply: {
    logPrefix: "security_apply",
    errorMessage: "Failed to apply changes",
  },
  securityDrop: {
    logPrefix: "security_drop",
    errorMessage: "Failed to drop",
  },
  securityScriptObject: {
    logPrefix: "security_script_object",
    errorMessage: "Failed to generate script",
  },
  serverActivity: {
    logPrefix: "server_activity",
    errorMessage: "Failed to read server activity",
  },
  sessionQuery: {
    logPrefix: "session_query",
    errorMessage: "Failed to read the session's query",
  },
  endServerSession: {
    logPrefix: "end_server_session",
    errorMessage: "Failed to end the session",
  },
  importDbeaver: {
    logPrefix: "import_dbeaver",
    errorMessage: "Failed to import from DBeaver",
  },
} as const;

export type TauriCommandKey = keyof typeof TAURI_COMMANDS;

export type TauriCommandConfig = (typeof TAURI_COMMANDS)[TauriCommandKey];
