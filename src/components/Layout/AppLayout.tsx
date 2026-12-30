import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import {
  buildSelectQuery,
  cancelQuery,
  closeQuerySession,
  executeQuery,
  getRoutineDefinition,
} from "../../api/tauri";
import { PlainTextEditor } from "../Editor/PlainTextEditor";
import type { SqlEditorHandle } from "../Editor/SqlEditor";
import { disposeTabModel } from "../Editor/editorModels";
import { pruneSchemaCaches } from "../Editor/schemaMetadata";
import { EditorTabBar } from "./EditorTabBar";
import { MainToolbar } from "./MainToolbar";
import { StatusBar } from "./StatusBar";
import { ToolStrip } from "./ToolStrip";
import { WelcomeScreen } from "./WelcomeScreen";
import { ResultsPanel } from "../Results/ResultsPanel";
import type { SearchItem, SearchPickMode } from "../Search/ObjectSearch";
import { SettingsModal } from "../Settings/SettingsModal";
import { ConnectionDialog } from "../Sidebar/ConnectionDialog";
import { DatabaseTree } from "../Sidebar/DatabaseTree";
import { useToast } from "../ToastHost";
import { useAppShortcuts } from "../../hooks/useAppShortcuts";
import { useEditorResize, useSidebarResize } from "../../hooks/usePaneResize";
import { useScreenshot } from "../../hooks/useScreenshot";
import { useSqlFiles } from "../../hooks/useSqlFiles";
import { useTabTransactions } from "../../hooks/useTabTransactions";
import { useTabs } from "../../hooks/useTabs";
import { useTauriCommand } from "../../hooks/useTauriCommand";
import type { DbError, MultiQueryResult, SavedConnectionConfig, Workspace } from "../../types/database";
import { connectionColorHex } from "../../utils/connectionColors";
import { formatError, normalizeError } from "../../utils/errors";
import { openTx } from "../../utils/transactions";
import { collectConnectionIds, connectionSessionChanged, findWorkspaceItem } from "../../utils/workspace";

const MAX_EXECUTED_SQL = 100_000;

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

  const { isEndingTx, txPatch, refreshTx, handleEndTx, confirmDropTransactions, settleTabTransaction } =
    useTabTransactions({ tabsRef, activeConnectionsRef, updateTab });

  const [showConnectionDialog, setShowConnectionDialog] = useState(false);
  const [connectionTargetFolderId, setConnectionTargetFolderId] = useState<string | null>(null);
  const [editingWorkspaceId, setEditingWorkspaceId] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showObjectSearch, setShowObjectSearch] = useState(false);
  const settingsTriggerRef = useRef<HTMLElement | null>(null);

  const [isCancellingQuery, setIsCancellingQuery] = useState(false);

  const { sidebarWidth, sidebarRef, startSidebarResize } = useSidebarResize(300);
  const [sidebarVisible, setSidebarVisible] = useState(true);
  const toggleSidebar = useCallback(() => setSidebarVisible((v) => !v), []);
  const { editorHeight, editorPaneRef, startEditorResize } = useEditorResize(40);

  const captureRef = useRef<HTMLDivElement>(null);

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
      updateTab(id, {
        ...txPatch(id, result?.transaction),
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
    [updateTab, txPatch]
  );

  const handleQueryError = useCallback(
    (id: string, error: DbError | null) => {
      updateTab(id, { queryError: error });
      // Blad polaczenia (Stop = KILL na MSSQL, zerwanie): transakcja karty mogla przepasc
      if (error) void refreshTx(id);
    },
    [updateTab, refreshTx]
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
          ...txPatch(tabId, result.transaction, connId),
        });
      } catch (e) {
        updateTab(tabId, { queryError: normalizeError(e, "Query failed"), isExecuting: false });
      }
    },
    [activeConnections, workspace.items, onActiveConnectionChange, updateTab, createTab, run, txPatch]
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

  const { isOpeningFile, handleOpenSql, handleSave, handleSaveAs } = useSqlFiles({
    activeTab,
    activeConnections,
    editorRef: sqlEditorRef,
    createTab,
    updateTab,
  });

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

  const captureScreenshot = useScreenshot(captureRef);

  // --- Transakcje kart (logika w useTabTransactions) ---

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
      if (await confirmDropTransactions(ids, "Deleting the connection")) onDeleteItem(id);
    },
    [workspace.items, confirmDropTransactions, onDeleteItem]
  );

  /** Zapis edytowanego polaczenia: zmiana parametrow = nowe polaczenie, sesje kart przepadaja.
   *  false = uzytkownik zrezygnowal (okno zostaje otwarte). */
  const saveEditedConnection = useCallback(
    async (workspaceId: string, config: SavedConnectionConfig) => {
      const item = findWorkspaceItem(workspace.items, workspaceId);
      const prev = item?.kind === "Connection" ? item.config : null;
      if (
        connectionSessionChanged(prev, config) &&
        !(await confirmDropTransactions([workspaceId], "Changing the connection settings"))
      ) {
        return false;
      }
      onEditConnection(workspaceId, config);
      return true;
    },
    [workspace.items, confirmDropTransactions, onEditConnection]
  );

  const handleActiveTabEndTx = useCallback(
    (commit: boolean) => void handleEndTx(activeTabRef.current, commit),
    [handleEndTx]
  );

  // Karty w trakcie zamykania: drugi Ctrl+W / klik przy otwartym pytaniu nie pyta ponownie
  const closingTabsRef = useRef(new Set<string>());

  const closeTabWithCleanup = useCallback(
    async (tabId: string) => {
      if (closingTabsRef.current.has(tabId)) return;
      closingTabsRef.current.add(tabId);
      try {
        const before = tabsRef.current.find((t) => t.id === tabId);
        if (before && !(await settleTabTransaction(before))) return;
      } finally {
        closingTabsRef.current.delete(tabId);
      }
      // Stan sprzed pytania mogl sie zmienic (zapytanie skonczone, rozlaczenie)
      const tab = tabsRef.current.find((t) => t.id === tabId);
      const runtimeId = tab ? activeConnectionsRef.current.get(tab.workspaceId) : undefined;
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
    [runSilent, closeTab, settleTabTransaction]
  );

  useAppShortcuts({
    closeTab: () => {
      if (activeTabId) void closeTabWithCleanup(activeTabId);
    },
    toggleSearch: () => setShowObjectSearch((v) => !v),
    newSql: handleNewSql,
    openSql: handleOpenSql,
    saveAs: handleSaveAs,
    save: handleSave,
    screenshot: captureScreenshot,
    toggleSidebar,
    cycleTab: (backwards) => {
      if (tabs.length <= 1) return false;
      const idx = tabs.findIndex((t) => t.id === activeTabId);
      const next = backwards
        ? (idx - 1 + tabs.length) % tabs.length
        : (idx + 1) % tabs.length;
      setActiveTabId(tabs[next].id);
      return true;
    },
  });

  useEffect(() => {
    if (showSettings) {
      settingsTriggerRef.current = document.activeElement as HTMLElement | null;
      return;
    }
    const el = settingsTriggerRef.current;
    if (el) el.focus();
  }, [showSettings]);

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

  const tabColor = activeTab ? connConfigs.get(activeTab.workspaceId)?.color : undefined;
  const tabColorHex = connectionColorHex(tabColor);

  const activeTx = activeTab ? openTx(activeTab, activeConnections) : null;

  return (
    <div className="h-screen w-screen flex flex-col bg-bg-app text-text-primary">
      {/* Main toolbar */}
      <MainToolbar
        editorRef={sqlEditorRef}
        activeTab={activeTab}
        connectionName={tabConnectionName}
        isConnected={!!tabConnectionId}
        engine={tabEngine}
        colorHex={tabColorHex}
        activeTx={activeTx}
        isEndingTx={isEndingTx}
        isCancelling={isCancellingQuery}
        onEndTx={handleActiveTabEndTx}
        onCancelQuery={handleCancelQuery}
        onNewSql={handleNewSql}
        onOpenSql={handleOpenSql}
        onSave={handleSave}
        onSaveAs={handleSaveAs}
        onScreenshot={captureScreenshot}
        onNewConnection={openNewConnection}
        onOpenSettings={handleOpenSettings}
      />

      {/* Main content */}
      <div className="flex-1 flex min-h-0 pr-1.5 pt-1.5">
        {/* Tool window strip */}
        <ToolStrip
          sidebarVisible={sidebarVisible}
          onToggleSidebar={toggleSidebar}
          onNewSql={handleNewSql}
          onNewConnection={openNewConnection}
          onOpenSql={handleOpenSql}
          onOpenSettings={handleOpenSettings}
        />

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
                <EditorTabBar
                  tabs={tabs}
                  activeTabId={activeTabId}
                  activeConnections={activeConnections}
                  connConfigs={connConfigs}
                  onSelect={switchTab}
                  onClose={closeTabWithCleanup}
                  onNewSql={handleNewSql}
                />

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
                  queryId={activeTab.id}
                  isLoading={activeTab.isExecuting}
                  onCancel={tabConnectionId && activeTab.isExecuting ? handleCancelQuery : undefined}
                  isCancelling={isCancellingQuery}
                />
              </div>
            </>
          ) : (
            <WelcomeScreen onNewConnection={openNewConnection} onNewSql={handleNewSql} onOpenSql={handleOpenSql} />
          )}
        </div>
      </div>

      {/* Status bar */}
      <StatusBar
        activeTab={activeTab}
        connectionName={tabConnectionName}
        engine={tabEngine}
        colorHex={tabColorHex}
        activeTx={activeTx}
        connectedCount={activeConnections.size}
      />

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
              onSave={async (config) => {
                if (editingWorkspaceId) {
                  if (!(await saveEditedConnection(editingWorkspaceId, config))) return;
                } else {
                  onSaveConnection(config, connectionTargetFolderId);
                }
                setShowConnectionDialog(false);
                setEditingWorkspaceId(null);
              }}
              onSaveAndConnect={async (config) => {
                if (editingWorkspaceId) {
                  if (!(await saveEditedConnection(editingWorkspaceId, config))) return;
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
