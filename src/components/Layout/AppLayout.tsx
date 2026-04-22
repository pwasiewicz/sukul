import { DatabaseTree } from "../Sidebar/DatabaseTree";
import { SqlEditor, type SqlEditorHandle } from "../Editor/SqlEditor";
import { PlainTextEditor } from "../Editor/PlainTextEditor";
import { ResultsPanel } from "../Results/ResultsPanel";
import { ConnectionDialog } from "../Sidebar/ConnectionDialog";
import { SettingsModal } from "../Settings/SettingsModal";
import { TopMenu } from "./TopMenu";
import type { Workspace, SavedConnectionConfig, DbError, MultiQueryResult } from "../../types/database";
import { useState, useCallback, useEffect, useRef } from "react";
import { ask, open, save } from "@tauri-apps/plugin-dialog";
import { toBlob } from "html-to-image";
import { findWorkspaceItem } from "../../utils/workspace";
import { formatError, normalizeError } from "../../utils/errors";
import { useToast } from "../ToastHost";
import { useTabs } from "../../hooks/useTabs";
import { useTauriCommand } from "../../hooks/useTauriCommand";
import {
  cancelQuery,
  executeQuery,
  fileSize,
  readFileRaw,
  writeFile,
} from "../../api/tauri";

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

  const [showConnectionDialog, setShowConnectionDialog] = useState(false);
  const [connectionTargetFolderId, setConnectionTargetFolderId] = useState<string | null>(null);
  const [editingWorkspaceId, setEditingWorkspaceId] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const settingsTriggerRef = useRef<HTMLElement | null>(null);

  const [isOpeningFile, setIsOpeningFile] = useState(false);
  const [isCancellingQuery, setIsCancellingQuery] = useState(false);

  const [sidebarWidth, setSidebarWidth] = useState(300);
  const [editorHeight, setEditorHeight] = useState(40);

  const captureRef = useRef<HTMLDivElement>(null);

  // --- Tab helpers ---

  const switchTab = useCallback(
    (tabId: string) => {
      // Save large file tab content from Monaco before switching away
      if (activeTab?.isLargeFile && sqlEditorRef.current) {
        updateTab(activeTab.id, { sqlContent: sqlEditorRef.current.getContent() });
      }
      setActiveTabId(tabId);
      const tab = tabs.find((t) => t.id === tabId);
      if (tab) {
        const runtimeId = activeConnections.get(tab.workspaceId);
        if (runtimeId) onActiveConnectionChange(runtimeId);
      }
    },
    [tabs, activeConnections, onActiveConnectionChange, activeTab, updateTab]
  );

  // --- Tab-aware editor callbacks ---

  const sqlEditorRef = useRef<SqlEditorHandle>(null);

  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;

  // For large files: skip syncing onChange→state (avoid 200MB string copies per keystroke)
  const activeTabLargeFileRef = useRef(false);
  activeTabLargeFileRef.current = activeTab?.isLargeFile ?? false;

  const handleEditorChange = useCallback(
    (sql: string) => {
      const id = activeTabIdRef.current;
      if (!id) return;
      if (activeTabLargeFileRef.current) return; // Large file: Monaco is source of truth
      updateTab(id, { sqlContent: sql });
    },
    [updateTab]
  );

  const handleQueryResult = useCallback(
    (result: MultiQueryResult | null) => {
      console.log("[Sukul] handleQueryResult:", result?.results?.length ?? 0, "result set(s)", result);
      const id = activeTabIdRef.current;
      if (id) updateTab(id, {
        queryResults: result?.results ?? null,
        totalExecutionTimeMs: result?.total_execution_time_ms ?? 0,
      });
    },
    [updateTab]
  );

  const handleQueryError = useCallback(
    (error: DbError | null) => {
      const id = activeTabIdRef.current;
      if (id) updateTab(id, { queryError: error });
    },
    [updateTab]
  );

  const handleExecutingChange = useCallback(
    (executing: boolean) => {
      const id = activeTabIdRef.current;
      if (id) updateTab(id, { isExecuting: executing });
    },
    [updateTab]
  );

  const handleExplainResult = useCallback(
    (result: import("../../types/database").ExplainResult | null) => {
      const id = activeTabIdRef.current;
      if (id) updateTab(id, { explainResult: result });
    },
    [updateTab]
  );

  const handleRequestConnect = useCallback(async () => {
    if (!activeTab) return;
    const confirmed = await ask(`Connection "${activeTab.title}" is not active. Connect now?`, {
      title: "Connection",
      kind: "info",
    });
    if (confirmed) onConnect(activeTab.workspaceId);
  }, [activeTab, onConnect]);

  // --- Tree → tab triggers ---

  const handleServerClick = useCallback(
    (workspaceId: string) => {
      createTab(workspaceId);
    },
    [createTab]
  );

  const handleTableSelect = useCallback(
    (sql: string, workspaceId: string, database?: string) => {
      if (activeTab && activeTab.workspaceId === workspaceId) {
        updateTab(activeTab.id, { sqlContent: sql });
      } else {
        const tabId = createTab(workspaceId, { sql });
        if (database) updateTab(tabId, { initialDatabase: database });
      }
    },
    [activeTab, updateTab, createTab]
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
        updateTab(tabId, { queryResults: result.results, totalExecutionTimeMs: result.total_execution_time_ms, isExecuting: false });
      } catch (e) {
        updateTab(tabId, { queryError: normalizeError(e, "Query failed"), isExecuting: false });
      }
    },
    [activeConnections, workspace.items, onActiveConnectionChange, updateTab, createTab, run]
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

  // --- Screenshot: capture right panel to clipboard ---

  const captureScreenshot = useCallback(async () => {
    const el = captureRef.current;
    if (!el) return;

    try {
      const bgColor = getComputedStyle(document.documentElement).getPropertyValue("--color-bg-primary").trim();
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

  const closeTabWithCleanup = useCallback(
    async (tabId: string) => {
      const tab = tabs.find((t) => t.id === tabId);
      if (tab?.isExecuting) {
        const runtimeId = activeConnections.get(tab.workspaceId);
        if (runtimeId) {
          try {
            await runSilent("cancelQuery", () => cancelQuery(runtimeId, tab.id));
          } catch {
            // Query may have already finished/disconnected; close tab regardless.
          }
        }
      }
      closeTab(tabId);
    },
    [tabs, activeConnections, runSilent, closeTab]
  );

  // --- Keyboard shortcuts: Ctrl+W (close tab), Ctrl+T (new tab same connection), Ctrl+O (open SQL), Ctrl+S (save), Ctrl+Shift+S (save as), Ctrl+Shift+X (screenshot) ---

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key === "w") {
        e.preventDefault();
        if (activeTabId) void closeTabWithCleanup(activeTabId);
      }
      if (e.ctrlKey && e.key === "t") {
        e.preventDefault();
        if (activeTab) createTab(activeTab.workspaceId);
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
  }, [activeTabId, activeTab, tabs, closeTabWithCleanup, createTab, handleOpenSql, handleSave, handleSaveAs, captureScreenshot, setActiveTabId]);

  useEffect(() => {
    if (showSettings) {
      settingsTriggerRef.current = document.activeElement as HTMLElement | null;
      return;
    }
    const el = settingsTriggerRef.current;
    if (el) el.focus();
  }, [showSettings]);

  // --- Resize handlers ---

  const startSidebarResize = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = sidebarWidth;

      const onMouseMove = (e: MouseEvent) => {
        const newWidth = Math.max(200, Math.min(600, startWidth + e.clientX - startX));
        setSidebarWidth(newWidth);
      };
      const onMouseUp = () => {
        document.removeEventListener("mousemove", onMouseMove);
        document.removeEventListener("mouseup", onMouseUp);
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
      if (!container) return;
      const rect = container.getBoundingClientRect();
      const startY = e.clientY;
      const startPct = editorHeight;

      const onMouseMove = (e: MouseEvent) => {
        const delta = e.clientY - startY;
        const deltaPct = (delta / rect.height) * 100;
        const newPct = Math.max(15, Math.min(85, startPct + deltaPct));
        setEditorHeight(newPct);
      };
      const onMouseUp = () => {
        document.removeEventListener("mousemove", onMouseMove);
        document.removeEventListener("mouseup", onMouseUp);
      };
      document.addEventListener("mousemove", onMouseMove);
      document.addEventListener("mouseup", onMouseUp);
    },
    [editorHeight]
  );

  // Derive connectionId, connectionName and engine for active tab
  const tabConnectionId = activeTab ? activeConnections.get(activeTab.workspaceId) ?? null : null;
  const tabConnectionName = activeTab?.title ?? "";
  const tabEngine = activeTab
    ? (() => {
        const item = findWorkspaceItem(workspace.items, activeTab.workspaceId);
        return item?.kind === "Connection" ? item.config.engine : undefined;
      })()
    : undefined;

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

  return (
    <div className="h-screen w-screen flex flex-col bg-bg-primary">
      {/* Top toolbar */}
      <div className="h-10 flex items-center px-3 gap-3 border-b border-border bg-bg-secondary shrink-0">
        <span className="text-text-primary font-semibold text-sm">Sukul</span>
        <TopMenu
          onOpenSql={handleOpenSql}
          onSave={handleSave}
          onSaveAs={handleSaveAs}
          onFormatSql={activeTab && !activeTab.isLargeFile && !activeTab.useTextarea
            ? () => sqlEditorRef.current?.formatSql?.()
            : undefined}
          onScreenshot={activeTab ? captureScreenshot : undefined}
        />
        <button
          onClick={() => {
            setEditingWorkspaceId(null);
            setConnectionTargetFolderId(getTargetFolderId());
            setShowConnectionDialog(true);
          }}
          className="ml-auto px-3 py-1 text-xs bg-accent text-bg-primary rounded hover:bg-accent-hover transition-colors cursor-pointer"
        >
          + New Connection
        </button>
      </div>

      {/* Main content */}
      <div className="flex-1 flex overflow-hidden">
        {/* Left sidebar */}
        <div className="shrink-0 overflow-hidden" style={{ width: sidebarWidth }}>
          <DatabaseTree
            workspace={workspace}
            activeConnections={activeConnections}
            activeConnectionId={activeConnectionId}
            selectedWorkspaceId={selectedWorkspaceId}
            onSelectedChange={onSelectedWorkspaceIdChange}
            onConnect={onConnect}
            onDisconnect={onDisconnect}
            onAddFolder={onAddFolder}
            onRenameFolder={onRenameFolder}
            onDeleteItem={onDeleteItem}
            onMoveItem={onMoveItem}
            onToggleFolder={onToggleFolder}
            onNewConnection={(folderId) => {
              setEditingWorkspaceId(null);
              setConnectionTargetFolderId(folderId);
              setShowConnectionDialog(true);
            }}
            onServerClick={handleServerClick}
            onNewQuery={handleNewQuery}
            onTableSelect={handleTableSelect}
            onExecuteQuery={executeDirectQuery}
            onSaveConnection={onSaveConnection}
            onEditConnection={(workspaceId) => {
              setEditingWorkspaceId(workspaceId);
              setShowConnectionDialog(true);
            }}
            onOpenSettings={() => setShowSettings(true)}
            lastConnectedId={lastConnectedId}
            onLastConnectedHandled={onLastConnectedHandled}
          />
        </div>

        {/* Sidebar resize handle */}
        <div
          className="w-1 shrink-0 bg-border hover:bg-accent transition-colors cursor-col-resize"
          onMouseDown={startSidebarResize}
        />

        {/* Right side */}
        <div ref={captureRef} className="flex-1 flex flex-col overflow-hidden relative">
          {/* File loading overlay */}
          {isOpeningFile && (
            <div className="absolute inset-0 z-40 flex items-center justify-center bg-bg-primary/80">
              <div className="flex flex-col items-center gap-2">
                <div className="w-6 h-6 border-2 border-accent border-t-transparent rounded-full animate-spin" />
                <span className="text-text-secondary text-xs">Loading file...</span>
              </div>
            </div>
          )}

          {/* Tab bar */}
          {tabs.length > 0 && (
            <div className="flex items-center border-b border-border bg-bg-secondary shrink-0 overflow-x-auto">
              {tabs.map((tab) => {
                const isActive = tab.id === activeTabId;
                const isConnected = activeConnections.has(tab.workspaceId);
                return (
                  <div
                    key={tab.id}
                    className={`flex items-center gap-1 px-3 py-1.5 text-xs cursor-pointer border-r border-border select-none shrink-0
                      ${isActive ? "bg-bg-primary border-b-2 border-b-accent text-text-primary" : "bg-bg-secondary text-text-secondary hover:bg-bg-elevated"}
                      ${!isConnected ? "opacity-60 italic" : ""}`}
                    onClick={() => switchTab(tab.id)}
                    onMouseDown={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        void closeTabWithCleanup(tab.id);
                      }
                    }}
                  >
                    <span className="truncate max-w-[150px]">{tab.title}</span>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        void closeTabWithCleanup(tab.id);
                      }}
                      className="ml-1 text-text-muted hover:text-text-primary text-[10px] cursor-pointer"
                    >
                      &#x2715;
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {/* SQL Editor */}
          {activeTab ? (
            <>
              <div className="overflow-hidden" style={{ height: `${editorHeight}%` }}>
                {activeTab.useTextarea ? (
                  <PlainTextEditor
                    ref={sqlEditorRef}
                    queryId={activeTab.id}
                    value={activeTab.sqlContent}
                    onChange={handleEditorChange}
                    connectionId={tabConnectionId}
                    connectionName={tabConnectionName}
                    onQueryResult={handleQueryResult}
                    onQueryError={handleQueryError}
                    onExecutingChange={handleExecutingChange}
                    onRequestConnect={handleRequestConnect}
                  />
                ) : (
                  <SqlEditor
                    ref={sqlEditorRef}
                    queryId={activeTab.id}
                    value={activeTab.sqlContent}
                    onChange={handleEditorChange}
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
                  />
                )}
              </div>

              {/* Editor/Results resize handle */}
              <div
                className="h-1 shrink-0 bg-border hover:bg-accent transition-colors cursor-row-resize"
                onMouseDown={startEditorResize}
              />

              {/* Results panel */}
              <div className="flex-1 overflow-hidden">
                <ResultsPanel
                  results={activeTab.queryResults}
                  totalExecutionTimeMs={activeTab.totalExecutionTimeMs}
                  error={activeTab.queryError}
                  explainResult={activeTab.explainResult}
                  engine={tabEngine}
                  isLoading={activeTab.isExecuting}
                  onCancel={tabConnectionId && activeTab.isExecuting ? handleCancelQuery : undefined}
                  isCancelling={isCancellingQuery}
                />
              </div>
            </>
          ) : (
            <div className="flex-1 flex items-center justify-center text-text-muted text-sm">
              Click a server in the tree or connect to open a query tab
            </div>
          )}
        </div>
      </div>

      {/* Settings modal */}
      {showSettings && <SettingsModal onClose={() => setShowSettings(false)} />}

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
