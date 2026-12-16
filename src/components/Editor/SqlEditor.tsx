// Konfiguracja Monaco (lokalny bundel, workery) — musi poprzedzic pierwszy <Editor>. Ten modul jest
// ladowany leniwie (AppLayout), wiec Monaco nie spowalnia pierwszego renderu aplikacji.
import "../../monacoSetup";
import { useRef, useState, useCallback, useEffect, memo, forwardRef, useImperativeHandle } from "react";
import Editor, { type OnMount } from "@monaco-editor/react";
import type { editor } from "monaco-editor";
import type * as monacoNs from "monaco-editor";
import type { ExplainResult, DbError, DatabaseEngine, MultiQueryResult } from "../../types/database";
import type { TauriCommandKey } from "../../constants/tauriCommands";
import { normalizeError } from "../../utils/errors";
import { EngineBadge } from "../ui/EngineBadge";
import { ChevronDownIcon, ChevronRightIcon, DatabaseIcon } from "../ui/Icons";
import {
  executeQuery,
  explainQuery,
  getDatabases,
  getForeignKeys,
  getRoutines,
  getSchemaColumns,
  getSchemas,
  getTables,
} from "../../api/tauri";
import { emptySchemaCache, provideSqlCompletions, type SchemaCache } from "./sqlCompletion";
import { findParams, lexSql, splitStatements, statementAt, substituteParams } from "../../utils/sqlLexer";
import { getBlankLineSeparates, getParamsEnabled, loadParamValues, saveParamValues } from "../../utils/querySettings";
import { connectionColorHex } from "../../utils/connectionColors";
import { useTauriCommand } from "../../hooks/useTauriCommand";
import { useTheme } from "../../hooks/useTheme";
import { registerCustomThemes } from "../../themes/monacoThemes";

export interface SqlEditorHandle {
  getContent: () => string;
  /** Podmienia tresc z zewnatrz (np. SELECT z drzewa) z zachowaniem historii undo */
  setContent?: (sql: string) => void;
  /** Wstawia tekst w miejscu kursora/zaznaczenia (np. nazwa obiektu z wyszukiwarki) i ustawia fokus */
  insertText?: (text: string) => void;
  formatSql?: () => void;
  /** Uruchomienie z zewnatrz (pasek glowny) — to samo co Ctrl+Enter: zaznaczenie albo zapytanie pod kursorem */
  execute?: () => void;
  /** Caly skrypt (albo zaznaczenie) — F5 / Ctrl+Shift+Enter */
  executeAll?: () => void;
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

type RunFn = <T>(commandKey: TauriCommandKey, action: () => Promise<T>) => Promise<T>;

/** Metadane do autouzupelniania. Cache jest wypelniany w miejscu (podpowiedzi dzialaja juz w trakcie
 *  ladowania). Na schemat: tabele, kolumny (jednym zapytaniem), klucze obce, funkcje. */
async function loadSchemaMetadata(
  connectionId: string,
  database: string,
  run: RunFn,
  cache: SchemaCache,
  isCancelled: () => boolean
): Promise<void> {
  try {
    const schemas = await run("getSchemas", () => getSchemas(connectionId, database));
    if (isCancelled()) return;
    cache.schemas = schemas;
    // Sequential loading — MSSQL has no connection pool, so parallel Promise.all
    // would queue all commands on a single mutex and starve execute_query.
    for (const schema of schemas) {
      const tables = await run("getTables", () => getTables(connectionId, database, schema));
      if (isCancelled()) return;
      for (const t of tables) {
        cache.tables.set(`${schema}.${t.name}`.toLowerCase(), { name: t.name, schema, columns: [] });
      }
      const columns = await run("getSchemaColumns", () => getSchemaColumns(connectionId, database, schema));
      if (isCancelled()) return;
      for (const { table, columns: cols } of columns) {
        const entry = cache.tables.get(`${schema}.${table}`.toLowerCase());
        if (entry) entry.columns = cols;
      }
      try {
        const fks = await run("getForeignKeys", () => getForeignKeys(connectionId, database, schema));
        cache.foreignKeys.push(...fks);
        const routines = await run("getRoutines", () => getRoutines(connectionId, database, schema));
        cache.routines.push(...routines.map((r) => ({ ...r, schema })));
      } catch {
        // Brak uprawnien do katalogu — podpowiedzi bez FK/funkcji
      }
      if (isCancelled()) return;
    }
  } catch {
    // Connection lost or error — keep whatever we have
  }
}

/** Wartosci parametrow :name wpisane w oknie przed uruchomieniem (null = anulowano). */
type ParamPrompt = { names: string[]; values: Record<string, string>; resolve: (v: Record<string, string> | null) => void };

interface SqlEditorProps {
  queryId: string;
  value: string;
  onChange: (value: string) => void;
  connectionId: string | null;
  connectionName: string;
  onQueryResult: (result: MultiQueryResult | null, executedSql?: string) => void;
  onQueryError: (error: DbError | null) => void;
  onExecutingChange: (executing: boolean) => void;
  onExplainResult: (result: ExplainResult | null) => void;
  onRequestConnect: () => void;
  isLargeFile?: boolean;
  engine?: DatabaseEngine;
  initialDatabase?: string;
  /** Kolor polaczenia (nazwa z palety) — pasek nad edytorem */
  color?: string;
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
  color,
}, ref) {
  const { runSilent } = useTauriCommand();
  const { monacoTheme } = useTheme();
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  // Track value to distinguish external changes (tab switch) from user typing
  const prevValueRef = useRef(value);
  const executeRef = useRef<() => void>(() => {});
  const executeAllRef = useRef<() => void>(() => {});
  const explainRef = useRef<() => void>(() => {});
  const [paramPrompt, setParamPrompt] = useState<ParamPrompt | null>(null);
  const paramPromptOpenRef = useRef(false);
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
    insertText: (text: string) => {
      const ed = editorRef.current;
      const sel = ed?.getSelection();
      if (!ed || !sel) return;
      ed.pushUndoStop();
      ed.executeEdits("insert-text", [{ range: sel, text, forceMoveMarkers: true }]);
      ed.pushUndoStop();
      ed.focus();
    },
    formatSql: isLargeFile ? undefined : () => {
      if (editorRef.current) void formatEditorSql(editorRef.current, engineRef.current);
    },
    execute: () => executeRef.current(),
    executeAll: () => executeAllRef.current(),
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
      label: "Execute Statement",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter],
      run: () => executeRef.current(),
    });
    editor.addAction({
      id: "execute-script",
      label: "Execute Script",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.Enter],
      run: () => executeAllRef.current(),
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
          return provideSqlCompletions(
            { monaco, cache: schemaCacheRef.current, engine: engineRef.current },
            model,
            position
          );
        },
      });
    }
  }, [isLargeFile]);

  // --- Autocomplete: database selector + schema metadata loading ---
  const schemaCacheRef = useRef<SchemaCache>(emptySchemaCache());
  const completionDisposableRef = useRef<monacoNs.IDisposable | null>(null);
  const monacoRef = useRef<typeof monacoNs | null>(null);

  const [databases, setDatabases] = useState<string[]>([]);
  const [selectedDb, setSelectedDb] = useState<string | null>(null);

  // Load database list when connectionId changes
  useEffect(() => {
    // Immediately clear stale cache from previous connection
    schemaCacheRef.current = emptySchemaCache();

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
    const cache = emptySchemaCache();
    schemaCacheRef.current = cache;

    if (!connectionId || !selectedDb || isLargeFile) {
      return;
    }
    let cancelled = false;
    void loadSchemaMetadata(connectionId, selectedDb, runSilent, cache, () => cancelled);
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

  /** SQL do uruchomienia: zaznaczenie > (tryb "statement") zapytanie pod kursorem > caly dokument.
   *  Uruchamiany fragment jest na chwile podswietlany. Parametry :name — okno z wartosciami. */
  const resolveQuery = useCallback(async (mode: "statement" | "all"): Promise<string | null> => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!editor || !model) return null;

    const selection = editor.getSelection();
    let text: string;
    let range: monacoNs.IRange | null = null;
    if (selection && !selection.isEmpty()) {
      text = model.getValueInRange(selection);
      range = selection;
    } else if (mode === "all" || isLargeFile) {
      text = model.getValue();
    } else {
      const full = model.getValue();
      const statements = splitStatements(full, engineRef.current, { blankLineSeparates: getBlankLineSeparates() });
      const st = statementAt(statements, model.getOffsetAt(editor.getPosition() ?? { lineNumber: 1, column: 1 }));
      if (!st) return null;
      text = full.slice(st.start, st.sendEnd);
      const a = model.getPositionAt(st.start);
      const b = model.getPositionAt(st.sendEnd);
      range = { startLineNumber: a.lineNumber, startColumn: a.column, endLineNumber: b.lineNumber, endColumn: b.column };
    }
    if (!text.trim()) return null;

    if (range) {
      const deco = editor.createDecorationsCollection([
        { range, options: { className: "executed-range-flash" } },
      ]);
      window.setTimeout(() => deco.clear(), 700);
    }

    if (getParamsEnabled() && !isLargeFile) {
      const tokens = lexSql(text, engineRef.current);
      const names = findParams(text, tokens);
      if (names.length > 0) {
        if (paramPromptOpenRef.current) return null; // okno juz otwarte (np. drugi klik Run)
        paramPromptOpenRef.current = true;
        const remembered = loadParamValues();
        const values = await new Promise<Record<string, string> | null>((resolve) => {
          setParamPrompt({
            names,
            values: Object.fromEntries(names.map((n) => [n, remembered[n] ?? ""])),
            resolve,
          });
        });
        setParamPrompt(null);
        paramPromptOpenRef.current = false;
        editor.focus();
        if (!values) return null;
        saveParamValues(values);
        text = substituteParams(text, tokens, values);
      }
    }
    return text.trim();
  }, [isLargeFile]);

  const runQuery = useCallback(async (mode: "statement" | "all") => {
    if (!connectionId) {
      onRequestConnect();
      return;
    }
    const queryText = await resolveQuery(mode);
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
      onQueryResult(result, queryText);
    } catch (e) {
      onQueryError(normalizeError(e, "Query failed"));
    } finally {
      onExecutingChange(false);
    }
  }, [connectionId, queryId, resolveQuery, onQueryResult, onQueryError, onExplainResult, onExecutingChange, onRequestConnect, runSilent]);

  const handleExecute = useCallback(() => runQuery("statement"), [runQuery]);
  const handleExecuteAll = useCallback(() => runQuery("all"), [runQuery]);

  const handleExplain = useCallback(async () => {
    if (!connectionId) {
      onRequestConnect();
      return;
    }
    const queryText = await resolveQuery("statement");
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
  }, [connectionId, resolveQuery, onQueryResult, onQueryError, onExplainResult, onExecutingChange, onRequestConnect, runSilent]);

  executeRef.current = handleExecute;
  executeAllRef.current = handleExecuteAll;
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
      handleExecuteAll();
    }
  };

  const colorHex = connectionColorHex(color);

  return (
    <div className="h-full flex flex-col bg-bg-primary relative" onKeyDown={handleKeyDown}>
      <div
        className="h-9 flex items-center px-3 border-b border-border shrink-0 gap-1.5 text-xs select-none"
        style={colorHex ? { boxShadow: `inset 0 2px 0 ${colorHex}`, background: `color-mix(in srgb, ${colorHex} 7%, transparent)` } : undefined}
      >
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
            <kbd className="font-sans text-text-secondary">Ctrl+Enter</kbd> statement
            <span className="mx-1.5 opacity-50">·</span>
            <kbd className="font-sans text-text-secondary">F5</kbd> script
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

      {paramPrompt && <ParamsDialog prompt={paramPrompt} />}
    </div>
  );
}));

/** Okno wartosci parametrow :name. Wartosc wstawiana do SQL 1:1 — tekst w apostrofach, liczby bez. */
function ParamsDialog({ prompt }: { prompt: ParamPrompt }) {
  const [values, setValues] = useState(prompt.values);
  const submit = () => prompt.resolve(values);
  const cancel = () => prompt.resolve(null);

  return (
    <div
      className="fixed inset-0 z-50 bg-black/40 flex items-start justify-center pt-[15vh]"
      onMouseDown={(e) => { if (e.target === e.currentTarget) cancel(); }}
      onKeyDown={(e) => {
        e.stopPropagation(); // F5 itp. nie dociera do edytora
        if (e.key === "Escape") { e.preventDefault(); cancel(); }
        // Enter w polu = Run; na przyciskach zostaje domyslna akcja przycisku
        if (e.key === "Enter" && e.target instanceof HTMLInputElement) { e.preventDefault(); submit(); }
      }}
    >
      <div role="dialog" aria-modal="true" aria-labelledby="params-title" className="bg-bg-secondary border border-border rounded-xl shadow-2xl w-[440px] p-5">
        <h2 id="params-title" className="text-sm font-semibold text-text-primary">Query parameters</h2>
        <p className="text-[11px] text-text-muted mt-1 mb-4">
          Values are inserted into SQL as typed — quote text yourself: <code className="font-mono">'abc'</code>, <code className="font-mono">42</code>, <code className="font-mono">NULL</code>.
        </p>
        <div className="space-y-2.5 max-h-[50vh] overflow-y-auto">
          {prompt.names.map((name, i) => (
            <label key={name} className="flex items-center gap-3">
              <span className="w-32 shrink-0 font-mono text-xs text-text-secondary truncate" title={`:${name}`}>:{name}</span>
              <input
                autoFocus={i === 0}
                value={values[name] ?? ""}
                onChange={(e) => setValues((v) => ({ ...v, [name]: e.target.value }))}
                onFocus={(e) => e.currentTarget.select()}
                className="flex-1 px-2.5 py-1.5 bg-bg-primary border border-border rounded-md text-text-primary text-xs font-mono focus:border-accent focus:outline-none"
              />
            </label>
          ))}
        </div>
        <div className="flex justify-end gap-2 mt-5">
          <button onClick={cancel} className="px-3 py-1.5 text-xs rounded-md text-text-secondary hover:bg-bg-elevated cursor-pointer">Cancel</button>
          <button onClick={submit} className="px-3 py-1.5 text-xs rounded-md bg-accent text-on-accent hover:bg-accent-hover cursor-pointer">Run</button>
        </div>
      </div>
    </div>
  );
}
