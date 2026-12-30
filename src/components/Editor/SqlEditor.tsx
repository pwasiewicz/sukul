// Konfiguracja Monaco (lokalny bundel, workery) — musi poprzedzic pierwszy <Editor>. Ten modul jest
// ladowany leniwie (AppLayout), wiec Monaco nie spowalnia pierwszego renderu aplikacji.
import "../../monacoSetup";
import { useRef, useState, useCallback, useEffect, useMemo, memo, forwardRef, useImperativeHandle } from "react";
import Editor, { type OnMount } from "@monaco-editor/react";
import type { editor } from "monaco-editor";
import type * as monacoNs from "monaco-editor";
import type { ExplainResult, DbError, DatabaseEngine, MultiQueryResult, QueryMessage } from "../../types/database";
import { normalizeError } from "../../utils/errors";
import { useToast } from "../ToastHost";
import { EngineBadge } from "../ui/EngineBadge";
import { ChevronDownIcon, ChevronRightIcon, DatabaseIcon } from "../ui/Icons";
import { ask } from "@tauri-apps/plugin-dialog";
import { executeQuery, explainQuery } from "../../api/tauri";
import { isQueryRunning } from "../../utils/queryProgress";
import { provideSqlCompletions } from "./sqlCompletion";
import { emptySchemaCache, getDatabaseList, getSchemaCache, type SchemaCache } from "./schemaMetadata";
import { onDatabaseRenamed } from "../../utils/databaseEvents";
import { registerMonaco, tabModelPath } from "./editorModels";
import { findParams, lexSql, mayModifyData, splitStatements, statementAt, substituteParams } from "../../utils/sqlLexer";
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
  /** Zaznacza linie i przewija do niej (dwuklik na komunikacie w Messages) */
  revealLine?: (line: number) => void;
}

/** Wlasciciel markerow bledow/ostrzezen z ostatniego uruchomienia (setModelMarkers per model karty). */
const MESSAGE_MARKER_OWNER = "sukul-messages";
/** Wiecej markerow nic nie wnosi, a petla z bledami w skrypcie dalaby ich tysiace */
const MAX_MESSAGE_MARKERS = 500;

/** Uruchamiany tekst + linia edytora, od ktorej sie zaczyna (linie komunikatow sa wzgledem niego). */
interface ResolvedQuery {
  text: string;
  startLine: number;
}

/** Linie komunikatow (wzgledem wyslanego tekstu) → linie edytora. */
function withEditorLines(result: MultiQueryResult, startLine: number): MultiQueryResult {
  if (!result.messages?.some((m) => m.line != null)) return result;
  return {
    ...result,
    messages: result.messages.map((m) => (m.line != null ? { ...m, editorLine: startLine + m.line - 1 } : m)),
  };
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

/** Wartosci parametrow :name wpisane w oknie przed uruchomieniem (null = anulowano). */
type ParamPrompt = { names: string[]; values: Record<string, string>; resolve: (v: Record<string, string> | null) => void };

interface SqlEditorProps {
  /** Id karty: klucz sesji zapytan i modelu Monaco */
  queryId: string;
  /** Tresc poczatkowa — uzyta tylko przy tworzeniu modelu karty (potem tresc zyje w modelu) */
  value: string;
  connectionId: string | null;
  connectionName: string;
  /** Callbacki dostaja id karty, ktora uruchomila zapytanie — wynik trafia do niej, nawet gdy
   *  w miedzyczasie przelaczono karte */
  onQueryResult: (tabId: string, result: MultiQueryResult | null, executedSql?: string) => void;
  onQueryError: (tabId: string, error: DbError | null) => void;
  onExecutingChange: (tabId: string, executing: boolean) => void;
  onExplainResult: (tabId: string, result: ExplainResult | null) => void;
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
  const { showToast } = useToast();
  const { monacoTheme } = useTheme();
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  const executeRef = useRef<() => void>(() => {});
  const executeAllRef = useRef<() => void>(() => {});
  const explainRef = useRef<() => void>(() => {});
  const [paramPrompt, setParamPrompt] = useState<ParamPrompt | null>(null);
  const paramPromptOpenRef = useRef(false);
  const engineRef = useRef(engine);
  engineRef.current = engine;
  // Jeden edytor obsluguje wszystkie karty — tryb duzego pliku sprawdzany w chwili uzycia
  const isLargeFileRef = useRef(isLargeFile);
  isLargeFileRef.current = isLargeFile;

  useImperativeHandle(ref, () => ({
    getContent: () => editorRef.current?.getValue() ?? "",
    setContent: (sql: string) => {
      const ed = editorRef.current;
      const model = ed?.getModel();
      if (!ed || !model) return;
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
    revealLine: (line: number) => {
      const ed = editorRef.current;
      const model = ed?.getModel();
      if (!ed || !model) return;
      const l = Math.min(Math.max(1, line), model.getLineCount());
      ed.setSelection({ startLineNumber: l, startColumn: 1, endLineNumber: l, endColumn: model.getLineMaxColumn(l) });
      ed.revealLineInCenterIfOutsideViewport(l);
      ed.focus();
    },
  }));

  const handleBeforeMount = useCallback((monaco: typeof monacoNs) => {
    monacoRef.current = monaco;
    registerMonaco(monaco);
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

    editor.addAction({
      id: "format-sql",
      label: "Format SQL",
      keybindings: [monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF],
      run: (ed) => {
        if (!isLargeFileRef.current) return formatEditorSql(ed, engineRef.current);
      },
    });

    // Register CompletionItemProvider for SQL autocomplete
    completionDisposableRef.current?.dispose();
    completionDisposableRef.current = monaco.languages.registerCompletionItemProvider("sql", {
      triggerCharacters: [".", " "],
      provideCompletionItems: (model: monacoNs.editor.ITextModel, position: monacoNs.Position) => {
        // Only provide suggestions for this editor's model (provider is global on monaco.languages)
        if (isLargeFileRef.current || (editorRef.current && model !== editorRef.current.getModel())) {
          return { suggestions: [] };
        }
        return provideSqlCompletions(
          { monaco, cache: schemaCacheRef.current, engine: engineRef.current },
          model,
          position
        );
      },
    });
  }, []);

  // --- Autocomplete: database selector + schema metadata loading ---
  const schemaCacheRef = useRef<SchemaCache>(emptySchemaCache());
  const completionDisposableRef = useRef<monacoNs.IDisposable | null>(null);
  const monacoRef = useRef<typeof monacoNs | null>(null);

  const [databases, setDatabases] = useState<string[]>([]);
  const [selectedDb, setSelectedDb] = useState<string | null>(null);

  // Lista baz polaczenia (cache modulowy — przelaczanie kart nie odpytuje serwera ponownie)
  useEffect(() => {
    // Immediately clear stale cache from previous connection
    schemaCacheRef.current = emptySchemaCache();

    if (!connectionId || isLargeFile) {
      setDatabases([]);
      setSelectedDb(null);
      return;
    }
    let cancelled = false;
    getDatabaseList(connectionId).then((dbs) => {
      if (cancelled) return;
      setDatabases(dbs);
      // Use initialDatabase if it's in the list, otherwise fall back to first
      const initial = initialDatabase && dbs.includes(initialDatabase) ? initialDatabase : dbs[0] ?? null;
      setSelectedDb(initial);
    }).catch(() => {
      if (!cancelled) { setDatabases([]); setSelectedDb(null); }
    });
    return () => { cancelled = true; };
    // initialDatabase czytany w chwili zaladowania listy; zmiany obsluguje efekt nizej
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionId, isLargeFile]);

  // Zmiana nazwy bazy w drzewie: nowa lista baz, wybrana baza przechodzi na nowa nazwe
  // (karty z ta baza poprawia AppLayout przez initialDatabase)
  useEffect(() => {
    if (!connectionId || isLargeFile) return;
    let cancelled = false;
    const unsubscribe = onDatabaseRenamed((e) => {
      if (e.connectionId !== connectionId) return;
      setSelectedDb((prev) => (prev === e.from ? e.to : prev));
      // Po wszystkich odbiorcach: cache listy baz (schemaMetadata) jest juz uniewazniony
      queueMicrotask(() => {
        if (cancelled) return;
        getDatabaseList(connectionId).then(
          (dbs) => {
            if (!cancelled) setDatabases(dbs);
          },
          () => {}
        );
      });
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [connectionId, isLargeFile]);

  // Sync dropdown to initialDatabase on tab switch (same connection, different database)
  useEffect(() => {
    if (initialDatabase) {
      setSelectedDb(initialDatabase);
    }
  }, [initialDatabase]);

  // Metadane bazy do podpowiedzi — cache wspolny dla kart, ladowany raz na polaczenie+baze
  useEffect(() => {
    schemaCacheRef.current =
      connectionId && selectedDb && !isLargeFile ? getSchemaCache(connectionId, selectedDb) : emptySchemaCache();
  }, [connectionId, selectedDb, isLargeFile]);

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
  const resolveQuery = useCallback(async (mode: "statement" | "all"): Promise<ResolvedQuery | null> => {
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
    // Wyslany tekst jest przycinany — puste linie na poczatku przesuwaja numeracje
    const leading = text.slice(0, text.length - text.trimStart().length);
    const startLine = (range?.startLineNumber ?? 1) + (leading.match(/\n/g)?.length ?? 0);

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
    return { text: text.trim(), startLine };
  }, [isLargeFile]);

  /** Bledy i ostrzezenia z linia → podkreslenia w modelu karty (ten, ktory uruchomil zapytanie —
   *  uzytkownik mogl w miedzyczasie przelaczyc karte). Puste `messages` czysci. */
  const setMessageMarkers = useCallback((tabId: string, messages: QueryMessage[] | undefined) => {
    const monaco = monacoRef.current;
    const model = monaco?.editor.getModel(monaco.Uri.parse(tabModelPath(tabId)));
    if (!monaco || !model) return;
    const markers: monacoNs.editor.IMarkerData[] = [];
    for (const m of messages ?? []) {
      if (markers.length >= MAX_MESSAGE_MARKERS) break;
      if (m.editorLine == null || (m.kind !== "error" && m.kind !== "warning")) continue;
      const line = Math.min(Math.max(1, m.editorLine), model.getLineCount());
      markers.push({
        severity: m.kind === "error" ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning,
        message: m.prefix ? `${m.prefix}\n${m.text}` : m.text,
        startLineNumber: line,
        startColumn: model.getLineFirstNonWhitespaceColumn(line) || 1,
        endLineNumber: line,
        endColumn: model.getLineMaxColumn(line),
      });
    }
    monaco.editor.setModelMarkers(model, MESSAGE_MARKER_OWNER, markers);
  }, []);

  const runQuery = useCallback(async (mode: "statement" | "all") => {
    if (!connectionId) {
      onRequestConnect();
      return;
    }
    const tabId = queryId;
    // Skroty klawiszowe nie patrza na wylaczony przycisk Run — jedno zapytanie na karte
    if (isQueryRunning(tabId)) return;
    const resolved = await resolveQuery(mode);
    // Okno parametrow jest asynchroniczne — w miedzyczasie mogl ruszyc inny start
    if (!resolved || isQueryRunning(tabId)) return;
    const { text: queryText, startLine } = resolved;

    onExecutingChange(tabId, true);
    onQueryError(tabId, null);
    onQueryResult(tabId, null);
    onExplainResult(tabId, null);
    setMessageMarkers(tabId, undefined);

    try {
      const raw = await runSilent(
        "executeQuery",
        () => executeQuery(connectionId, tabId, queryText, selectedDbRef.current ?? null)
      );
      const result = withEditorLines(raw, startLine);
      setMessageMarkers(tabId, result.messages);
      onQueryResult(tabId, result, queryText);
    } catch (e) {
      onQueryError(tabId, normalizeError(e, "Query failed"));
    } finally {
      onExecutingChange(tabId, false);
    }
  }, [connectionId, queryId, resolveQuery, setMessageMarkers, onQueryResult, onQueryError, onExplainResult, onExecutingChange, onRequestConnect, runSilent]);

  const handleExecute = useCallback(() => runQuery("statement"), [runQuery]);
  const handleExecuteAll = useCallback(() => runQuery("all"), [runQuery]);

  const handleExplain = useCallback(async () => {
    if (!connectionId) {
      onRequestConnect();
      return;
    }
    const tabId = queryId;
    if (isQueryRunning(tabId)) return;
    const queryText = (await resolveQuery("statement"))?.text;
    if (!queryText) return;

    if (engineRef.current === "mssql") {
      // Plan rzeczywisty (STATISTICS XML) powstaje przez wykonanie zapytania
      if (mayModifyData(queryText, "mssql")) {
        const ok = await ask(
          "SQL Server runs the query to get its actual execution plan. This one may modify data, and the changes will be saved. Run it?",
          { title: "Explain", kind: "warning" }
        );
        if (!ok) return;
      }
    } else if (splitStatements(queryText, engineRef.current, { blankLineSeparates: false }).length > 1) {
      showToast("Explain works on one statement. Select a single statement.", "warning", 3500);
      return;
    }
    if (isQueryRunning(tabId)) return;

    onExecutingChange(tabId, true);
    onQueryError(tabId, null);
    onQueryResult(tabId, null);
    onExplainResult(tabId, null);

    try {
      const result = await runSilent(
        "explainQuery",
        () => explainQuery(connectionId, tabId, queryText, selectedDbRef.current ?? null)
      );
      onExplainResult(tabId, result);
    } catch (e) {
      onQueryError(tabId, normalizeError(e, "Explain failed"));
    } finally {
      onExecutingChange(tabId, false);
    }
  }, [connectionId, queryId, resolveQuery, onQueryResult, onQueryError, onExplainResult, onExecutingChange, onRequestConnect, runSilent, showToast]);

  executeRef.current = handleExecute;
  executeAllRef.current = handleExecuteAll;
  explainRef.current = handleExplain;

  // Opcje stabilne miedzy renderami — nowy obiekt = editor.updateOptions() przy kazdym renderze
  const editorOptions = useMemo<editor.IStandaloneEditorConstructionOptions>(() => ({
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
  }), [isLargeFile]);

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
        {/* Model per karta (`path`): tresc, undo, kursor i scroll zostaja w modelu przy przelaczaniu kart.
            Bez onChange — @monaco-editor/react robilby getValue() (kopie dokumentu) na kazdy klawisz. */}
        <Editor
          path={tabModelPath(queryId)}
          defaultValue={value}
          keepCurrentModel
          language={isLargeFile ? "plaintext" : "sql"}
          theme={monacoTheme}
          beforeMount={handleBeforeMount}
          onMount={handleMount}
          options={editorOptions}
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
