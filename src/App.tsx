import { useState, useCallback, useEffect, useRef } from "react";
import { AppLayout } from "./components/Layout/AppLayout";
import type {
  Workspace,
  WorkspaceConnection,
  SavedConnectionConfig,
} from "./types/database";
import { ToastProvider } from "./components/ToastHost";
import { ThemeProvider } from "./hooks/useTheme";
import {
  addFolder,
  deleteItem,
  moveItem,
  renameFolder,
  toggleFolderExpanded,
  insertItem,
  findActiveFolder,
  findWorkspaceItem,
  collectConnectionIds,
  updateConnectionConfig,
} from "./utils/workspace";
import { connect, disconnect, loadWorkspace, saveWorkspace } from "./api/tauri";
import { useTauriCommand } from "./hooks/useTauriCommand";

function AppInner() {
  const { run } = useTauriCommand();
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [activeConnections, setActiveConnections] = useState<Map<string, string>>(new Map());
  const [activeConnectionId, setActiveConnectionId] = useState<string | null>(null);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(null);
  const [lastConnectedId, setLastConnectedId] = useState<string | null>(null);

  // Load workspace on mount
  useEffect(() => {
    run("loadWorkspace", loadWorkspace, {
      toastOnError: true,
    })
      .then(setWorkspace)
      .catch(() => {
        setWorkspace({ version: 1, items: [] });
      });
  }, [run]);

  // Debounced save workspace
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!workspace) return;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      run("saveWorkspace", () => saveWorkspace(workspace)).catch(() => {});
    }, 500);
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, [workspace, run]);

  const handleConnect = useCallback(
    async (workspaceId: string) => {
      if (!workspace) return;
      const item = findWorkspaceItem(workspace.items, workspaceId);
      if (!item || item.kind !== "Connection") return;
      try {
        const runtimeId = await run(
          "connect",
          () =>
            connect(
              item.config.engine,
              item.config.connection_string,
              item.config.ssh_tunnel ?? null
            )
        );
        setActiveConnections((prev) => new Map(prev).set(workspaceId, runtimeId));
        setActiveConnectionId(runtimeId);
        setLastConnectedId(workspaceId);
      } catch (e) {
        // handled by useTauriCommand
      }
    },
    [workspace, run]
  );

  const handleDisconnect = useCallback(
    async (workspaceId: string) => {
      const runtimeId = activeConnections.get(workspaceId);
      if (!runtimeId) return;
      try {
        await run("disconnect", () => disconnect(runtimeId));
      } catch (e) {
        // handled by useTauriCommand
      }
      setActiveConnections((prev) => {
        const next = new Map(prev);
        next.delete(workspaceId);
        return next;
      });
      setActiveConnectionId((prev) => (prev === runtimeId ? null : prev));
    },
    [activeConnections, run]
  );

  const handleDeleteItem = useCallback(
    async (id: string) => {
      if (!workspace) return;
      // Disconnect all active connections inside this item
      const item = findWorkspaceItem(workspace.items, id);
      if (!item) return;
      const connIds =
        item.kind === "Connection" ? [item.id] : collectConnectionIds(item.children);
      for (const connId of connIds) {
        const runtimeId = activeConnections.get(connId);
        if (runtimeId) {
          try {
            await run("disconnect", () => disconnect(runtimeId));
          } catch (e) {
            // handled by useTauriCommand
          }
        }
      }
      setActiveConnections((prev) => {
        const next = new Map(prev);
        for (const connId of connIds) next.delete(connId);
        return next;
      });
      setWorkspace((prev) => (prev ? deleteItem(prev, id) : prev));
    },
    [workspace, activeConnections, run]
  );

  const handleSaveConnection = useCallback(
    (config: SavedConnectionConfig, targetFolderId: string | null) => {
      const newConn: WorkspaceConnection = {
        kind: "Connection",
        id: crypto.randomUUID(),
        config,
      };
      setWorkspace((prev) => {
        if (!prev) return prev;
        return { ...prev, items: insertItem(prev.items, newConn, targetFolderId) };
      });
      return newConn.id;
    },
    []
  );

  const handleSaveAndConnect = useCallback(
    async (config: SavedConnectionConfig, targetFolderId: string | null) => {
      const workspaceId = handleSaveConnection(config, targetFolderId);
      try {
        const runtimeId = await run(
          "connect",
          () =>
            connect(
              config.engine,
              config.connection_string,
              config.ssh_tunnel ?? null
            )
        );
        setActiveConnections((prev) => new Map(prev).set(workspaceId, runtimeId));
        setActiveConnectionId(runtimeId);
        setLastConnectedId(workspaceId);
      } catch (e) {
        // handled by useTauriCommand
      }
    },
    [handleSaveConnection, run]
  );

  const handleEditConnection = useCallback(
    async (workspaceId: string, config: SavedConnectionConfig) => {
      const prevItem = workspace ? findWorkspaceItem(workspace.items, workspaceId) : null;
      const prevConfig = prevItem?.kind === "Connection" ? prevItem.config : null;
      // Zmiana tylko nazwy/koloru nie wymaga ponownego polaczenia
      const sessionUnchanged =
        !!prevConfig &&
        prevConfig.engine === config.engine &&
        prevConfig.connection_string === config.connection_string &&
        JSON.stringify(prevConfig.ssh_tunnel ?? null) === JSON.stringify(config.ssh_tunnel ?? null);
      setWorkspace((prev) =>
        prev ? updateConnectionConfig(prev, workspaceId, config) : prev
      );
      // Disconnect active connection — config changed, stale session
      const runtimeId = activeConnections.get(workspaceId);
      if (runtimeId && !sessionUnchanged) {
        try {
          await run("disconnect", () => disconnect(runtimeId));
        } catch (e) {
          // handled by useTauriCommand
        }
        setActiveConnections((prev) => {
          const next = new Map(prev);
          next.delete(workspaceId);
          return next;
        });
        setActiveConnectionId((prev) => (prev === runtimeId ? null : prev));
      }
    },
    [activeConnections, run, workspace]
  );

  const handleAddFolder = useCallback(
    (name: string, parentFolderId: string | null) => {
      setWorkspace((prev) =>
        prev ? addFolder(prev, crypto.randomUUID(), name, parentFolderId) : prev
      );
    },
    []
  );

  const handleRenameFolder = useCallback((folderId: string, newName: string) => {
    setWorkspace((prev) => (prev ? renameFolder(prev, folderId, newName) : prev));
  }, []);

  const handleMoveItem = useCallback(
    (itemId: string, targetFolderId: string | null) => {
      setWorkspace((prev) => (prev ? moveItem(prev, itemId, targetFolderId) : prev));
    },
    []
  );

  const handleToggleFolder = useCallback((folderId: string) => {
    setWorkspace((prev) => (prev ? toggleFolderExpanded(prev, folderId) : prev));
  }, []);

  const handleActiveConnectionChange = useCallback(
    (runtimeId: string) => {
      setActiveConnectionId(runtimeId);
    },
    []
  );

  const getTargetFolderId = useCallback(() => {
    if (!workspace || !selectedWorkspaceId) return null;
    return findActiveFolder(workspace.items, selectedWorkspaceId);
  }, [workspace, selectedWorkspaceId]);

  if (!workspace) return null;

  return (
    <AppLayout
      workspace={workspace}
      activeConnections={activeConnections}
      activeConnectionId={activeConnectionId}
      selectedWorkspaceId={selectedWorkspaceId}
      onActiveConnectionChange={handleActiveConnectionChange}
      onSelectedWorkspaceIdChange={setSelectedWorkspaceId}
      onConnect={handleConnect}
      onDisconnect={handleDisconnect}
      onSaveConnection={handleSaveConnection}
      onSaveAndConnect={handleSaveAndConnect}
      onEditConnection={handleEditConnection}
      onAddFolder={handleAddFolder}
      onRenameFolder={handleRenameFolder}
      onDeleteItem={handleDeleteItem}
      onMoveItem={handleMoveItem}
      onToggleFolder={handleToggleFolder}
      getTargetFolderId={getTargetFolderId}
      lastConnectedId={lastConnectedId}
      onLastConnectedHandled={() => setLastConnectedId(null)}
    />
  );
}

function App() {
  return (
    <ThemeProvider>
      <ToastProvider>
        <AppInner />
      </ToastProvider>
    </ThemeProvider>
  );
}

export default App;
