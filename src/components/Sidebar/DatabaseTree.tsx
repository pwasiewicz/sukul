import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ask, open } from "@tauri-apps/plugin-dialog";
import { type ChildScriptAction, importDbeaver, type ScriptAction } from "../../api/tauri";
import { invalidateSchemaCache } from "../Editor/schemaMetadata";
import { TreeContextMenu } from "./tree/TreeContextMenu";
import { TreeRow } from "./tree/TreeRow";
import { contextMenuItems, type ContextMenuState } from "./tree/treeMenu";
import { buildTree, filterTree, type FlatRow, isLeafNode, toggleInSet } from "./tree/treeNodes";
import { useDatabaseDialogs } from "./tree/useDatabaseDialogs";
import { useTreeDrag } from "./tree/useTreeDrag";
import { useTreeLoader } from "./tree/useTreeLoader";
import { useTreeRename } from "./tree/useTreeRename";
import { useTreeScripts } from "./tree/useTreeScripts";
import { useSecurityTree } from "./useSecurityTree";
import { useToast } from "../ToastHost";
import { CloseIcon, PlusIcon, SearchIcon, ServerIcon } from "../ui/Icons";
import { useTauriCommand } from "../../hooks/useTauriCommand";
import type { DbTreeNode, SavedConnectionConfig, Workspace, WorkspaceItem } from "../../types/database";
import { formatError, normalizeError } from "../../utils/errors";
import { findWorkspaceItem } from "../../utils/workspace";

/** Wysokosc wiersza drzewa (h-[26px]) — wirtualizacja liczy na stalej wysokosci. */
const ROW_H = 26;
/** Okno renderowania przesuwa sie skokowo co tyle wierszy (mniej re-renderow przy scrollu). */
const SCROLL_STEP = 20;
const FILTER_DEBOUNCE_MS = 150;

interface DatabaseTreeProps {
  workspace: Workspace;
  activeConnections: Map<string, string>;
  activeConnectionId: string | null;
  selectedWorkspaceId: string | null;
  onSelectedChange: (id: string | null) => void;
  onConnect: (workspaceId: string) => void;
  onDisconnect: (workspaceId: string) => void;
  onAddFolder: (name: string, parentFolderId: string | null) => void;
  onRenameFolder: (folderId: string, newName: string) => void;
  onDeleteItem: (id: string) => void;
  onMoveItem: (itemId: string, targetFolderId: string | null) => void;
  onToggleFolder: (folderId: string) => void;
  onNewConnection: (targetFolderId: string | null) => void;
  onServerClick: (workspaceId: string) => void;
  onNewQuery: (workspaceId: string, database?: string) => void;
  onTableSelect: (sql: string, workspaceId: string, database?: string) => void;
  /** Otwiera SQL w nowej karcie (skrypt restore, Script as). */
  onOpenScript: (sql: string, workspaceId: string, database?: string) => void;
  onExecuteQuery: (sql: string, connectionId: string, database?: string) => void;
  onSaveConnection: (config: SavedConnectionConfig, targetFolderId: string | null) => string;
  onEditConnection: (workspaceId: string) => void;
  lastConnectedId: string | null;
  onLastConnectedHandled: () => void;
}

export const DatabaseTree = memo(function DatabaseTree({
  workspace,
  activeConnections,
  selectedWorkspaceId,
  onSelectedChange,
  onConnect,
  onDisconnect,
  onAddFolder,
  onRenameFolder,
  onDeleteItem,
  onMoveItem,
  onToggleFolder,
  onNewConnection,
  onServerClick,
  onNewQuery,
  onTableSelect,
  onOpenScript,
  onExecuteQuery,
  onSaveConnection,
  onEditConnection,
  lastConnectedId,
  onLastConnectedHandled,
}: DatabaseTreeProps) {
  const { showToast } = useToast();
  const { run } = useTauriCommand();
  const toastCooldownRef = useRef<Map<string, number>>(new Map());
  const showThrottledError = useCallback(
    (key: string, message: string) => {
      const now = Date.now();
      const last = toastCooldownRef.current.get(key) ?? 0;
      if (now - last >= 2000) {
        toastCooldownRef.current.set(key, now);
        showToast(message, "error", 3500);
      }
    },
    [showToast]
  );
  const {
    dbChildren,
    dbChildrenRef,
    loadingNodes,
    loadedSecurityRef,
    openNodes,
    setOpenNodes,
    loadChildren,
    reloadServerAfterDatabaseChange,
  } = useTreeLoader({
    workspaceItems: workspace.items,
    activeConnections,
    lastConnectedId,
    onLastConnectedHandled,
    showThrottledError,
  });
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  // Ostatnio klikniety wiersz (podswietlenie + cel klawisza Delete)
  const [activeNodeId, setActiveNodeId] = useState<string | null>(null);
  const treeContainerRef = useRef<HTMLDivElement>(null);
  // Filtr: `filter` = wartosc pola, `query` = zastosowana fraza (z opoznieniem)
  const [filter, setFilter] = useState("");
  const [query, setQuery] = useState("");
  // Wezly wymuszenie rozwiniete przez filtr, ktore uzytkownik zwinal (tylko do zmiany frazy)
  const [filterCollapsed, setFilterCollapsed] = useState<Set<string>>(new Set());
  const filterInputRef = useRef<HTMLInputElement>(null);
  const filterTimerRef = useRef<number | undefined>(undefined);
  const [scrollBucket, setScrollBucket] = useState(0);
  const [viewHeight, setViewHeight] = useState(600);

  // Build tree from workspace + live DB data
  const treeData = useMemo(
    () => buildTree(workspace.items, activeConnections, dbChildren),
    [workspace.items, activeConnections, dbChildren]
  );

  // Filtr drzewa: tylko zaladowane wezly (schematy/tabele laduja sie leniwie)
  const filtered = useMemo(() => filterTree(treeData, query), [treeData, query]);
  const filteredRef = useRef(filtered);
  filteredRef.current = filtered;

  const applyFilter = useCallback((value: string) => {
    setFilter(value);
    window.clearTimeout(filterTimerRef.current);
    const q = value.trim().toLowerCase();
    const commit = () => {
      setQuery(q);
      setFilterCollapsed(new Set());
      if (treeContainerRef.current) treeContainerRef.current.scrollTop = 0;
    };
    if (!q) commit();
    else filterTimerRef.current = window.setTimeout(commit, FILTER_DEBOUNCE_MS);
  }, []);

  useEffect(() => () => window.clearTimeout(filterTimerRef.current), []);

  const folderExpanded = useMemo(() => {
    const map = new Map<string, boolean>();
    const walk = (items: WorkspaceItem[]) => {
      for (const item of items) {
        if (item.kind === "Folder") {
          map.set(item.id, item.expanded);
          walk(item.children);
        }
      }
    };
    walk(workspace.items);
    return map;
  }, [workspace.items]);

  // Drzewo splaszczone do widocznych wierszy (wirtualizacja)
  const rows = useMemo(() => {
    const out: FlatRow[] = [];
    const isOpen = (n: DbTreeNode): boolean => {
      if (filtered.forceOpen?.has(n.id)) return !filterCollapsed.has(n.id);
      if (n.type === "folder") return folderExpanded.get(n.meta?.workspaceId ?? "") ?? false;
      if (n.type === "server" && !n.meta?.isConnected) return false;
      return openNodes.has(n.id);
    };
    const walk = (list: DbTreeNode[], depth: number) => {
      for (const n of list) {
        const open = isOpen(n);
        out.push({ node: n, depth, isOpen: open });
        if (open && n.children) walk(n.children, depth + 1);
      }
    };
    walk(filtered.nodes, 0);
    return out;
  }, [filtered, filterCollapsed, folderExpanded, openNodes]);

  useEffect(() => {
    const el = treeContainerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewHeight(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const handleTreeScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const bucket = Math.floor(e.currentTarget.scrollTop / ROW_H / SCROLL_STEP) * SCROLL_STEP;
    setScrollBucket((prev) => (prev === bucket ? prev : bucket));
  }, []);

  const startRow = Math.min(Math.max(0, scrollBucket - SCROLL_STEP), Math.max(0, rows.length - 1));
  const endRow = Math.min(rows.length, scrollBucket + Math.ceil(viewHeight / ROW_H) + SCROLL_STEP * 2);

  const { dragRef, dropTargetId, handleMouseDown } = useTreeDrag({
    workspaceItems: workspace.items,
    treeContainerRef,
    onMoveItem,
  });

  // Close context menu on click
  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [contextMenu]);

  const {
    scriptingNodes,
    beginScripting,
    endScripting,
    selectFromTable,
    openChildScript,
    openObjectScript,
    openRoutineDefinition,
  } = useTreeScripts({ onTableSelect, onExecuteQuery, onOpenScript, showThrottledError });

  // Stabilna referencja (ref zamiast zaleznosci od workspace) — callbacki wierszy, ktore jej
  // uzywaja, nie zmieniaja sie przy kazdym zapisie workspace, wiec memo TreeRow dziala
  const workspaceItemsRef = useRef(workspace.items);
  workspaceItemsRef.current = workspace.items;
  const isProductionConnection = useCallback((workspaceId: string | undefined) => {
    if (!workspaceId) return false;
    const item = findWorkspaceItem(workspaceItemsRef.current, workspaceId);
    return item?.kind === "Connection" && item.config.color === "red";
  }, []);

  const { openSecurity, securityMenu, handleSecurityAction, securityDialog } = useSecurityTree({
    workspace,
    dbChildrenRef,
    loadedFolders: loadedSecurityRef,
    loadChildren,
    run,
    showToast,
    onOpenScript,
    isProductionConnection,
    beginScripting,
    endScripting,
  });

  const { openDrop, openRestore, openBackup, openActivityMonitor, databaseDialogs } = useDatabaseDialogs({
    workspaceItems: workspace.items,
    isProductionConnection,
    onOpenScript,
    reloadServerAfterDatabaseChange,
  });

  const { renaming, renameDraftRef, setRenameDraft, startRename, submitRename } = useTreeRename({
    treeContainerRef,
    onRenameFolder,
    isProductionConnection,
    setActiveNodeId,
    reloadServerAfterDatabaseChange,
  });

  const handleContextMenu = useCallback((node: DbTreeNode | null, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (node) setActiveNodeId(node.id);
    setContextMenu({ x: e.clientX, y: e.clientY, node });
  }, []);

  const handleNodeDoubleClick = useCallback(
    (node: DbTreeNode) => {
      if (node.type === "table" || node.type === "view") {
        selectFromTable(node, 100, false);
      } else if (node.type === "child") {
        openChildScript(node, "create");
      } else if (node.type === "principal") {
        openSecurity(node);
      } else if (node.type === "server" && node.meta?.workspaceId) {
        if (!node.meta.isConnected) {
          onConnect(node.meta.workspaceId);
        }
        onServerClick(node.meta.workspaceId);
      }
    },
    [selectFromTable, onServerClick, onConnect, openChildScript, openSecurity]
  );

  const handleRowClick = useCallback(
    (node: DbTreeNode, isOpen: boolean) => {
      // Don't fire click if we just finished dragging
      if (dragRef.current?.isDragging) return;

      setActiveNodeId(node.id);
      if (node.meta?.workspaceId) onSelectedChange(node.meta.workspaceId);

      if (isLeafNode(node)) return;
      if (node.type === "server" && !node.meta?.isConnected) return;

      // Wezel rozwiniety przez filtr: zwijanie tylko na czas filtra, bez zapisu stanu
      if (filteredRef.current.forceOpen?.has(node.id)) {
        setFilterCollapsed(toggleInSet(node.id));
        return;
      }

      if (node.type === "folder") {
        onToggleFolder(node.meta!.workspaceId!);
        return;
      }

      setOpenNodes(toggleInSet(node.id));
      const hasLoadedChildren = !!node.children && node.children.length > 0;
      if (!isOpen && node.type !== "category" && !hasLoadedChildren) loadChildren(node);
    },
    [onSelectedChange, onToggleFolder, loadChildren, dragRef, setOpenNodes]
  );

  // Context menu actions
  const menuAction = useCallback(
    (action: string) => async (e: React.MouseEvent) => {
      e.stopPropagation();
      const node = contextMenu?.node;
      setContextMenu(null);

      if (handleSecurityAction(action, node)) return;

      if (action.startsWith("child:")) {
        if (node) openChildScript(node, action.slice("child:".length) as ChildScriptAction);
        return;
      }

      if (action.startsWith("script:")) {
        if (node) openObjectScript(node, action.slice("script:".length) as ScriptAction);
        return;
      }

      switch (action) {
        case "new-folder": {
          const name = window.prompt("Folder name:");
          if (!name) return;
          const parentId = node?.type === "folder" ? node.meta!.workspaceId! : null;
          onAddFolder(name, parentId);
          break;
        }
        case "new-connection": {
          const targetId = node?.type === "folder" ? node.meta!.workspaceId! : null;
          onNewConnection(targetId);
          break;
        }
        case "rename": {
          if (node) startRename(node);
          break;
        }
        case "delete": {
          if (!node?.meta?.workspaceId) return;
          const label =
            node.type === "folder" ? "folder i cala zawartosc" : "polaczenie";
          const confirmed = await ask(`Usunac ${label}?`, {
            title: "Potwierdzenie",
            kind: "warning",
          });
          if (!confirmed) return;
          onDeleteItem(node.meta.workspaceId);
          break;
        }
        case "edit-connection": {
          if (node?.meta?.workspaceId) onEditConnection(node.meta.workspaceId);
          break;
        }
        case "connect": {
          if (node?.meta?.workspaceId) onConnect(node.meta.workspaceId);
          break;
        }
        case "disconnect": {
          if (node?.meta?.workspaceId) onDisconnect(node.meta.workspaceId);
          break;
        }
        case "new-query": {
          if (node?.meta?.workspaceId) {
            onNewQuery(node.meta.workspaceId, node.meta.database);
          }
          break;
        }
        case "copy-name": {
          if (!node?.name) return;
          try {
            await navigator.clipboard.writeText(node.name);
            showToast("Copied to clipboard!", "success", 2000);
          } catch (e) {
            const err = normalizeError(e, "Failed to copy database name");
            showToast(formatError(err), "error", 3500);
          }
          break;
        }
        case "select-top": {
          if (node) selectFromTable(node, 1000, true);
          break;
        }
        case "script-routine": {
          if (node) openRoutineDefinition(node);
          break;
        }
        case "refresh": {
          if (!node) break;
          // Odswiezenie uniewaznia tez cache podpowiedzi edytora (serwer: z lista baz)
          const connId = node.meta?.connectionId;
          if (connId) {
            if (node.type === "server") invalidateSchemaCache(connId);
            else if (node.meta?.database) invalidateSchemaCache(connId, node.meta.database);
          }
          loadChildren(node);
          break;
        }
        case "drop-database": {
          if (node?.meta?.connectionId && node.meta.database) openDrop(node);
          break;
        }
        case "restore-database": {
          if (node) openRestore(node);
          break;
        }
        case "activity-monitor": {
          if (node) openActivityMonitor(node);
          break;
        }
        case "backup-database": {
          if (node) openBackup(node);
          break;
        }
        case "import-dbeaver": {
          const targetId = node?.type === "folder" ? node.meta!.workspaceId! : null;
          try {
            const filePath = await open({
              title: "Select DBeaver data-sources.json",
              filters: [{ name: "JSON", extensions: ["json"] }],
            });
            if (!filePath) return;
            const selected = Array.isArray(filePath) ? filePath[0] : filePath;
            if (!selected) return;
            const path = typeof selected === "string" ? selected : (selected as { path: string }).path;
            if (!path) return;

            const configs = await run("importDbeaver", () => importDbeaver(path));
            if (!configs || configs.length === 0) {
              showToast("No supported connections found in DBeaver config", "warning", 3000);
              return;
            }
            for (const config of configs) {
              onSaveConnection(config, targetId);
            }
            showToast(`Imported ${configs.length} connection${configs.length > 1 ? "s" : ""}`, "success", 3000);
          } catch (e) {
            // handled by useTauriCommand
          }
          break;
        }
      }
    },
    [
      contextMenu,
      onAddFolder,
      onNewConnection,
      startRename,
      onDeleteItem,
      onConnect,
      onDisconnect,
      onNewQuery,
      onEditConnection,
      selectFromTable,
      loadChildren,
      onSaveConnection,
      openChildScript,
      openObjectScript,
      openRoutineDefinition,
      handleSecurityAction,
      openDrop,
      openRestore,
      openBackup,
      openActivityMonitor,
      run,
      showToast,
    ]
  );

  const activeRow = useMemo(
    () => (activeNodeId ? rows.find((r) => r.node.id === activeNodeId)?.node : undefined),
    [rows, activeNodeId]
  );

  const handleTreeKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const node = activeRow;
      if (e.key === "F2") {
        if (!node) return;
        e.preventDefault();
        startRename(node);
        return;
      }
      if (e.key !== "Delete") return;
      if (node?.type !== "database" || !node.meta?.connectionId || !node.meta.database) return;
      e.preventDefault();
      openDrop(node);
    },
    [activeRow, startRename, openDrop]
  );

  // Podswietlony wiersz: klikniety, a gdy zaznaczenie zmieniono z zewnatrz — wiersz polaczenia/folderu
  const highlightedId =
    activeRow && activeRow.meta?.workspaceId === selectedWorkspaceId
      ? activeRow.id
      : selectedWorkspaceId;

  return (
    <div className="h-full bg-bg-secondary flex flex-col">
      <div className="h-10 flex items-center pl-3.5 pr-1.5 shrink-0 select-none">
        <span className="text-text-primary text-[13px] font-semibold">Explorer</span>
        <button
          onClick={() => onNewConnection(null)}
          className="tool-btn ml-auto"
          title="New connection"
        >
          <PlusIcon size={15} />
        </button>
      </div>
      {treeData.length > 0 && (
        <div className="px-2 pb-1.5 shrink-0">
          <div className="flex items-center gap-1.5 h-7 px-2 rounded-md bg-bg-app border border-border focus-within:border-accent">
            <SearchIcon size={13} className="text-text-muted shrink-0" />
            <input
              ref={filterInputRef}
              value={filter}
              onChange={(e) => applyFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  applyFilter("");
                  filterInputRef.current?.blur();
                }
              }}
              placeholder="Filter (tables, views, columns...)"
              spellCheck={false}
              className="flex-1 min-w-0 bg-transparent outline-none text-[12px] text-text-primary placeholder:text-text-muted"
            />
            {filter && (
              <button
                onClick={() => {
                  applyFilter("");
                  filterInputRef.current?.focus();
                }}
                className="text-text-muted hover:text-text-primary cursor-pointer shrink-0"
                title="Clear (Esc)"
              >
                <CloseIcon size={12} />
              </button>
            )}
          </div>
        </div>
      )}
      <div
        ref={treeContainerRef}
        tabIndex={0}
        className={`flex-1 overflow-auto px-1.5 pb-2 outline-none ${dropTargetId === "__root__" ? "bg-accent/10" : ""}`}
        onScroll={handleTreeScroll}
        onKeyDown={handleTreeKeyDown}
        onContextMenu={(e) => {
          if (!(e.target as HTMLElement).closest("[data-node-id]")) handleContextMenu(null, e);
        }}
      >
        {treeData.length === 0 ? (
          <div
            className="flex flex-col items-center justify-center gap-3 h-full text-text-muted text-xs text-center px-6"
            onContextMenu={(e) => handleContextMenu(null, e)}
          >
            <ServerIcon size={28} className="opacity-50" />
            <span>No connections yet.</span>
            <button
              onClick={() => onNewConnection(null)}
              className="px-3 py-1.5 rounded-md bg-accent text-on-accent hover:bg-accent-hover cursor-pointer font-medium"
            >
              Add connection
            </button>
            <span className="opacity-70">or right-click to add a folder</span>
          </div>
        ) : rows.length === 0 ? (
          <div className="px-3 py-4 text-text-muted text-xs text-center">
            No matches for "{filter.trim()}".
            <div className="mt-1 opacity-70">
              Only expanded items are searched — expand a database or schema first.
            </div>
          </div>
        ) : (
          <>
            <div style={{ height: startRow * ROW_H }} />
            {rows.slice(startRow, endRow).map(({ node, depth, isOpen }) => (
              <TreeRow
                key={node.id}
                node={node}
                depth={depth}
                isOpen={isOpen}
                isLoading={loadingNodes.has(node.id)}
                isScripting={scriptingNodes.has(node.id)}
                isSelected={
                  node.id === highlightedId ||
                  ((node.type === "server" || node.type === "folder") && node.meta?.workspaceId === highlightedId)
                }
                isDropTarget={node.type === "folder" && dropTargetId === node.meta?.workspaceId}
                query={query}
                rename={renaming?.id === node.id ? (renaming.busy ? "busy" : "edit") : undefined}
                renameDraft={renaming?.id === node.id ? renameDraftRef.current : null}
                onRenameSubmit={submitRename}
                onRenameDraft={setRenameDraft}
                onClick={handleRowClick}
                onDoubleClick={handleNodeDoubleClick}
                onContextMenu={handleContextMenu}
                onMouseDown={handleMouseDown}
              />
            ))}
            <div style={{ height: (rows.length - endRow) * ROW_H }} />
          </>
        )}
      </div>

      {contextMenu && (
        <TreeContextMenu
          key={`${contextMenu.node?.id ?? ""}:${contextMenu.x}:${contextMenu.y}`}
          menu={contextMenu}
          items={contextMenuItems(contextMenu.node, securityMenu)}
          onAction={menuAction}
        />
      )}
      {databaseDialogs}
      {securityDialog}
    </div>
  );
});
