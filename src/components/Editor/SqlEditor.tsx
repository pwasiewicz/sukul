import { useRef, useState, useCallback, useEffect, memo, forwardRef, useImperativeHandle } from "react";
import Editor, { type OnMount } from "@monaco-editor/react";
import type { editor } from "monaco-editor";
import type * as monacoNs from "monaco-editor";
import type { ExplainResult, DbError, DatabaseEngine, ColumnInfo } from "../../types/database";
import type { TauriCommandKey } from "../../constants/tauriCommands";
import { normalizeError } from "../../utils/errors";
import { EngineBadge } from "../ui/EngineBadge";
import { ChevronDownIcon, ChevronRightIcon, DatabaseIcon } from "../ui/Icons";
import {
  executeQuery,
  explainQuery,
  getColumns,
  getDatabases,
  getSchemas,
  getTables,
} from "../../api/tauri";
import { useTauriCommand } from "../../hooks/useTauriCommand";
import { useTheme } from "../../hooks/useTheme";
import { registerCustomThemes } from "../../themes/monacoThemes";

export interface SqlEditorHandle {
  getContent: () => string;
  /** Podmienia tresc z zewnatrz (np. SELECT z drzewa) z zachowaniem historii undo */
  setContent?: (sql: string) => void;
  formatSql?: () => void;
  /** Uruchomienie z zewnatrz (pasek glowny) — to samo co Ctrl+Enter */
  execute?: () => void;
  explain?: () => void;
}

const SQL_DIALECT_MAP: Record<DatabaseEngine, string> = {
  postgres: "postgresql",
  mssql: "tsql",
  mysql: "mysql",
};

/** Formatuje caly dokument. sql-formatter ladowany leniwie (nie siedzi w bundlu startowym),
 *  zmiana przez executeEdits — Ctrl+Z cofa formatowanie (setValue czysci historie). */
async function formatEditorSql(ed: editor.ICodeEditor, engine: DatabaseEngine | undefined) {
  const model = ed.getModel();
  if (!model) return;
  try {
    const { format } = await import("sql-formatter");
    const formatted = format(model.getValue(), {
      language: (engine ? SQL_DIALECT_MAP[engine] : "sql") as "postgresql" | "tsql" | "mysql" | "sql",
      tabWidth: 2,
      keywordCase: "upper",
    });
    if (ed.getModel() !== model) return;
    ed.pushUndoStop();
    ed.executeEdits("format-sql", [{ range: model.getFullModelRange(), text: formatted }]);
    ed.pushUndoStop();
  } catch {
    // Nieparsowalny SQL — zostaw bez zmian
  }
}

const SQL_KEYWORDS = [
  "SELECT", "FROM", "WHERE", "AND", "OR", "NOT", "IN", "BETWEEN", "LIKE", "IS", "NULL",
  "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "CREATE", "ALTER", "DROP",
  "TABLE", "INDEX", "VIEW", "DATABASE", "SCHEMA", "COLUMN", "CONSTRAINT",
  "PRIMARY", "KEY", "FOREIGN", "REFERENCES", "UNIQUE", "CHECK", "DEFAULT",
  "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "CROSS", "ON",
  "GROUP", "BY", "ORDER", "HAVING", "LIMIT", "OFFSET", "TOP", "DISTINCT",
  "AS", "CASE", "WHEN", "THEN", "ELSE", "END", "CAST", "CONVERT",
  "COUNT", "SUM", "AVG", "MIN", "MAX", "EXISTS", "UNION", "ALL", "ANY",
  "ASC", "DESC", "NULLS", "FIRST", "LAST", "WITH", "RECURSIVE",
  "BEGIN", "COMMIT", "ROLLBACK", "TRANSACTION", "TRUNCATE", "EXPLAIN", "ANALYZE",
  "GRANT", "REVOKE", "EXEC", "EXECUTE", "DECLARE", "FETCH", "CURSOR",
  "COALESCE", "ISNULL", "IFNULL", "NVL", "OVER", "PARTITION", "ROW_NUMBER", "RANK",
  "DENSE_RANK", "LAG", "LEAD", "FIRST_VALUE", "LAST_VALUE",
];

const SQL_KEYWORDS_SET = new Set(SQL_KEYWORDS);

/** Extract table aliases from SQL: FROM/JOIN table [AS] alias */
function extractAliases(sql: string): Map<string, string> {
  const aliases = new Map<string, string>();
  const re = /\b(?:FROM|JOIN)\s+([\w]+(?:\.[\w]+)?)\s+(?:AS\s+)?([\w]+)/gi;
  let m;
  while ((m = re.exec(sql)) !== null) {
    const tableName = m[1];
    const alias = m[2];
    if (!SQL_KEYWORDS_SET.has(alias.toUpperCase())) {
      aliases.set(alias.toLowerCase(), tableName);
    }
  }
  return aliases;
}

interface CachedTable {
  name: string;
  schema: string;
  columns: ColumnInfo[];
}

interface SchemaCache {
  // key = "schema.table_name" (lowercase)
  tables: Map<string, CachedTable>;
  schemas: string[];
}

type RunFn = <T>(commandKey: TauriCommandKey, action: () => Promise<T>) => Promise<T>;

async function loadSchemaMetadata(
  connectionId: string,
  database: string,
  run: RunFn
): Promise<SchemaCache> {
  const cache: SchemaCache = { tables: new Map(), schemas: [] };
  try {
    const schemas = await run("getSchemas", () => getSchemas(connectionId, database));
    cache.schemas = schemas;
    // Sequential loading — MSSQL has no connection pool, so parallel Promise.all
    // would queue all commands on a single mutex and starve execute_query.
    for (const schema of schemas) {
      const tables = await run("getTables", () => getTables(connectionId, database, schema));
      for (const t of tables) {
        const columns = await run(
          "getColumns",
          () => getColumns(connectionId, database, schema, t.name)
        );
        const key = `${schema}.${t.name}`.toLowerCase();
        cache.tables.set(key, { name: t.name, schema, columns });
      }
    }
  } catch {
    // Connection lost or error — return whatever we have
  }
  return cache;
}

interface SqlEditorProps {
  queryId: string;
  value: string;
  onChange: (value: string) => void;
  connectionId: string | null;
  connectionName: string;
  onQueryResult: (result: import("../../types/database").MultiQueryResult | null) => void;
  onQueryError: (error: DbError | null) => void;
  onExecutingChange: (executing: boolean) => void;
  onExplainResult: (result: ExplainResult | null) => void;
  onRequestConnect: () => void;
  isLargeFile?: boolean;
  engine?: DatabaseEngine;
  initialDatabase?: string;
}

export const SqlEditor = memo(forwardRef<SqlEditorHandle, SqlEditorProps>(function SqlEditor({
  queryId,
  value,
  onChange,
  connectionId,
  connectionName,
  onQueryResult,
  onQueryError,
  onExecutingChange,
  onExplainResult,
  onRequestConnect,
  isLargeFile = false,
  engine,
  initialDatabase,
}, ref) {
  const { runSilent } = useTauriCommand();
  const { monacoTheme } = useTheme();
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  // Track value to distinguish external changes (tab switch) from user typing
  const prevValueRef = useRef(value);
  const executeRef = useRef<() => void>(() => {});
  const explainRef = useRef<() => void>(() => {});
  const engineRef = useRef(engine);
  engineRef.current = engine;

  useImperativeHandle(ref, () => ({
    getContent: () => editorRef.current?.getValue() ?? "",
    setContent: (sql: string) => {
      const ed = editorRef.current;
      const model = ed?.getModel();
      if (!ed || !model) return;
      prevValueRef.current = sql;
      ed.pushUndoStop();
      ed.executeEdits("set-content", [{ range: model.getFullModelRange(), text: sql }]);
      ed.pushUndoStop();
    },
    formatSql: isLargeFile ? undefined : () => {
      if (editorRef.current) void formatEditorSql(editorRef.current, engineRef.current);
    },
    execute: () => executeRef.current(),
    explain: () => explainRef.current(),
  }));

  const handleBeforeMount = useCallback((monaco: typeof monacoNs) => {
    monacoRef.current = monaco;
    registerCustomThemes(monaco);
  }, []);

  const handleMount: OnMount = useCallback((editor, monaco) => {
    editorRef.current = editor;
    monacoRef.current = monaco;
    editor.focus();

    editor.addAction({
      id: "execute-query",
      label: "Execute Query",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter],
      run: () => executeRef.current(),
    });

    if (!isLargeFile) {
      editor.addAction({
        id: "format-sql",
        label: "Format SQL",
        keybindings: [monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF],
        run: (ed) => formatEditorSql(ed, engineRef.current),
      });

      // Register CompletionItemProvider for SQL autocomplete
      completionDisposableRef.current?.dispose();
      completionDisposableRef.current = monaco.languages.registerCompletionItemProvider("sql", {
        triggerCharacters: [".", " "],
        provideCompletionItems: (model: monacoNs.editor.ITextModel, position: monacoNs.Position) => {
          // Only provide suggestions for this editor's model (provider is global on monaco.languages)
          if (editorRef.current && model !== editorRef.current.getModel()) {
            return { suggestions: [] };
          }

          const textUntilPosition = model.getValueInRange({
            startLineNumber: position.lineNumber,
            startColumn: 1,
            endLineNumber: position.lineNumber,
            endColumn: position.column,
          });
          const wordMatch = textUntilPosition.match(/[\w.]*$/);
          const wordLength = wordMatch?.[0]?.length ?? 0;
          const range = {
            startLineNumber: position.lineNumber,
            endLineNumber: position.lineNumber,
            startColumn: position.column - wordLength,
            endColumn: position.column,
          };

          const cache = schemaCacheRef.current;
          const suggestions: monacoNs.languages.CompletionItem[] = [];

          // Helper: find table by bare name or schema.name
          const findTable = (token: string): CachedTable | undefined => {
            const lower = token.toLowerCase();
            // Exact match "schema.table"
            const exact = cache.tables.get(lower);
            if (exact) return exact;
            // Bare table name — find first match
            for (const [, info] of cache.tables) {
              if (info.name.toLowerCase() === lower) return info;
            }
            return undefined;
          };

          // After a dot: could be schema.table or table.column
          const dotMatch = textUntilPosition.match(/([\w.]+)\.(\w*)$/);
          if (dotMatch) {
            const prefix = dotMatch[1];

            // schema.table. → columns
            const twoDotMatch = prefix.match(/^(\w+)\.(\w+)$/);
            if (twoDotMatch) {
              const key = `${twoDotMatch[1]}.${twoDotMatch[2]}`.toLowerCase();
              const cached = cache.tables.get(key);
              if (cached) {
                for (const col of cached.columns) {
                  suggestions.push({
                    label: col.name,
                    kind: monaco.languages.CompletionItemKind.Field,
                    detail: `${col.data_type}${col.is_primary_key ? " (PK)" : ""}${col.is_nullable ? " NULL" : ""}`,
                    insertText: col.name,
                    range,
                    sortText: String(col.ordinal_position).padStart(4, "0"),
                  });
                }
                return { suggestions };
              }
            }

            // table. → columns (bare table name lookup)
            const cachedByName = findTable(prefix);
            if (cachedByName) {
              for (const col of cachedByName.columns) {
                suggestions.push({
                  label: col.name,
                  kind: monaco.languages.CompletionItemKind.Field,
                  detail: `${col.data_type}${col.is_primary_key ? " (PK)" : ""}${col.is_nullable ? " NULL" : ""}`,
                  insertText: col.name,
                  range,
                  sortText: String(col.ordinal_position).padStart(4, "0"),
                });
              }
              return { suggestions };
            }

            // schema. → tables in that schema
            const schemaName = prefix.toLowerCase();
            if (cache.schemas.some((s) => s.toLowerCase() === schemaName)) {
              for (const [, info] of cache.tables) {
                if (info.schema.toLowerCase() === schemaName) {
                  suggestions.push({
                    label: info.name,
                    kind: monaco.languages.CompletionItemKind.Class,
                    detail: info.schema,
                    insertText: info.name,
                    range,
                  });
                }
              }
              return { suggestions };
            }

            // alias. → columns of aliased table (e.g. FROM users u → u.)
            const aliases = extractAliases(model.getValue());
            const aliasedTable = aliases.get(prefix.toLowerCase());
            if (aliasedTable) {
              const cachedByAlias = findTable(aliasedTable);
              if (cachedByAlias) {
                for (const col of cachedByAlias.columns) {
                  suggestions.push({
                    label: col.name,
                    kind: monaco.languages.CompletionItemKind.Field,
                    detail: `${col.data_type}${col.is_primary_key ? " (PK)" : ""}${col.is_nullable ? " NULL" : ""}`,
                    insertText: col.name,
                    range,
                    sortText: String(col.ordinal_position).padStart(4, "0"),
                  });
                }
                return { suggestions };
              }
            }
          }

          // After FROM/JOIN/INTO/UPDATE — suggest schema.table
          const afterFromJoin = /\b(?:FROM|JOIN|INTO|UPDATE)\s+[\w.]*$/i.test(textUntilPosition);
          if (afterFromJoin) {
            for (const [, info] of cache.tables) {
              const qualified = `${info.schema}.${info.name}`;
              suggestions.push({
                label: qualified,
                kind: monaco.languages.CompletionItemKind.Class,
                detail: info.schema,
                insertText: qualified,
                range,
              });
            }
            return { suggestions };
          }

          // Default: schema.tables + schemas + keywords
          for (const [, info] of cache.tables) {
            const qualified = `${info.schema}.${info.name}`;
            suggestions.push({
              label: qualified,
              kind: monaco.languages.CompletionItemKind.Class,
              detail: info.schema,
              insertText: qualified,
              range,
              sortText: "0_" + qualified,
            });
          }
          for (const schema of cache.schemas) {
            suggestions.push({
              label: schema,
              kind: monaco.languages.CompletionItemKind.Module,
              insertText: schema,
              range,
              sortText: "1_" + schema,
            });
          }
          for (const kw of SQL_KEYWORDS) {
            suggestions.push({
              label: kw,
              kind: monaco.languages.CompletionItemKind.Keyword,
              insertText: kw,
              range,
              sortText: "2_" + kw,
            });
          }
          return { suggestions };
        },
      });
    }
  }, [isLargeFile]);

  // --- Autocomplete: database selector + schema metadata loading ---
  const schemaCacheRef = useRef<SchemaCache>({ tables: new Map(), schemas: [] });
  const completionDisposableRef = useRef<monacoNs.IDisposable | null>(null);
  const monacoRef = useRef<typeof monacoNs | null>(null);

  const [databases, setDatabases] = useState<string[]>([]);
  const [selectedDb, setSelectedDb] = useState<string | null>(null);

  // Load database list when connectionId changes
  useEffect(() => {
    // Immediately clear stale cache from previous connection
    schemaCacheRef.current = { tables: new Map(), schemas: [] };

    if (!connectionId || isLargeFile) {
      setDatabases([]);
      setSelectedDb(null);
      return;
    }
    let cancelled = false;
    runSilent("getDatabases", () => getDatabases(connectionId)).then((dbs) => {
      if (cancelled) return;
      setDatabases(dbs);
      // Use initialDatabase if it's in the list, otherwise fall back to first
      const initial = initialDatabase && dbs.includes(initialDatabase) ? initialDatabase : dbs[0] ?? null;
      setSelectedDb(initial);
    }).catch(() => {
      if (!cancelled) { setDatabases([]); setSelectedDb(null); }
    });
    return () => { cancelled = true; };
  }, [connectionId, isLargeFile, runSilent]);

  // Sync dropdown to initialDatabase on tab switch (same connection, different database)
  useEffect(() => {
    if (initialDatabase) {
      setSelectedDb(initialDatabase);
    }
  }, [initialDatabase]);

  // Load schema metadata when selectedDb changes
  useEffect(() => {
    // Immediately clear so stale suggestions don't linger during async load
    schemaCacheRef.current = { tables: new Map(), schemas: [] };

    if (!connectionId || !selectedDb || isLargeFile) {
      return;
    }
    let cancelled = false;
    loadSchemaMetadata(connectionId, selectedDb, runSilent).then((cache) => {
      if (!cancelled) schemaCacheRef.current = cache;
    });
    return () => { cancelled = true; };
  }, [connectionId, selectedDb, isLargeFile, runSilent]);

  // Cleanup completion provider on unmount
  useEffect(() => {
    return () => {
      completionDisposableRef.current?.dispose();
      completionDisposableRef.current = null;
    };
  }, []);

  const selectedDbRef = useRef(selectedDb);
  selectedDbRef.current = selectedDb;

  const handleExecute = useCallback(async () => {
    if (!connectionId) {
      onRequestConnect();
      return;
    }

    const editor = editorRef.current;
    if (!editor) return;

    const selection = editor.getSelection();
    const selectedText = selection && !selection.isEmpty()
      ? editor.getModel()?.getValueInRange(selection)?.trim()
      : undefined;
    const queryText = selectedText || editor.getValue().trim();

    if (!queryText) return;

    onExecutingChange(true);
    onQueryError(null);
    onQueryResult(null);
    onExplainResult(null);

    try {
      const result = await runSilent(
        "executeQuery",
        () => executeQuery(connectionId, queryId, queryText, selectedDbRef.current ?? null)
      );
      onQueryResult(result);
    } catch (e) {
      onQueryError(normalizeError(e, "Query failed"));
    } finally {
      onExecutingChange(false);
    }
  }, [connectionId, queryId, onQueryResult, onQueryError, onExplainResult, onExecutingChange, runSilent]);

  const handleExplain = useCallback(async () => {
    if (!connectionId) {
      onRequestConnect();
      return;
    }

    const editor = editorRef.current;
    if (!editor) return;

    const selection = editor.getSelection();
    const selectedText = selection && !selection.isEmpty()
      ? editor.getModel()?.getValueInRange(selection)?.trim()
      : undefined;
    const queryText = selectedText || editor.getValue().trim();

    if (!queryText) return;

    onExecutingChange(true);
    onQueryError(null);
    onQueryResult(null);
    onExplainResult(null);

    try {
      const result = await runSilent(
        "explainQuery",
        () => explainQuery(connectionId, queryText, selectedDbRef.current ?? null)
      );
      onExplainResult(result);
    } catch (e) {
      onQueryError(normalizeError(e, "Explain failed"));
    } finally {
      onExecutingChange(false);
    }
  }, [connectionId, onQueryResult, onQueryError, onExplainResult, onExecutingChange, onRequestConnect, runSilent]);

  executeRef.current = handleExecute;
  explainRef.current = handleExplain;


  // Called when user types in Monaco
  const handleEditorChange = useCallback(
    (val: string | undefined) => {
      const v = val ?? "";
      prevValueRef.current = v; // Prevent useEffect from re-triggering setValue
      onChange(v);
    },
    [onChange]
  );

  // Update editor content when value changes from outside (tab switch, tree context menu)
  useEffect(() => {
    if (value !== prevValueRef.current && editorRef.current) {
      editorRef.current.setValue(value);
      prevValueRef.current = value;
    }
  }, [value]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "F5") {
      e.preventDefault();
      handleExecute();
    }
  };

  return (
    <div className="h-full flex flex-col bg-bg-primary" onKeyDown={handleKeyDown}>
      <div className="h-9 flex items-center px-3 border-b border-border shrink-0 gap-1.5 text-xs select-none">
        <EngineBadge engine={engine} size={16} dimmed={!connectionId} />
        <span className={connectionId ? "text-text-primary font-medium" : "text-text-muted"}>
          {connectionName}
        </span>
        {!connectionId && (
          <span className="px-1.5 py-0.5 rounded bg-warning/15 text-warning text-[10px] font-medium">
            disconnected
          </span>
        )}
        {databases.length > 0 && (
          <>
            <ChevronRightIcon size={12} className="text-text-muted" />
            <span className="relative inline-flex items-center">
              <DatabaseIcon size={13} className="absolute left-1.5 text-text-muted pointer-events-none" />
              <select
                value={selectedDb ?? ""}
                onChange={(e) => setSelectedDb(e.target.value)}
                className="appearance-none h-6 pl-6 pr-6 rounded-md bg-transparent text-text-primary hover:bg-bg-elevated focus:outline-none focus:ring-1 focus:ring-accent cursor-pointer"
              >
                {databases.map((db) => (
                  <option key={db} value={db} className="bg-bg-secondary">{db}</option>
                ))}
              </select>
              <ChevronDownIcon size={12} className="absolute right-1.5 text-text-muted pointer-events-none" />
            </span>
          </>
        )}
        <span className="ml-auto flex items-center gap-3 text-text-muted">
          {isLargeFile && (
            <span className="px-1.5 py-0.5 rounded bg-warning/15 text-warning text-[10px] font-medium">
              large file · plain text
            </span>
          )}
          <span>
            <kbd className="font-sans text-text-secondary">Ctrl+Enter</kbd> run
            <span className="mx-1.5 opacity-50">·</span>
            selection runs partially
          </span>
        </span>
      </div>

      <div className="flex-1 overflow-hidden">
        <Editor
          defaultValue={value}
          language={isLargeFile ? "plaintext" : "sql"}
          theme={monacoTheme}
          beforeMount={handleBeforeMount}
          onMount={handleMount}
          onChange={handleEditorChange}
          options={{
            minimap: { enabled: false },
            fontSize: 14,
            fontFamily: "'JetBrains Mono', 'Cascadia Code', 'Fira Code', Consolas, 'DejaVu Sans Mono', monospace",
            lineHeight: 22,
            padding: { top: 8 },
            renderLineHighlightOnlyWhenFocus: true,
            cursorSmoothCaretAnimation: "on",
            smoothScrolling: true,
            lineNumbers: "on",
            scrollBeyondLastLine: false,
            wordWrap: isLargeFile ? "off" : "on",
            automaticLayout: true,
            tabSize: 2,
            renderWhitespace: "none",
            overviewRulerLanes: 0,
            hideCursorInOverviewRuler: true,
            folding: !isLargeFile,
            links: !isLargeFile,
            matchBrackets: isLargeFile ? "never" : "always",
            occurrencesHighlight: isLargeFile ? "off" : "singleFile",
            renderLineHighlight: isLargeFile ? "none" : "line",
            quickSuggestions: isLargeFile ? false : undefined,
            suggestOnTriggerCharacters: !isLargeFile,
            hover: { enabled: isLargeFile ? "off" : "on" },
            largeFileOptimizations: isLargeFile,
            scrollbar: {
              verticalScrollbarSize: 8,
              horizontalScrollbarSize: 8,
            },
          }}
        />
      </div>
    </div>
  );
}));
