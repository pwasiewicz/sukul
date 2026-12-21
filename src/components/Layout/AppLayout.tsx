import { DatabaseTree } from "../Sidebar/DatabaseTree";
import type { SqlEditorHandle } from "../Editor/SqlEditor";
import { PlainTextEditor } from "../Editor/PlainTextEditor";
import { ResultsPanel } from "../Results/ResultsPanel";
import { ConnectionDialog } from "../Sidebar/ConnectionDialog";
import { SettingsModal } from "../Settings/SettingsModal";
import { TopMenu } from "./TopMenu";
import { AppLogo, EngineBadge, engineName } from "../ui/EngineBadge";
import {
  AlertIcon,
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  DatabaseIcon,
  FileIcon,
  FilePlusIcon,
  PlanIcon,
  PlayAllIcon,
  PlayIcon,
  PlugIcon,
  PlusIcon,
  ServerIcon,
  SettingsIcon,
  StopIcon,
  UndoIcon,
} from "../ui/Icons";
import type {
  Workspace,
  SavedConnectionConfig,
  DbError,
  EditorTab,
  EndTransactionResult,
  MultiQueryResult,
  QueryResult,
  TxStatus,
} from "../../types/database";
import { useState, useCallback, useEffect, useMemo, useRef, lazy, Suspense } from "react";
import { ask, message, open, save } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { collectConnectionIds, findWorkspaceItem } from "../../utils/workspace";
import { connectionColorHex } from "../../utils/connectionColors";
import { formatError, normalizeError } from "../../utils/errors";
import { useToast } from "../ToastHost";
import { useTabs } from "../../hooks/useTabs";
import { useTauriCommand } from "../../hooks/useTauriCommand";
import {
  buildSelectQuery,
  cancelQuery,
  closeQuerySession,
  endTransaction,
  executeQuery,
  fileSize,
  getRoutineDefinition,
  readFileRaw,
  writeFile,
} from "../../api/tauri";
import type { SearchItem, SearchPickMode } from "../Search/ObjectSearch";
import { disposeTabModel } from "../Editor/editorModels";
import { pruneSchemaCaches } from "../Editor/schemaMetadata";

const MAX_EXECUTED_SQL = 100_000;

/** Otwarta albo przerwana transakcja karty — tylko na polaczeniu, na ktorym ja odczytano
 *  (po rozlaczeniu sesji, a z nia transakcji, juz nie ma). */
function openTx(tab: EditorTab, activeConnections: Map<string, string>): Exclude<TxStatus, "idle"> | null {
  const tx = tab.tx;
  if (!tx || tx.status === "idle") return null;
  return activeConnections.get(tab.workspaceId) === tx.connectionId ? tx.status : null;
}

function txListText(tabs: EditorTab[]): string {
  const head = tabs.length === 1 ? "This tab has an open transaction" : `${tabs.length} tabs have open transactions`;
  return `${head}:\n${tabs.map((t) => `• ${t.title}`).join("\n")}`;
}

// Edytor SQL (z Monaco, ~3 MB JS) w osobnym chunku: ekran startowy renderuje sie bez niego,
// a chunk jest dociagany w tle zaraz po starcie, wiec pierwsza karta otwiera sie od razu.
const loadSqlEditor = () => import("../Editor/SqlEditor");
const SqlEditor = lazy(() => loadSqlEditor().then((m) => ({ default: m.SqlEditor })));
// Wyszukiwarka obiektow (Ctrl+T) — ladowana dopiero przy pierwszym otwarciu
const ObjectSearch = lazy(() => import("../Search/ObjectSearch").then((m) => ({ default: m.ObjectSearch })));

function EditorFallback() {
  return (
    <div className="h-full flex items-center justify-center gap-2 text-text-muted text-xs">
      <span className="w-3.5 h-3.5 border-[1.5px] border-accent border-t-transparent rounded-full animate-spin" />
      Loading editor…
    </div>
  );
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`;
}

function summarizeResults(results: QueryResult[]): string {
  if (results.length === 0) return "Done";
  if (results.length > 1) return `${results.length} statements`;
  const r = results[0];
  if (r.columns.length === 0) return `${r.row_count} row${r.row_count !== 1 ? "s" : ""} affected`;
  return `${r.row_count.toLocaleString()} row${r.row_count !== 1 ? "s" : ""}${r.truncated ? " (limit)" : ""}`;
}

interface AppLayoutProps {
  workspace: Workspace;
  activeConnections: Map<string, string>;
  activeConnectionId: string | null;
  selectedWorkspaceId: string | null;
  onActiveConnectionChange: (runtimeId: string) => void;
  onSelectedWorkspaceIdChange: (id: string | null) => void;
  onConnect: (workspaceId: string) => void;
  onDisconnect: (workspaceId: string) => void;
  onSaveConnection: (config: SavedConnectionConfig, targetFolderId: string | null) => string;
  onSaveAndConnect: (config: SavedConnectionConfig, targetFolderId: string | null) => void;
  onEditConnection: (workspaceId: string, config: SavedConnectionConfig) => void;
  onAddFolder: (name: string, parentFolderId: string | null) => void;
  onRenameFolder: (folderId: string, newName: string) => void;
  onDeleteItem: (id: string) => void;
  onMoveItem: (itemId: string, targetFolderId: string | null) => void;
  onToggleFolder: (folderId: string) => void;
  getTargetFolderId: () => string | null;
  lastConnectedId: string | null;
  onLastConnectedHandled: () => void;
}

export function AppLayout({
  workspace,
  activeConnections,
  activeConnectionId,
  selectedWorkspaceId,
  onActiveConnectionChange,
  onSelectedWorkspaceIdChange,
  onConnect,
  onDisconnect,
  onSaveConnection,
  onSaveAndConnect,
  onEditConnection,
  onAddFolder,
  onRenameFolder,
  onDeleteItem,
  onMoveItem,
  onToggleFolder,
  getTargetFolderId,
  lastConnectedId,
  onLastConnectedHandled,
}: AppLayoutProps) {
  const { showToast } = useToast();
  const { run, runSilent } = useTauriCommand();
  const {
    tabs,
    activeTabId,
    setActiveTabId,
    activeTab,
    createTab,
    updateTab,
    closeTab,
  } = useTabs({ workspace, activeConnections, onActiveConnectionChange });

  // Dla callbackow, ktore nie powinny zmieniac sie z kazda zmiana kart (memo SqlEditor, listener okna)
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeConnectionsRef = useRef(activeConnections);
  activeConnectionsRef.current = activeConnections;

  const [showConnectionDialog, setShowConnectionDialog] = useState(false);
  const [connectionTargetFolderId, setConnectionTargetFolderId] = useState<string | null>(null);
  const [editingWorkspaceId, setEditingWorkspaceId] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showObjectSearch, setShowObjectSearch] = useState(false);
  const settingsTriggerRef = useRef<HTMLElement | null>(null);

  const [isOpeningFile, setIsOpeningFile] = useState(false);
  const [isCancellingQuery, setIsCancellingQuery] = useState(false);

  const [sidebarWidth, setSidebarWidth] = useState(300);
  const [sidebarVisible, setSidebarVisible] = useState(true);
  const [editorHeight, setEditorHeight] = useState(40);

  const captureRef = useRef<HTMLDivElement>(null);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const editorPaneRef = useRef<HTMLDivElement>(null);

  // workspaceId → konfiguracja polaczenia (pasek kart, naglowek) — bez przeszukiwania drzewa workspace w renderze
  const connConfigs = useMemo(() => {
    const map = new Map<string, SavedConnectionConfig>();
    const walk = (items: Workspace["items"]) => {
      for (const item of items) {
        if (item.kind === "Folder") walk(item.children);
        else map.set(item.id, item.config);
      }
    };
    walk(workspace.items);
    return map;
  }, [workspace.items]);

  // Cache metadanych podpowiedzi — wpisy rozlaczonych polaczen sa zbedne
  useEffect(() => {
    pruneSchemaCaches(new Set(activeConnections.values()));
  }, [activeConnections]);

  // Preload edytora zaraz po pierwszym renderze (WebKitGTK nie ma requestIdleCallback)
  useEffect(() => {
    const id = window.setTimeout(() => void loadSqlEditor(), 300);
    return () => window.clearTimeout(id);
  }, []);

  // --- Tab helpers ---

  const switchTab = useCallback(
    (tabId: string) => {
      // Tresc kart Monaco zyje w ich modelach (editorModels) — przelaczenie nie kopiuje tekstu
      setActiveTabId(tabId);
      const tab = tabs.find((t) => t.id === tabId);
      if (tab) {
        const runtimeId = activeConnections.get(tab.workspaceId);
        if (runtimeId) onActiveConnectionChange(runtimeId);
      }
    },
    [tabs, activeConnections, onActiveConnectionChange, setActiveTabId]
  );

  // --- Tab-aware editor callbacks ---

  const sqlEditorRef = useRef<SqlEditorHandle>(null);

  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;

  // Tresc kart zyje w edytorze (modele Monaco per karta / PlainTextEditor), NIE w stanie React:
  // setTabs na kazdy klawisz re-renderowal caly layout. Odczyt przez sqlEditorRef.getContent().
  // Callbacki wynikow dostaja id karty, ktora uruchomila zapytanie (nie aktywnej w chwili konca).

  const handleQueryResult = useCallback(
    (id: string, result: MultiQueryResult | null, executedSql?: string) => {
      const workspaceId = tabsRef.current.find((t) => t.id === id)?.workspaceId;
      const connectionId = workspaceId ? activeConnectionsRef.current.get(workspaceId) : undefined;
      updateTab(id, {
        // null = stan nieznany — zostaje poprzedni (bezpieczniej pokazac transakcje, ktorej moze nie byc)
        ...(result?.transaction && connectionId ? { tx: { status: result.transaction, connectionId } } : {}),
        queryResults: result?.results ?? null,
        queryMessages: result?.messages ?? null,
        // Blad serwera w trakcie skryptu — wyniki sprzed niego zostaja, blad idzie do Messages
        ...(result?.error ? { queryError: result.error } : {}),
        totalExecutionTimeMs: result?.total_execution_time_ms ?? 0,
        // Tylko krotki SQL — sluzy do zgadniecia tabeli (Copy as INSERT); skrypt z pliku nie bedzie
        // trzymany drugi raz w stanie ani leksowany przy kazdej zmianie wynikow
        executedSql: executedSql && executedSql.length <= MAX_EXECUTED_SQL ? executedSql : undefined,
      });
    },
    [updateTab]
  );

  const handleQueryError = useCallback(
    (id: string, error: DbError | null) => {
      updateTab(id, { queryError: error });
    },
    [updateTab]
  );

  const handleExecutingChange = useCallback(
    (id: string, executing: boolean) => {
      updateTab(id, { isExecuting: executing });
    },
    [updateTab]
  );

  // Dwuklik w Messages: komunikat z linia → zaznacz ja w edytorze (wyniki sa zawsze aktywnej karty)
  const handleGoToLine = useCallback((line: number) => {
    sqlEditorRef.current?.revealLine?.(line);
  }, []);

  const handleExplainResult = useCallback(
    (id: string, result: import("../../types/database").ExplainResult | null) => {
      updateTab(id, { explainResult: result });
    },
    [updateTab]
  );

  // Przez ref: zaleznosc od activeTab zmienialaby callback (i psula memo SqlEditor) przy kazdym updateTab
  const handleRequestConnect = useCallback(async () => {
    const tab = activeTabRef.current;
    if (!tab) return;
    const confirmed = await ask(`Connection "${tab.title}" is not active. Connect now?`, {
      title: "Connection",
      kind: "info",
    });
    if (confirmed) onConnect(tab.workspaceId);
  }, [onConnect]);

  // --- Tree → tab triggers ---

  const handleServerClick = useCallback(
    (workspaceId: string) => {
      createTab(workspaceId);
    },
    [createTab]
  );

  const handleTreeNewConnection = useCallback((folderId: string | null) => {
    setEditingWorkspaceId(null);
    setConnectionTargetFolderId(folderId);
    setShowConnectionDialog(true);
  }, []);

  const handleTreeEditConnection = useCallback((workspaceId: string) => {
    setEditingWorkspaceId(workspaceId);
    setShowConnectionDialog(true);
  }, []);

  const handleOpenSettings = useCallback(() => setShowSettings(true), []);

  const handleTableSelect = useCallback(
    (sql: string, workspaceId: string, database?: string) => {
      const activeTab = activeTabRef.current;
      if (activeTab && activeTab.workspaceId === workspaceId) {
        sqlEditorRef.current?.setContent?.(sql);
        updateTab(activeTab.id, { sqlContent: sql });
      } else {
        const tabId = createTab(workspaceId, { sql });
        if (database) updateTab(tabId, { initialDatabase: database });
      }
    },
    [updateTab, createTab]
  );

  const handleOpenScript = useCallback(
    (sql: string, workspaceId: string, database?: string) => {
      createTab(workspaceId, { sql, initialDatabase: database });
    },
    [createTab]
  );

  const handleNewQuery = useCallback(
    (workspaceId: string, database?: string) => {
      createTab(workspaceId, { initialDatabase: database });
    },
    [createTab]
  );

  // executeDirectQuery: "Select Top 1000" — creates new tab + executes
  const executeDirectQuery = useCallback(
    async (sql: string, connId: string, database?: string) => {
      // Reverse lookup workspaceId from connId
      let wsId: string | null = null;
      for (const [wId, rId] of activeConnections) {
        if (rId === connId) {
          wsId = wId;
          break;
        }
      }
      if (!wsId) return;

      const item = findWorkspaceItem(workspace.items, wsId);
      const title = item?.kind === "Connection" ? item.config.display_name : "Query";
      const tabId = createTab(wsId, { sql, title, isExecuting: true, initialDatabase: database });
      onActiveConnectionChange(connId);

      try {
        const result = await run(
          "executeQuery",
          () => executeQuery(connId, tabId, sql, database ?? null),
          { toastOnError: false }
        );
        updateTab(tabId, {
          queryResults: result.results,
          queryMessages: result.messages ?? null,
          queryError: result.error ?? null,
          totalExecutionTimeMs: result.total_execution_time_ms,
          isExecuting: false,
          executedSql: sql,
          ...(result.transaction ? { tx: { status: result.transaction, connectionId: connId } } : {}),
        });
      } catch (e) {
        updateTab(tabId, { queryError: normalizeError(e, "Query failed"), isExecuting: false });
      }
    },
    [activeConnections, workspace.items, onActiveConnectionChange, updateTab, createTab, run]
  );

  // --- Wyszukiwarka obiektow (Ctrl+T) ---

  const closeObjectSearch = useCallback(() => setShowObjectSearch(false), []);

  const handleSearchPick = useCallback(
    async (item: SearchItem, mode: SearchPickMode, insertText: string) => {
      if (mode === "insert") {
        const editor = activeTabRef.current ? sqlEditorRef.current : null;
        if (editor?.insertText) {
          editor.insertText(insertText);
        } else {
          await navigator.clipboard.writeText(insertText).catch(() => {});
          showToast(`Copied "${insertText}" to clipboard`, "success", 2000);
        }
        return;
      }
      try {
        if (item.kind === "database") {
          createTab(item.workspaceId, { initialDatabase: item.database });
        } else if (item.kind === "table" || item.kind === "view") {
          const sql = await runSilent("buildSelectQuery", () =>
            buildSelectQuery(item.connectionId, item.schema, item.name, 100)
          );
          await executeDirectQuery(sql, item.connectionId, item.database);
        } else {
          const sql = await runSilent("getRoutineDefinition", () =>
            getRoutineDefinition(item.connectionId, item.database, item.schema, item.name)
          );
          createTab(item.workspaceId, { sql, title: item.name, initialDatabase: item.database });
        }
      } catch (e) {
        showToast(formatError(normalizeError(e, `Failed to open ${item.name}`)), "error", 3500);
      }
    },
    [createTab, executeDirectQuery, runSilent, showToast]
  );

  // Auto-create tab when a new connection is established
  const prevLastConnectedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!lastConnectedId || lastConnectedId === prevLastConnectedRef.current) return;
    prevLastConnectedRef.current = lastConnectedId;
    // Only create tab if none exists for this connection yet
    const existing = tabs.find((t) => t.workspaceId === lastConnectedId);
    if (!existing) {
      createTab(lastConnectedId);
    }
  }, [lastConnectedId, tabs, createTab]);

  // --- Open SQL file ---

  const LARGE_FILE_THRESHOLD = 5 * 1024 * 1024; // 5MB — Monaco: disable syntax
  const TEXTAREA_THRESHOLD = 50 * 1024 * 1024; // 50MB — skip Monaco, use textarea

  const handleOpenSql = useCallback(async () => {
    const filePath = await open({
      filters: [{ name: "SQL", extensions: ["sql"] }],
    });
    if (!filePath) return;

    const selected = Array.isArray(filePath) ? filePath[0] : filePath;
    if (!selected) return;
    const path = typeof selected === "string" ? selected : (selected as { path: string }).path;
    if (!path) return;

    // Find a connection context before doing IO
    let wsId: string | null = null;
    if (activeTab) {
      wsId = activeTab.workspaceId;
    } else {
      const firstKey = activeConnections.keys().next();
      if (!firstKey.done) wsId = firstKey.value;
    }

    if (!wsId) {
      showToast("No active connection. Connect to a database first.", "warning", 2500);
      return;
    }

    // Check file size before loading
    const size = await runSilent("fileSize", () => fileSize(path));
    const sizeMB = (size / (1024 * 1024)).toFixed(1);
    const isLarge = size > LARGE_FILE_THRESHOLD;
    const useTextarea = size > TEXTAREA_THRESHOLD;

    if (isLarge) {
      const msg = useTextarea
        ? `File is ${sizeMB} MB. It will open in textarea mode (without Monaco). Open?`
        : `File is ${sizeMB} MB. Syntax highlighting will be disabled. Open?`;
      const confirmed = await ask(msg, { title: "Large file", kind: "warning" });
      if (!confirmed) return;
    }

    setIsOpeningFile(true);
    try {
      // Raw bytes over IPC for large files — bypasses JSON serialization
      const buffer = await runSilent("readFileRaw", () => readFileRaw(path));
      const content = new TextDecoder("utf-8").decode(buffer);
      const fileName = path.split(/[/\\]/).pop() ?? "query.sql";
      const newTabId = createTab(wsId, { sql: content, title: fileName, isLargeFile: isLarge, useTextarea });
      updateTab(newTabId, { filePath: path });
    } catch (e) {
      const err = normalizeError(e, "Failed to load file");
      showToast(`Failed to load file: ${formatError(err)}`, "error", 3500);
    } finally {
      setIsOpeningFile(false);
    }
  }, [activeTab, activeConnections, createTab, updateTab, showToast, runSilent]);

  // --- Save / Save As ---

  const handleSaveAs = useCallback(async () => {
    if (!activeTab) return;

    const filePath = await save({
      defaultPath: activeTab.filePath ?? activeTab.title,
      filters: [{ name: "SQL", extensions: ["sql"] }],
    });
    if (!filePath) return;

    const content = sqlEditorRef.current?.getContent() ?? activeTab.sqlContent;
    await runSilent(
      "writeFile",
      () => writeFile(filePath, content)
    );

    const fileName = filePath.split(/[/\\]/).pop() ?? "query.sql";
    updateTab(activeTab.id, { filePath, title: fileName });
  }, [activeTab, updateTab, runSilent]);

  const handleSave = useCallback(async () => {
    if (!activeTab) return;

    if (!activeTab.filePath) {
      handleSaveAs();
      return;
    }

    const content = sqlEditorRef.current?.getContent() ?? activeTab.sqlContent;
    await runSilent(
      "writeFile",
      () => writeFile(activeTab.filePath!, content)
    );
  }, [activeTab, handleSaveAs, runSilent]);

  // --- New SQL: nowa karta na polaczeniu aktywnej karty / zaznaczonym w drzewie / pierwszym aktywnym ---

  const handleNewSql = useCallback(() => {
    let wsId: string | null = activeTab?.workspaceId ?? null;
    if (!wsId && selectedWorkspaceId) {
      const item = findWorkspaceItem(workspace.items, selectedWorkspaceId);
      if (item?.kind === "Connection") wsId = item.id;
    }
    if (!wsId) {
      const first = activeConnections.keys().next();
      if (!first.done) wsId = first.value;
    }
    if (!wsId) {
      showToast("No connection. Add or connect to a database first.", "warning", 2500);
      return;
    }
    createTab(wsId);
  }, [activeTab, selectedWorkspaceId, workspace.items, activeConnections, createTab, showToast]);

  // --- Screenshot: capture right panel to clipboard ---

  const captureScreenshot = useCallback(async () => {
    const el = captureRef.current;
    if (!el) return;

    try {
      const bgColor = getComputedStyle(document.documentElement).getPropertyValue("--color-bg-app").trim();
      const { toBlob } = await import("html-to-image");
      const blob = await toBlob(el, {
        backgroundColor: bgColor || "#1e1e2e",
        pixelRatio: 2,
      });
      if (!blob) {
        showToast("Failed to create image", "error");
        return;
      }

      await navigator.clipboard.write([
        new ClipboardItem({ "image/png": blob }),
      ]);
      showToast("Copied to clipboard!", "success");
    } catch (e) {
      console.error("Screenshot failed:", e);
      showToast("Error — try saving to a file", "error");
    }
  }, [showToast]);

  // --- Transakcje kart ---

  /** COMMIT/ROLLBACK w sesji karty. true = transakcji juz nie ma i bez bledu. */
  const endTx = useCallback(
    async (tab: EditorTab, commit: boolean): Promise<boolean> => {
      const runtimeId = activeConnectionsRef.current.get(tab.workspaceId);
      if (!runtimeId) return true;
      let res: EndTransactionResult;
      try {
        res = await run("endTransaction", () => endTransaction(runtimeId, tab.id, commit));
      } catch {
        // Blad polaczenia (toast z run) — wynik COMMIT nieznany, stan karty bez zmian
        return false;
      }
      updateTab(tab.id, { tx: { status: res.status, connectionId: runtimeId } });
      if (res.error) {
        const verb = commit ? "Commit" : "Rollback";
        const after =
          res.status === "idle"
            ? " — the transaction was rolled back"
            : res.status === "failed"
              ? " — the transaction is aborted, roll it back"
              : "";
        showToast(`${verb} failed${after}: ${formatError(res.error)}`, "error", 8000);
        return false;
      }
      showToast(commit ? "Transaction committed" : "Transaction rolled back", "success");
      return res.status === "idle";
    },
    [run, updateTab, showToast]
  );

  const [isEndingTx, setIsEndingTx] = useState(false);
  const handleEndTx = useCallback(
    async (commit: boolean) => {
      const tab = activeTabRef.current;
      if (!tab) return;
      setIsEndingTx(true);
      try {
        await endTx(tab, commit);
      } finally {
        setIsEndingTx(false);
      }
    },
    [endTx]
  );

  /** Przed zamknieciem sesji (rozlaczenie, usuniecie polaczenia): otwarte transakcje zostana wycofane. */
  const confirmDropTransactions = useCallback(async (workspaceIds: string[]) => {
    const ids = new Set(workspaceIds);
    const conns = activeConnectionsRef.current;
    const open = tabsRef.current.filter((t) => ids.has(t.workspaceId) && openTx(t, conns));
    if (open.length === 0) return true;
    return ask(`${txListText(open)}\n\nDisconnecting rolls ${open.length === 1 ? "it" : "them"} back.`, {
      title: "Open transaction",
      kind: "warning",
      okLabel: "Roll back and disconnect",
      cancelLabel: "Cancel",
    });
  }, []);

  const handleTreeDisconnect = useCallback(
    async (workspaceId: string) => {
      if (await confirmDropTransactions([workspaceId])) onDisconnect(workspaceId);
    },
    [confirmDropTransactions, onDisconnect]
  );

  const handleTreeDeleteItem = useCallback(
    async (id: string) => {
      const item = findWorkspaceItem(workspace.items, id);
      const ids = !item ? [] : item.kind === "Connection" ? [item.id] : collectConnectionIds(item.children);
      if (await confirmDropTransactions(ids)) onDeleteItem(id);
    },
    [workspace.items, confirmDropTransactions, onDeleteItem]
  );

  // Zamkniecie okna: serwer wycofa otwarte transakcje — pytamy jak przy rozlaczeniu
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    getCurrentWindow()
      .onCloseRequested(async (event) => {
        const conns = activeConnectionsRef.current;
        const open = tabsRef.current.filter((t) => openTx(t, conns));
        if (open.length === 0) return;
        const exit = await ask(`${txListText(open)}\n\nExiting rolls ${open.length === 1 ? "it" : "them"} back.`, {
          title: "Open transaction",
          kind: "warning",
          okLabel: "Roll back and exit",
          cancelLabel: "Cancel",
        });
        if (!exit) event.preventDefault();
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch((e) => console.error("onCloseRequested failed:", e));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  /** Zamkniecie karty z otwarta transakcja: Commit / Roll back / Cancel. false = karta zostaje. */
  const settleTabTransaction = useCallback(
    async (tab: EditorTab): Promise<boolean> => {
      const status = openTx(tab, activeConnectionsRef.current);
      if (!status) return true;
      if (tab.isExecuting || status === "failed") {
        // W trakcie zapytania COMMIT czekalby na jego koniec; przerwanej transakcji nie da sie zatwierdzic
        const ok = await ask(
          tab.isExecuting
            ? `"${tab.title}" has an open transaction and a running query.\n\nClosing cancels the query and rolls the transaction back.`
            : `"${tab.title}" has a transaction aborted by an error.\n\nClosing rolls it back.`,
          { title: "Open transaction", kind: "warning", okLabel: "Roll back and close", cancelLabel: "Cancel" }
        );
        return ok;
      }
      const answer = await message(
        `"${tab.title}" has an open transaction with uncommitted changes.\n\nCommit or roll it back before closing the tab?`,
        {
          title: "Open transaction",
          kind: "warning",
          buttons: { yes: "Commit", no: "Roll back", cancel: "Cancel" },
        }
      );
      // Zaleznie od platformy wynik to klucz przycisku albo jego etykieta
      const commit = answer === "Yes" || answer === "Commit";
      const rollback = answer === "No" || answer === "Roll back";
      if (!commit && !rollback) return false;
      return endTx(tab, commit);
    },
    [endTx]
  );

  const closeTabWithCleanup = useCallback(
    async (tabId: string) => {
      const tab = tabs.find((t) => t.id === tabId);
      if (tab && !(await settleTabTransaction(tab))) return;
      const runtimeId = tab ? activeConnections.get(tab.workspaceId) : undefined;
      if (tab && runtimeId) {
        if (tab.isExecuting) {
          try {
            await runSilent("cancelQuery", () => cancelQuery(runtimeId, tab.id));
          } catch {
            // Query may have already finished/disconnected; close tab regardless.
          }
        }
        // Zwolnij dedykowane polaczenie karty (konczy tez jej otwarta transakcje)
        runSilent("closeQuerySession", () => closeQuerySession(runtimeId, tab.id)).catch(() => {});
      }
      closeTab(tabId);
      disposeTabModel(tabId);
    },
    [tabs, activeConnections, runSilent, closeTab, settleTabTransaction]
  );

  // --- Keyboard shortcuts: Ctrl+W (close tab), Ctrl+T (go to object), Ctrl+N (new tab same connection), Ctrl+O (open SQL), Ctrl+S (save), Ctrl+Shift+S (save as), Ctrl+Shift+X (screenshot) ---

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key === "w") {
        e.preventDefault();
        if (activeTabId) void closeTabWithCleanup(activeTabId);
      }
      if (e.ctrlKey && !e.shiftKey && e.key === "t") {
        e.preventDefault();
        setShowObjectSearch((v) => !v);
      }
      if (e.ctrlKey && !e.shiftKey && e.key === "n") {
        e.preventDefault();
        handleNewSql();
      }
      if (e.ctrlKey && e.key === "o") {
        e.preventDefault();
        handleOpenSql();
      }
      if (e.ctrlKey && e.shiftKey && e.key === "S") {
        e.preventDefault();
        handleSaveAs();
      }
      if (e.ctrlKey && !e.shiftKey && e.key === "s") {
        e.preventDefault();
        handleSave();
      }
      if (e.ctrlKey && e.shiftKey && e.key === "X") {
        e.preventDefault();
        captureScreenshot();
      }
      if (e.altKey && e.key === "1") {
        e.preventDefault();
        setSidebarVisible((v) => !v);
      }
      if (e.ctrlKey && e.key === "Tab" && tabs.length > 1) {
        e.preventDefault();
        const idx = tabs.findIndex((t) => t.id === activeTabId);
        const next = e.shiftKey
          ? (idx - 1 + tabs.length) % tabs.length
          : (idx + 1) % tabs.length;
        setActiveTabId(tabs[next].id);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [activeTabId, activeTab, tabs, closeTabWithCleanup, handleNewSql, handleOpenSql, handleSave, handleSaveAs, captureScreenshot, setActiveTabId]);

  useEffect(() => {
    if (showSettings) {
      settingsTriggerRef.current = document.activeElement as HTMLElement | null;
      return;
    }
    const el = settingsTriggerRef.current;
    if (el) el.focus();
  }, [showSettings]);

  // --- Resize handlers ---

  // Resize: w trakcie przeciagania styl ustawiany bezposrednio w DOM (bez re-renderu calego layoutu
  // na kazdy ruch myszy), stan React zapisywany raz — przy puszczeniu.
  const startSidebarResize = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const el = sidebarRef.current;
      if (!el) return;
      const startX = e.clientX;
      const startWidth = sidebarWidth;
      let width = startWidth;

      const onMouseMove = (e: MouseEvent) => {
        width = Math.max(200, Math.min(600, startWidth + e.clientX - startX));
        el.style.width = `${width}px`;
      };
      const onMouseUp = () => {
        document.removeEventListener("mousemove", onMouseMove);
        document.removeEventListener("mouseup", onMouseUp);
        setSidebarWidth(width);
      };
      document.addEventListener("mousemove", onMouseMove);
      document.addEventListener("mouseup", onMouseUp);
    },
    [sidebarWidth]
  );

  const startEditorResize = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const container = (e.target as HTMLElement).parentElement;
      const el = editorPaneRef.current;
      if (!container || !el) return;
      const rect = container.getBoundingClientRect();
      const startY = e.clientY;
      const startPct = editorHeight;
      let pct = startPct;

      const onMouseMove = (e: MouseEvent) => {
        const deltaPct = ((e.clientY - startY) / rect.height) * 100;
        pct = Math.max(15, Math.min(85, startPct + deltaPct));
        el.style.height = `${pct}%`;
      };
      const onMouseUp = () => {
        document.removeEventListener("mousemove", onMouseMove);
        document.removeEventListener("mouseup", onMouseUp);
        setEditorHeight(pct);
      };
      document.addEventListener("mousemove", onMouseMove);
      document.addEventListener("mouseup", onMouseUp);
    },
    [editorHeight]
  );

  // Derive connectionId, connectionName and engine for active tab
  const tabConnectionId = activeTab ? activeConnections.get(activeTab.workspaceId) ?? null : null;
  const tabConnectionName = activeTab?.title ?? "";
  const tabEngine = activeTab ? connConfigs.get(activeTab.workspaceId)?.engine : undefined;

  const handleCancelQuery = useCallback(async () => {
    if (!tabConnectionId || !activeTab) return;
    setIsCancellingQuery(true);
    try {
      await run("cancelQuery", () => cancelQuery(tabConnectionId, activeTab.id), {
        successMessage: "Cancellation requested.",
        toastOnSuccess: true,
      });
    } finally {
      setIsCancellingQuery(false);
    }
  }, [tabConnectionId, activeTab, run]);

  const openNewConnection = useCallback(() => {
    setEditingWorkspaceId(null);
    setConnectionTargetFolderId(getTargetFolderId());
    setShowConnectionDialog(true);
  }, [getTargetFolderId]);

  const engineFor = (workspaceId: string) => connConfigs.get(workspaceId)?.engine;
  const colorFor = (workspaceId: string) => connConfigs.get(workspaceId)?.color;
  const tabColor = activeTab ? colorFor(activeTab.workspaceId) : undefined;
  const tabColorHex = connectionColorHex(tabColor);

  const isExecuting = !!activeTab?.isExecuting;
  const activeTx = activeTab ? openTx(activeTab, activeConnections) : null;

  return (
    <div className="h-screen w-screen flex flex-col bg-bg-app text-text-primary">
      {/* Main toolbar */}
      <header className="h-11 flex items-center gap-1 px-2 bg-bg-header shrink-0 select-none">
        <div className="flex items-center gap-2 pl-1 pr-2">
          <AppLogo size={22} />
          <span className="font-semibold text-[13px] tracking-tight">Sukul</span>
        </div>
        <TopMenu
          onNewSql={handleNewSql}
          onOpenSql={handleOpenSql}
          onSave={handleSave}
          onSaveAs={handleSaveAs}
          onFormatSql={activeTab && !activeTab.isLargeFile && !activeTab.useTextarea
            ? () => sqlEditorRef.current?.formatSql?.()
            : undefined}
          onScreenshot={activeTab ? captureScreenshot : undefined}
        />

        {activeTab && (
          <>
            <div className="w-px h-5 bg-text-primary/10 mx-1.5" />
            <div
              className="flex items-center gap-2 h-7 px-2 rounded-md text-[13px] min-w-0"
              style={tabColorHex ? { background: `color-mix(in srgb, ${tabColorHex} 22%, transparent)`, boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${tabColorHex} 55%, transparent)` } : undefined}
            >
              <EngineBadge engine={tabEngine} size={18} dimmed={!tabConnectionId} />
              <span className="font-medium truncate max-w-[260px]">{tabConnectionName}</span>
              <span
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${tabConnectionId ? "bg-success" : "bg-text-muted"}`}
                title={tabConnectionId ? "Connected" : "Disconnected"}
              />
            </div>
          </>
        )}

        <div className="ml-auto flex items-center gap-0.5">
          {activeTab && (
            <>
              <button
                className="tool-btn pr-2.5"
                onClick={() => sqlEditorRef.current?.execute?.()}
                disabled={isExecuting}
                title="Run statement at cursor or selection (Ctrl+Enter)"
              >
                <PlayIcon size={16} className="text-success" />
                <span className="text-[13px]">Run</span>
              </button>
              <button
                className="tool-btn pr-2.5"
                onClick={() => (sqlEditorRef.current?.executeAll ?? sqlEditorRef.current?.execute)?.()}
                disabled={isExecuting}
                title="Run whole script (F5 / Ctrl+Shift+Enter)"
              >
                <PlayAllIcon size={16} className="text-success" />
                <span className="text-[13px]">Script</span>
              </button>
              <button
                className="tool-btn"
                onClick={() => sqlEditorRef.current?.explain?.()}
                disabled={isExecuting || !!activeTab.useTextarea}
                title="Explain execution plan"
              >
                <PlanIcon size={16} />
              </button>
              <button
                className="tool-btn"
                onClick={handleCancelQuery}
                disabled={!isExecuting || !tabConnectionId || isCancellingQuery}
                title="Cancel running query"
              >
                <StopIcon size={15} className={isExecuting ? "text-error" : ""} />
              </button>
              {activeTx && (
                <>
                  <div className="w-px h-5 bg-text-primary/10 mx-1.5" />
                  <button
                    className="tool-btn pr-2.5"
                    onClick={() => void handleEndTx(true)}
                    disabled={isExecuting || isEndingTx || activeTx === "failed"}
                    title={
                      activeTx === "failed"
                        ? "The transaction was aborted by an error — it can only be rolled back"
                        : "Commit the open transaction of this tab"
                    }
                  >
                    <CheckIcon size={15} className="text-success" />
                    <span className="text-[13px]">Commit</span>
                  </button>
                  <button
                    className="tool-btn pr-2.5"
                    onClick={() => void handleEndTx(false)}
                    disabled={isExecuting || isEndingTx}
                    title="Roll back the open transaction of this tab"
                  >
                    <UndoIcon size={15} className="text-error" />
                    <span className="text-[13px]">Rollback</span>
                  </button>
                </>
              )}
              <div className="w-px h-5 bg-text-primary/10 mx-1.5" />
            </>
          )}
          <button className="tool-btn pr-2.5" onClick={openNewConnection} title="New connection">
            <PlusIcon size={16} />
            <span className="text-[13px]">New Connection</span>
          </button>
          <button className="tool-btn" onClick={handleOpenSettings} title="Settings">
            <SettingsIcon size={16} />
          </button>
        </div>
      </header>

      {/* Main content */}
      <div className="flex-1 flex min-h-0 pr-1.5 pt-1.5">
        {/* Tool window strip */}
        <nav className="w-11 flex flex-col items-center gap-1 shrink-0">
          <button
            className="tool-btn h-8 w-8"
            data-active={sidebarVisible}
            onClick={() => setSidebarVisible((v) => !v)}
            title="Explorer (Alt+1)"
          >
            <DatabaseIcon size={17} />
          </button>
          <button className="tool-btn h-8 w-8" onClick={handleNewSql} title="New SQL (Ctrl+N)">
            <FilePlusIcon size={17} />
          </button>
          <button className="tool-btn h-8 w-8" onClick={openNewConnection} title="New connection">
            <PlugIcon size={17} />
          </button>
          <button className="tool-btn h-8 w-8" onClick={handleOpenSql} title="Open SQL file (Ctrl+O)">
            <FileIcon size={17} />
          </button>
          <div className="mt-auto mb-1.5 flex flex-col items-center gap-1">
            <button className="tool-btn h-8 w-8" onClick={handleOpenSettings} title="Settings">
              <SettingsIcon size={17} />
            </button>
          </div>
        </nav>

        {/* Left sidebar */}
        {sidebarVisible && (
          <>
            <div ref={sidebarRef} className="island shrink-0 mb-1.5" style={{ width: sidebarWidth }}>
              <DatabaseTree
                workspace={workspace}
                activeConnections={activeConnections}
                activeConnectionId={activeConnectionId}
                selectedWorkspaceId={selectedWorkspaceId}
                onSelectedChange={onSelectedWorkspaceIdChange}
                onConnect={onConnect}
                onDisconnect={handleTreeDisconnect}
                onAddFolder={onAddFolder}
                onRenameFolder={onRenameFolder}
                onDeleteItem={handleTreeDeleteItem}
                onMoveItem={onMoveItem}
                onToggleFolder={onToggleFolder}
                onNewConnection={handleTreeNewConnection}
                onServerClick={handleServerClick}
                onNewQuery={handleNewQuery}
                onTableSelect={handleTableSelect}
                onOpenScript={handleOpenScript}
                onExecuteQuery={executeDirectQuery}
                onSaveConnection={onSaveConnection}
                onEditConnection={handleTreeEditConnection}
                lastConnectedId={lastConnectedId}
                onLastConnectedHandled={onLastConnectedHandled}
              />
            </div>
            <div className="resize-h" onMouseDown={startSidebarResize} />
          </>
        )}

        {/* Right side */}
        <div ref={captureRef} className="flex-1 flex flex-col min-w-0 relative">
          {/* File loading overlay */}
          {isOpeningFile && (
            <div className="absolute inset-0 z-40 flex items-center justify-center bg-bg-app/70 rounded-[10px]">
              <div className="flex flex-col items-center gap-2">
                <div className="w-6 h-6 border-2 border-accent border-t-transparent rounded-full animate-spin" />
                <span className="text-text-secondary text-xs">Loading file...</span>
              </div>
            </div>
          )}

          {activeTab ? (
            <>
              <div ref={editorPaneRef} className="island flex flex-col" style={{ height: `${editorHeight}%` }}>
                {/* Tab bar */}
                <div className="h-10 flex items-center gap-0.5 px-1.5 border-b border-border shrink-0 overflow-x-auto overflow-y-hidden">
                  {tabs.map((tab) => {
                    const isActive = tab.id === activeTabId;
                    const isConnected = activeConnections.has(tab.workspaceId);
                    const colorHex = connectionColorHex(colorFor(tab.workspaceId));
                    const tx = openTx(tab, activeConnections);
                    return (
                      <div
                        key={tab.id}
                        className={`group relative flex items-center gap-1.5 h-7 pl-2 pr-1 rounded-md text-[12.5px] cursor-pointer shrink-0 select-none transition-colors
                          ${isActive ? "bg-bg-elevated text-text-primary" : "text-text-secondary hover:bg-bg-elevated/60 hover:text-text-primary"}`}
                        onClick={() => switchTab(tab.id)}
                        onMouseDown={(e) => {
                          if (e.button === 1) {
                            e.preventDefault();
                            void closeTabWithCleanup(tab.id);
                          }
                        }}
                        title={tab.filePath ?? tab.title}
                        style={colorHex ? { boxShadow: `inset 2px 0 0 ${colorHex}` } : undefined}
                      >
                        {tab.isExecuting ? (
                          <span className="w-3.5 h-3.5 flex items-center justify-center">
                            <span className="w-3 h-3 border-[1.5px] border-accent border-t-transparent rounded-full animate-spin" />
                          </span>
                        ) : tab.filePath ? (
                          <FileIcon size={14} className={isConnected ? "text-accent" : "text-text-muted"} />
                        ) : (
                          <EngineBadge engine={engineFor(tab.workspaceId)} size={14} dimmed={!isConnected} />
                        )}
                        <span className={`truncate max-w-[180px] ${!isConnected ? "italic opacity-70" : ""}`}>
                          {tab.title}
                        </span>
                        {tx && (
                          <span
                            className={`px-1 rounded text-[10px] font-semibold leading-[15px] shrink-0 ${
                              tx === "failed" ? "bg-error/20 text-error" : "bg-warning/20 text-warning"
                            }`}
                            title={
                              tx === "failed"
                                ? "Transaction aborted by an error — roll it back"
                                : "Open transaction — uncommitted changes, locks held"
                            }
                          >
                            TX
                          </span>
                        )}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            void closeTabWithCleanup(tab.id);
                          }}
                          className={`w-5 h-5 flex items-center justify-center rounded text-text-muted hover:text-text-primary hover:bg-text-primary/10 cursor-pointer
                            ${isActive ? "" : "opacity-0 group-hover:opacity-100"}`}
                          title="Close (Ctrl+W)"
                        >
                          <CloseIcon size={12} />
                        </button>
                        {isActive && (
                          <span className="absolute left-2 right-2 -bottom-[5px] h-[2px] rounded-full bg-accent" />
                        )}
                      </div>
                    );
                  })}
                  <button
                    className="tool-btn h-7 min-w-7 ml-0.5"
                    onClick={handleNewSql}
                    title="New SQL (Ctrl+N)"
                  >
                    <PlusIcon size={14} />
                  </button>
                </div>

                {/* SQL Editor */}
                <div className="flex-1 min-h-0">
                  {activeTab.useTextarea ? (
                    <PlainTextEditor
                      ref={sqlEditorRef}
                      queryId={activeTab.id}
                      value={activeTab.sqlContent}
                      connectionId={tabConnectionId}
                      connectionName={tabConnectionName}
                      onQueryResult={handleQueryResult}
                      onQueryError={handleQueryError}
                      onExecutingChange={handleExecutingChange}
                      onRequestConnect={handleRequestConnect}
                      engine={tabEngine}
                    />
                  ) : (
                    <Suspense fallback={<EditorFallback />}>
                    <SqlEditor
                      ref={sqlEditorRef}
                      queryId={activeTab.id}
                      value={activeTab.sqlContent}
                      connectionId={tabConnectionId}
                      connectionName={tabConnectionName}
                      onQueryResult={handleQueryResult}
                      onQueryError={handleQueryError}
                      onExecutingChange={handleExecutingChange}
                      onExplainResult={handleExplainResult}
                      onRequestConnect={handleRequestConnect}
                      isLargeFile={activeTab.isLargeFile}
                      engine={tabEngine}
                      initialDatabase={activeTab.initialDatabase}
                      color={tabColor}
                    />
                    </Suspense>
                  )}
                </div>
              </div>

              {/* Editor/Results resize handle */}
              <div className="resize-v" onMouseDown={startEditorResize} />

              {/* Results panel */}
              <div className="island flex-1 min-h-0 mb-1.5">
                <ResultsPanel
                  results={activeTab.queryResults}
                  messages={activeTab.queryMessages}
                  totalExecutionTimeMs={activeTab.totalExecutionTimeMs}
                  error={activeTab.queryError}
                  onGoToLine={handleGoToLine}
                  explainResult={activeTab.explainResult}
                  executedSql={activeTab.executedSql}
                  engine={tabEngine}
                  isLoading={activeTab.isExecuting}
                  onCancel={tabConnectionId && activeTab.isExecuting ? handleCancelQuery : undefined}
                  isCancelling={isCancellingQuery}
                />
              </div>
            </>
          ) : (
            <div className="island flex-1 mb-1.5 flex items-center justify-center">
              <div className="flex flex-col items-center gap-5 text-center select-none">
                <AppLogo size={56} />
                <div>
                  <div className="text-lg font-semibold">Sukul</div>
                  <div className="text-text-muted text-xs mt-1">PostgreSQL · SQL Server · MySQL</div>
                </div>
                <div className="flex flex-col gap-1 min-w-[280px] text-[13px]">
                  <button className="menu-item" onClick={openNewConnection}>
                    <span className="flex items-center gap-2"><PlusIcon size={14} />New connection</span>
                  </button>
                  <button className="menu-item" onClick={handleNewSql}>
                    <span className="flex items-center gap-2"><FilePlusIcon size={14} />New SQL</span>
                    <span className="menu-shortcut">Ctrl+N</span>
                  </button>
                  <button className="menu-item" onClick={handleOpenSql}>
                    <span className="flex items-center gap-2"><FileIcon size={14} />Open SQL file</span>
                    <span className="menu-shortcut">Ctrl+O</span>
                  </button>
                  <div className="menu-item pointer-events-none text-text-muted!">
                    <span className="flex items-center gap-2"><ServerIcon size={14} />Click a server in Explorer to query</span>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Status bar */}
      <footer className="h-7 flex items-center gap-3 px-3 text-[12px] text-text-secondary bg-bg-app shrink-0 select-none">
        <div className="flex items-center gap-1 min-w-0">
          {activeTab ? (
            <>
              <span className="truncate">{tabConnectionName}</span>
              <ChevronRightIcon size={11} className="text-text-muted shrink-0" />
              <span className="truncate text-text-primary">{activeTab.title}</span>
            </>
          ) : (
            <span className="text-text-muted">No query tab open</span>
          )}
        </div>
        {activeTab && (
          <div className="flex items-center gap-1.5 min-w-0">
            {activeTab.isExecuting ? (
              <>
                <span className="w-3 h-3 border-[1.5px] border-accent border-t-transparent rounded-full animate-spin" />
                <span>Executing…</span>
              </>
            ) : activeTab.queryError ? (
              <>
                <AlertIcon size={13} className="text-error" />
                <span className="text-error">
                  {activeTab.queryResults?.length ? "Completed with errors" : "Query failed"}
                </span>
              </>
            ) : activeTab.queryResults ? (
              <>
                <CheckIcon size={13} className="text-success" />
                <span>{summarizeResults(activeTab.queryResults)}</span>
                <span className="text-text-muted">· {formatDuration(activeTab.totalExecutionTimeMs)}</span>
              </>
            ) : null}
          </div>
        )}
        {activeTx && (
          <span className={`flex items-center gap-1.5 ${activeTx === "failed" ? "text-error" : "text-warning"}`}>
            <span className={`w-1.5 h-1.5 rounded-full ${activeTx === "failed" ? "bg-error" : "bg-warning"}`} />
            {activeTx === "failed" ? "Transaction aborted — roll back" : "Transaction open"}
          </span>
        )}
        <div className="ml-auto flex items-center gap-4">
          {tabColorHex && <span className="w-2 h-2 rounded-full" style={{ backgroundColor: tabColorHex }} />}
          {tabEngine && <span>{engineName(tabEngine)}</span>}
          <span className="flex items-center gap-1.5">
            <span className={`w-1.5 h-1.5 rounded-full ${activeConnections.size > 0 ? "bg-success" : "bg-text-muted"}`} />
            {activeConnections.size} connected
          </span>
          <span>UTF-8</span>
        </div>
      </footer>

      {/* Settings modal */}
      {showSettings && <SettingsModal onClose={() => setShowSettings(false)} />}

      {/* Go to object (Ctrl+T) */}
      {showObjectSearch && (
        <Suspense fallback={null}>
          <ObjectSearch
            workspace={workspace}
            activeConnections={activeConnections}
            activeWorkspaceId={activeTab?.workspaceId ?? null}
            activeDatabase={activeTab?.initialDatabase}
            onPick={handleSearchPick}
            onClose={closeObjectSearch}
          />
        </Suspense>
      )}

      {/* Connection dialog */}
          {showConnectionDialog && (
            <ConnectionDialog
              editingConnection={
                editingWorkspaceId
                  ? (findWorkspaceItem(workspace.items, editingWorkspaceId) as
                      | { kind: "Connection"; config: SavedConnectionConfig }
                      | null
                    )?.config
                  : undefined
              }
              onSave={(config) => {
                if (editingWorkspaceId) {
                  onEditConnection(editingWorkspaceId, config);
                } else {
                  onSaveConnection(config, connectionTargetFolderId);
                }
                setShowConnectionDialog(false);
                setEditingWorkspaceId(null);
              }}
              onSaveAndConnect={(config) => {
                if (editingWorkspaceId) {
                  onEditConnection(editingWorkspaceId, config);
                  // After edit, user needs to manually reconnect
                } else {
                  onSaveAndConnect(config, connectionTargetFolderId);
                }
                setShowConnectionDialog(false);
                setEditingWorkspaceId(null);
              }}
              onClose={() => {
                setShowConnectionDialog(false);
                setEditingWorkspaceId(null);
              }}
            />
          )}
    </div>
  );
}
