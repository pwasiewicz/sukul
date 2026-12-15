import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EngineBadge } from "../ui/EngineBadge";
import { connectionColorHex } from "../../utils/connectionColors";
import {
  ChevronRightIcon,
  ColumnIcon,
  DatabaseIcon,
  FolderIcon,
  FunctionIcon,
  KeyIcon,
  PlusIcon,
  ProcedureIcon,
  SchemaIcon,
  ServerIcon,
  TableIcon,
  ViewIcon,
} from "../ui/Icons";
import { ask, open } from "@tauri-apps/plugin-dialog";
import type {
  Workspace,
  WorkspaceItem,
  SavedConnectionConfig,
  DbTreeNode,
} from "../../types/database";
import { isDescendantOf, findWorkspaceItem } from "../../utils/workspace";
import { formatError, normalizeError } from "../../utils/errors";
import { useToast } from "../ToastHost";
import {
  buildSelectQuery,
  getColumns,
  getDatabases,
  getRoutineDefinition,
  getRoutines,
  getSchemas,
  getTables,
  importDbeaver,
} from "../../api/tauri";
import { useTauriCommand } from "../../hooks/useTauriCommand";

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
  onExecuteQuery: (sql: string, connectionId: string, database?: string) => void;
  onSaveConnection: (config: SavedConnectionConfig, targetFolderId: string | null) => string;
  onEditConnection: (workspaceId: string) => void;
  lastConnectedId: string | null;
  onLastConnectedHandled: () => void;
}

interface ContextMenuState {
  x: number;
  y: number;
  node: DbTreeNode | null;
}

// Custom mouse-based DnD state (HTML5 DnD doesn't work in WebView2)
interface DragState {
  workspaceId: string;
  startY: number;
  isDragging: boolean; // true after moving 5px threshold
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
  onExecuteQuery,
  onSaveConnection,
  onEditConnection,
  lastConnectedId,
  onLastConnectedHandled,
}: DatabaseTreeProps) {
  const { showToast } = useToast();
  const { run, runSilent } = useTauriCommand();
  const toastCooldownRef = useRef<Map<string, number>>(new Map());
  const [dbChildren, setDbChildren] = useState<Map<string, DbTreeNode[]>>(new Map());
  const [loadingNodes, setLoadingNodes] = useState<Set<string>>(new Set());
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null); // folder id or "__root__"
  const dragRef = useRef<DragState | null>(null);
  const treeContainerRef = useRef<HTMLDivElement>(null);

  // Clear DB children when a connection is disconnected
  useEffect(() => {
    setDbChildren((prev) => {
      const next = new Map(prev);
      let changed = false;
      for (const wsId of prev.keys()) {
        if (!activeConnections.has(wsId)) {
          next.delete(wsId);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [activeConnections]);

  // Build tree from workspace + live DB data
  const treeData = useMemo(() => {
    function buildNodes(items: WorkspaceItem[]): DbTreeNode[] {
      return items.map((item) => {
        if (item.kind === "Folder") {
          return {
            id: `folder-${item.id}`,
            name: item.name,
            type: "folder" as const,
            children: buildNodes(item.children),
            meta: { workspaceId: item.id },
          };
        }
        const runtimeId = activeConnections.get(item.id) ?? undefined;
        const isConnected = !!runtimeId;
        const children = isConnected ? dbChildren.get(item.id) ?? [] : undefined;
        return {
          id: `server-${item.id}`,
          name: item.config.display_name,
          type: "server" as const,
          children,
          meta: {
            workspaceId: item.id,
            connectionId: runtimeId,
            engine: item.config.engine,
            isConnected,
            color: item.config.color,
          },
        };
      });
    }
    return buildNodes(workspace.items);
  }, [workspace.items, activeConnections, dbChildren]);

  // Close context menu on click
  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [contextMenu]);

  // Custom mouse-based DnD: mousemove + mouseup listeners (on document)
  useEffect(() => {
    const onMouseMove = (e: MouseEvent) => {
      const drag = dragRef.current;
      if (!drag) return;

      // Activate drag after 5px threshold
      if (!drag.isDragging && Math.abs(e.clientY - drag.startY) > 5) {
        drag.isDragging = true;
        const style = document.createElement("style");
        style.id = "drag-cursor";
        style.textContent = "* { cursor: move !important; }";
        document.head.appendChild(style);
      }
      if (!drag.isDragging) return;

      // Find which tree node element is under cursor
      const el = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
      const row = el?.closest("[data-ws-id]") as HTMLElement | null;

      if (row) {
        const nodeType = row.dataset.nodeType;
        if (nodeType === "folder") {
          setDropTargetId(row.dataset.wsId!);
        } else {
          setDropTargetId("__root__");
        }
      } else if (treeContainerRef.current?.contains(el)) {
        setDropTargetId("__root__");
      } else {
        setDropTargetId(null);
      }
    };

    const onMouseUp = () => {
      const drag = dragRef.current;
      if (!drag) return;
      dragRef.current = null;
      document.getElementById("drag-cursor")?.remove();

      if (!drag.isDragging) {
        setDropTargetId(null);
        return;
      }

      const targetFolderId = dropTargetId === "__root__" ? null : dropTargetId;

      setDropTargetId(null);

      if (targetFolderId === null && dropTargetId !== "__root__") return; // dropped outside tree
      if (targetFolderId === drag.workspaceId) return; // can't drop into self
      if (targetFolderId && isDescendantOf(workspace.items, drag.workspaceId, targetFolderId)) return;

      onMoveItem(drag.workspaceId, targetFolderId);
    };

    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    return () => {
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
    };
  }, [dropTargetId, workspace.items, onMoveItem]);

  const handleMouseDown = useCallback((e: React.MouseEvent, node: DbTreeNode) => {
    if (e.button !== 0) return; // left click only
    if (node.type !== "folder" && node.type !== "server") return;
    if (!node.meta?.workspaceId) return;

    dragRef.current = {
      workspaceId: node.meta.workspaceId,
      startY: e.clientY,
      isDragging: false,
    };
  }, []);

  const loadChildren = useCallback(
    async (node: DbTreeNode) => {
      if (!node.meta?.connectionId || !node.meta.workspaceId) return;
      const connId = node.meta.connectionId;
      const wsId = node.meta.workspaceId;
      const engine = node.meta.engine ?? "postgres";

      setLoadingNodes((prev) => new Set(prev).add(node.id));
      try {
        let children: DbTreeNode[] = [];

        switch (node.type) {
          case "server": {
            const databases = await runSilent("getDatabases", () => getDatabases(connId));
            children = databases.map((db) => ({
              id: `db-${wsId}-${db}`,
              name: db,
              type: "database" as const,
              children: [],
              meta: { connectionId: connId, workspaceId: wsId, engine, database: db },
            }));
            setDbChildren((prev) => new Map(prev).set(wsId, children));
            return;
          }
          case "database": {
            const schemas = await runSilent(
              "getSchemas",
              () => getSchemas(connId, node.meta!.database!)
            );
            children = schemas.map((schema) => ({
              id: `schema-${wsId}-${node.meta!.database}-${schema}`,
              name: schema,
              type: "schema" as const,
              children: [],
              meta: {
                connectionId: connId,
                workspaceId: wsId,
                engine,
                database: node.meta!.database,
                schema,
              },
            }));
            break;
          }
          case "schema": {
            const [tables, routines] = await Promise.all([
              runSilent("getTables", () => getTables(connId, node.meta!.database!, node.meta!.schema!)),
              runSilent("getRoutines", () => getRoutines(connId, node.meta!.database!, node.meta!.schema!)),
            ]);

            const db = node.meta!.database;
            const sch = node.meta!.schema;
            const baseMeta = { connectionId: connId, workspaceId: wsId, engine, database: db, schema: sch };

            const tableNodes = tables
              .filter((t) => t.table_type === "BASE TABLE")
              .map((t) => ({
                id: `table-${wsId}-${db}-${sch}-${t.name}`,
                name: t.name,
                type: "table" as const,
                children: [] as DbTreeNode[],
                meta: { ...baseMeta, table: t.name },
              }));

            const viewNodes = tables
              .filter((t) => t.table_type !== "BASE TABLE")
              .map((t) => ({
                id: `view-${wsId}-${db}-${sch}-${t.name}`,
                name: t.name,
                type: "view" as const,
                children: [] as DbTreeNode[],
                meta: { ...baseMeta, table: t.name },
              }));

            const funcNodes = routines
              .filter((r) => r.routine_type === "FUNCTION")
              .map((r) => ({
                id: `routine-${wsId}-${db}-${sch}-${r.name}`,
                name: r.data_type ? `${r.name} -> ${r.data_type}` : r.name,
                type: "routine" as const,
                meta: { ...baseMeta, routineType: "FUNCTION" },
              }));

            const procNodes = routines
              .filter((r) => r.routine_type === "PROCEDURE")
              .map((r) => ({
                id: `routine-${wsId}-${db}-${sch}-${r.name}`,
                name: r.name,
                type: "routine" as const,
                meta: { ...baseMeta, routineType: "PROCEDURE" },
              }));

            children = [
              {
                id: `cat-tables-${wsId}-${db}-${sch}`,
                name: `Tables (${tableNodes.length})`,
                type: "category" as const,
                children: tableNodes,
                meta: baseMeta,
              },
              {
                id: `cat-views-${wsId}-${db}-${sch}`,
                name: `Views (${viewNodes.length})`,
                type: "category" as const,
                children: viewNodes,
                meta: baseMeta,
              },
              {
                id: `cat-functions-${wsId}-${db}-${sch}`,
                name: `Functions (${funcNodes.length})`,
                type: "category" as const,
                children: funcNodes,
                meta: baseMeta,
              },
              {
                id: `cat-procedures-${wsId}-${db}-${sch}`,
                name: `Procedures (${procNodes.length})`,
                type: "category" as const,
                children: procNodes,
                meta: baseMeta,
              },
            ];
            break;
          }
          case "category": {
            // Categories have pre-populated children, no loading needed
            break;
          }
          case "view":
          case "table": {
            const columns = await runSilent(
              "getColumns",
              () =>
                getColumns(
                  connId,
                  node.meta!.database!,
                  node.meta!.schema!,
                  node.meta!.table!
                )
            );
            children = columns.map((col) => ({
              id: `col-${wsId}-${node.meta!.database}-${node.meta!.schema}-${node.meta!.table}-${col.name}`,
              name: `${col.name} (${col.data_type})${col.is_primary_key ? " PK" : ""}${col.is_nullable ? "" : " NOT NULL"}`,
              type: "column" as const,
              meta: {
                connectionId: connId,
                workspaceId: wsId,
                engine,
                dataType: col.data_type,
                isPrimaryKey: col.is_primary_key,
              },
            }));
            break;
          }
        }

        setDbChildren((prev) => {
          const existing = prev.get(wsId);
          if (!existing) return prev;
          const updated = updateNodeChildren(existing, node.id, children);
          return new Map(prev).set(wsId, updated);
        });
      } catch (e) {
        const err = normalizeError(e, "Failed to load tree children");
        console.error("Failed to load tree children:", formatError(err));
        const key = "load-children";
        const now = Date.now();
        const last = toastCooldownRef.current.get(key) ?? 0;
        if (now - last >= 2000) {
          toastCooldownRef.current.set(key, now);
          showToast(`Failed to load tree children: ${formatError(err)}`, "error", 3500);
        }
      } finally {
        setLoadingNodes((prev) => {
          const next = new Set(prev);
          next.delete(node.id);
          return next;
        });
      }
    },
    [showToast, runSilent]
  );

  // Auto-load databases when a new connection is established
  // Triggered by App.tsx setting lastConnectedId after successful connect
  useEffect(() => {
    if (!lastConnectedId) return;
    const runtimeId = activeConnections.get(lastConnectedId);
    if (!runtimeId) return;

    onLastConnectedHandled();

    // Find the engine from workspace
    const item = findWorkspaceItem(workspace.items, lastConnectedId);
    const engine = item?.kind === "Connection" ? item.config.engine : "postgres";

    // Build a synthetic server node to call loadChildren
    loadChildren({
      id: `server-${lastConnectedId}`,
      name: "",
      type: "server",
      children: [],
      meta: { connectionId: runtimeId, workspaceId: lastConnectedId, engine },
    });
  }, [lastConnectedId]); // eslint-disable-line react-hooks/exhaustive-deps

  const selectFromTable = useCallback(
    async (node: DbTreeNode, limit: number, execute: boolean) => {
      if (!node.meta?.connectionId || !node.meta?.workspaceId) return;
      try {
        const sql = await runSilent(
          "buildSelectQuery",
          () =>
            buildSelectQuery(
              node.meta!.connectionId!,
              node.meta!.schema ?? "public",
              node.meta!.table ?? node.name,
              limit
            )
        );
        if (execute) {
          onExecuteQuery(sql, node.meta.connectionId, node.meta.database);
        } else {
          onTableSelect(sql, node.meta.workspaceId, node.meta.database);
        }
      } catch (e) {
        const err = normalizeError(e, "Failed to build query");
        console.error("Failed to build query:", formatError(err));
        const key = "build-query";
        const now = Date.now();
        const last = toastCooldownRef.current.get(key) ?? 0;
        if (now - last >= 2000) {
          toastCooldownRef.current.set(key, now);
          showToast(`Failed to build query: ${formatError(err)}`, "error", 3500);
        }
      }
    },
    [onTableSelect, onExecuteQuery, showToast, runSilent]
  );

  const handleContextMenu = useCallback((node: DbTreeNode | null, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({ x: e.clientX, y: e.clientY, node });
  }, []);

  const handleNodeDoubleClick = useCallback(
    (node: DbTreeNode) => {
      if (node.type === "table" || node.type === "view") {
        selectFromTable(node, 100, false);
      } else if (node.type === "server" && node.meta?.workspaceId) {
        if (!node.meta.isConnected) {
          onConnect(node.meta.workspaceId);
        }
        onServerClick(node.meta.workspaceId);
      }
    },
    [selectFromTable, onServerClick, onConnect]
  );

  const handleNodeClick = useCallback(
    (node: DbTreeNode) => {
      // Don't fire click if we just finished dragging
      if (dragRef.current?.isDragging) return;

      if (node.meta?.workspaceId) {
        onSelectedChange(node.meta.workspaceId);
      }
    },
    [onSelectedChange]
  );

  // Context menu actions
  const menuAction = useCallback(
    (action: string) => async (e: React.MouseEvent) => {
      e.stopPropagation();
      const node = contextMenu?.node;
      setContextMenu(null);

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
        case "rename-folder": {
          if (!node?.meta?.workspaceId) return;
          const newName = window.prompt("New name:", node.name);
          if (!newName) return;
          onRenameFolder(node.meta.workspaceId, newName);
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
          if (!node?.meta?.connectionId || !node?.meta?.workspaceId || !node?.meta?.schema || !node?.meta?.database) return;
          try {
            const routineName = node.name.split(" -> ")[0]; // strip return type suffix
            const definition = await runSilent(
              "getRoutineDefinition",
              () => getRoutineDefinition(
                node.meta!.connectionId!,
                node.meta!.database!,
                node.meta!.schema!,
                routineName
              )
            );
            onTableSelect(definition, node.meta.workspaceId, node.meta.database);
          } catch (e) {
            const err = normalizeError(e, "Failed to load routine definition");
            showToast(formatError(err), "error", 3500);
          }
          break;
        }
        case "refresh": {
          if (node) loadChildren(node);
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
      onRenameFolder,
      onDeleteItem,
      onConnect,
      onDisconnect,
      onNewQuery,
      onEditConnection,
      selectFromTable,
      loadChildren,
      onSaveConnection,
      onTableSelect,
      run,
      runSilent,
      showToast,
    ]
  );

  const renderContextMenu = () => {
    if (!contextMenu) return null;
    const node = contextMenu.node;
    const items: { label: string; action: string; separator?: boolean }[] = [];

    if (!node) {
      items.push({ label: "New Folder", action: "new-folder" });
      items.push({ label: "New Connection", action: "new-connection" });
      items.push({ label: "Import from DBeaver", action: "import-dbeaver" });
    } else if (node.type === "folder") {
      items.push({ label: "New Folder", action: "new-folder" });
      items.push({ label: "New Connection", action: "new-connection" });
      items.push({ label: "Import from DBeaver", action: "import-dbeaver" });
      items.push({ label: "Rename", action: "rename-folder" });
      items.push({ label: "Delete", action: "delete", separator: true });
    } else if (node.type === "server") {
      if (node.meta?.isConnected) {
        items.push({ label: "Disconnect", action: "disconnect" });
        items.push({ label: "Refresh", action: "refresh" });
      } else {
        items.push({ label: "Connect", action: "connect" });
      }
      items.push({ label: "Edit", action: "edit-connection" });
      items.push({ label: "Delete", action: "delete", separator: true });
    } else if (node.type === "database") {
      items.push({ label: "New Query", action: "new-query" });
      items.push({ label: "Copy name", action: "copy-name" });
      items.push({ label: "Refresh", action: "refresh" });
    } else if (node.type === "table" || node.type === "view") {
      items.push({ label: "Select Top 1000 Rows", action: "select-top" });
      items.push({ label: "Refresh", action: "refresh" });
    } else if (node.type === "routine") {
      items.push({ label: "Script as CREATE", action: "script-routine" });
    } else if (node.type === "schema") {
      items.push({ label: "Refresh", action: "refresh" });
    }

    if (items.length === 0) return null;

    return (
      <div
        className="popover fixed z-50 min-w-[210px]"
        style={{ left: contextMenu.x, top: contextMenu.y }}
      >
        {items.map((item) => (
          <div key={item.action}>
            {item.separator && <div className="menu-separator" />}
            <button
              onClick={menuAction(item.action)}
              className="menu-item"
            >
              {item.label}
            </button>
          </div>
        ))}
      </div>
    );
  };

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
      <div
        ref={treeContainerRef}
        className={`flex-1 overflow-auto px-1.5 pb-2 ${dropTargetId === "__root__" ? "bg-accent/10" : ""}`}
        onContextMenu={(e) => {
          if (e.target === e.currentTarget) handleContextMenu(null, e);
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
        ) : (
          treeData.map((node) => (
            <TreeNode
              key={node.id}
              node={node}
              depth={0}
              selectedWorkspaceId={selectedWorkspaceId}
              dropTargetId={dropTargetId}
              loadingNodes={loadingNodes}
              workspace={workspace}
              onToggle={loadChildren}
              onToggleFolder={onToggleFolder}
              onClick={handleNodeClick}
              onDoubleClick={handleNodeDoubleClick}
              onContextMenu={handleContextMenu}
              onMouseDown={handleMouseDown}
            />
          ))
        )}
      </div>

      {renderContextMenu()}
    </div>
  );
});

const ROUTINE_COLOR = "text-[#b480e0]";

function NodeIcon({ node }: { node: DbTreeNode }) {
  switch (node.type) {
    case "folder":
      return <FolderIcon size={15} className="text-warning shrink-0" />;
    case "server":
      return <EngineBadge engine={node.meta?.engine} size={15} dimmed={!node.meta?.isConnected} />;
    case "database":
      return <DatabaseIcon size={14} className="text-accent shrink-0" />;
    case "schema":
      return <SchemaIcon size={14} className="text-text-secondary shrink-0" />;
    case "category":
      return <FolderIcon size={14} className="text-text-muted shrink-0" />;
    case "table":
      return <TableIcon size={14} className="text-accent shrink-0" />;
    case "view":
      return <ViewIcon size={14} className="text-success shrink-0" />;
    case "routine":
      return node.meta?.routineType === "PROCEDURE"
        ? <ProcedureIcon size={14} className={`${ROUTINE_COLOR} shrink-0`} />
        : <FunctionIcon size={14} className={`${ROUTINE_COLOR} shrink-0`} />;
    case "column":
      return node.meta?.isPrimaryKey
        ? <KeyIcon size={13} className="text-warning shrink-0" />
        : <ColumnIcon size={13} className="text-text-muted shrink-0" />;
    default:
      return null;
  }
}

/** Kolumny maja nazwe "col (type) PK NOT NULL" — typ i flagi wyszarzone. */
function NodeLabel({ node }: { node: DbTreeNode }) {
  if (node.type === "column") {
    const idx = node.name.indexOf(" (");
    if (idx > 0) {
      return (
        <span className="truncate">
          {node.name.slice(0, idx)}
          <span className="text-text-muted">{node.name.slice(idx)}</span>
        </span>
      );
    }
  }
  return <span className="truncate">{node.name}</span>;
}

interface TreeNodeProps {
  node: DbTreeNode;
  depth: number;
  selectedWorkspaceId: string | null;
  dropTargetId: string | null;
  loadingNodes: Set<string>;
  workspace: Workspace;
  onToggle: (node: DbTreeNode) => void;
  onToggleFolder: (folderId: string) => void;
  onClick: (node: DbTreeNode) => void;
  onDoubleClick: (node: DbTreeNode) => void;
  onContextMenu: (node: DbTreeNode | null, e: React.MouseEvent) => void;
  onMouseDown: (e: React.MouseEvent, node: DbTreeNode) => void;
}

function TreeNode({
  node,
  depth,
  selectedWorkspaceId,
  dropTargetId,
  loadingNodes,
  workspace,
  onToggle,
  onToggleFolder,
  onClick,
  onDoubleClick,
  onContextMenu,
  onMouseDown,
}: TreeNodeProps) {
  const isLeaf = node.type === "column" || node.type === "routine";
  const isFolder = node.type === "folder";
  const isCategory = node.type === "category";
  const isDisconnectedServer = node.type === "server" && !node.meta?.isConnected;
  const isSelected = node.meta?.workspaceId === selectedWorkspaceId;
  const isDragTarget = isFolder && dropTargetId === node.meta?.workspaceId;

  // For folders, use workspace expanded state. For DB nodes, use local state.
  const folderExpanded = useMemo(() => {
    if (!isFolder || !node.meta?.workspaceId) return false;
    function findExpanded(items: WorkspaceItem[]): boolean {
      for (const item of items) {
        if (item.kind === "Folder" && item.id === node.meta!.workspaceId) {
          return item.expanded;
        }
        if (item.kind === "Folder") {
          const found = findExpanded(item.children);
          if (found) return true;
        }
      }
      return false;
    }
    return findExpanded(workspace.items);
  }, [isFolder, node.meta?.workspaceId, workspace.items]);

  const [localOpen, setLocalOpen] = useState(false);
  const hadChildrenRef = useRef(false);

  const hasLoadedChildren = node.children && node.children.length > 0;

  // Auto-expand server nodes when children first appear (after connect)
  if (node.type === "server" && hasLoadedChildren && !hadChildrenRef.current) {
    hadChildrenRef.current = true;
    if (!localOpen) setLocalOpen(true);
  }

  const isOpen = isFolder ? folderExpanded : localOpen;

  const handleClick = () => {
    onClick(node);

    if (isLeaf || isDisconnectedServer) return;

    if (isFolder) {
      onToggleFolder(node.meta!.workspaceId!);
      return;
    }

    if (isCategory) {
      setLocalOpen((prev) => !prev);
      return;
    }

    const willOpen = !localOpen;
    setLocalOpen(willOpen);
    if (willOpen && !hasLoadedChildren) {
      onToggle(node);
    }
  };

  const handleDoubleClick = () => {
    onDoubleClick(node);
  };

  return (
    <div>
      <div
        className={`flex items-center gap-1.5 h-[26px] pr-2 cursor-pointer text-[12.5px] select-none rounded-md
          ${isDisconnectedServer ? "text-text-muted" : "text-text-primary"}
          ${isSelected ? "bg-accent/20" : "hover:bg-text-primary/5"}
          ${isDragTarget ? "bg-accent/20 outline outline-1 outline-accent" : ""}`}
        style={{ paddingLeft: `${depth * 16 + 4}px` }}
        data-ws-id={node.meta?.workspaceId}
        data-node-type={node.type}
        onClick={handleClick}
        onDoubleClick={handleDoubleClick}
        onContextMenu={(e) => onContextMenu(node, e)}
        onMouseDown={(e) => onMouseDown(e, node)}
      >
        {isLeaf ? (
          <span className="w-3.5 shrink-0" />
        ) : loadingNodes.has(node.id) ? (
          <span className="w-3.5 h-3.5 flex items-center justify-center shrink-0">
            <span className="w-2.5 h-2.5 border-[1.5px] border-accent border-t-transparent rounded-full animate-spin" />
          </span>
        ) : (
          <ChevronRightIcon
            size={14}
            className={`shrink-0 text-text-muted transition-transform duration-100 ${isOpen ? "rotate-90" : ""}`}
          />
        )}
        <NodeIcon node={node} />
        <NodeLabel node={node} />
        {node.type === "server" && connectionColorHex(node.meta?.color) && (
          <span
            className="w-2 h-2 rounded-full shrink-0"
            style={{ backgroundColor: connectionColorHex(node.meta?.color), opacity: node.meta?.isConnected ? 1 : 0.5 }}
          />
        )}
        {isCategory && node.children && node.children.length > 0 && (
          <span className="ml-auto pl-2 text-[11px] text-text-muted">{node.children.length}</span>
        )}
      </div>
      {isOpen && node.children && node.children.map((child) => (
        <TreeNode
          key={child.id}
          node={child}
          depth={depth + 1}
          selectedWorkspaceId={selectedWorkspaceId}
          dropTargetId={dropTargetId}
          loadingNodes={loadingNodes}
          workspace={workspace}
          onToggle={onToggle}
          onToggleFolder={onToggleFolder}
          onClick={onClick}
          onDoubleClick={onDoubleClick}
          onContextMenu={onContextMenu}
          onMouseDown={onMouseDown}
        />
      ))}
    </div>
  );
}

function updateNodeChildren(
  nodes: DbTreeNode[],
  id: string,
  children: DbTreeNode[]
): DbTreeNode[] {
  return nodes.map((node) => {
    if (node.id === id) {
      return { ...node, children };
    }
    if (node.children) {
      return { ...node, children: updateNodeChildren(node.children, id, children) };
    }
    return node;
  });
}
