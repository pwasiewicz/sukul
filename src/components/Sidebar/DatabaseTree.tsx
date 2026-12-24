import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EngineBadge, engineName } from "../ui/EngineBadge";
import { connectionColorHex } from "../../utils/connectionColors";
import {
  ChevronRightIcon,
  CloseIcon,
  ColumnIcon,
  ConstraintIcon,
  DatabaseIcon,
  FolderIcon,
  FunctionIcon,
  IndexIcon,
  KeyIcon,
  PlusIcon,
  ProcedureIcon,
  SchemaIcon,
  SearchIcon,
  ServerIcon,
  ShieldIcon,
  TableIcon,
  TriggerIcon,
  UserIcon,
  UsersIcon,
  ViewIcon,
} from "../ui/Icons";
import { ask, open } from "@tauri-apps/plugin-dialog";
import type {
  DatabaseEngine,
  Workspace,
  WorkspaceItem,
  SavedConnectionConfig,
  DbTreeNode,
  TableChild,
  TableDetails,
  TreeColumn,
} from "../../types/database";
import { isDescendantOf, findWorkspaceItem } from "../../utils/workspace";
import { formatError, normalizeError } from "../../utils/errors";
import { useToast } from "../ToastHost";
import {
  buildSelectQuery,
  dropDatabase,
  getDatabases,
  getRoutineDefinition,
  getRoutines,
  getSchemas,
  getTableDetails,
  getTables,
  importDbeaver,
  renameDatabase,
  scriptObject,
  scriptTableChild,
  securityList,
  type ChildScriptAction,
  type ScriptAction,
} from "../../api/tauri";
import { useTauriCommand } from "../../hooks/useTauriCommand";
import { DropDatabaseDialog } from "./DropDatabaseDialog";
import { invalidateSchemaCache } from "../Editor/schemaMetadata";
import { emitDatabaseRenamed } from "../../utils/databaseEvents";
import { canBackupDatabase, canRenameDatabase } from "../../utils/engineCapabilities";
import { principalNodes, securityCategory, useSecurityTree } from "./useSecurityTree";
import { databaseSecurity, ROLE_FOLDERS, SERVER_SECURITY } from "../../utils/principal";

// Okno restore (z przegladarka plikow serwera) ladowane dopiero przy otwarciu
const RestoreDatabaseDialog = lazy(() =>
  import("./RestoreDatabaseDialog").then((m) => ({ default: m.RestoreDatabaseDialog }))
);

// Backup do pliku (pg_dump, mysqldump) — tez dopiero przy otwarciu
const BackupDatabaseDialog = lazy(() =>
  import("./Backup/BackupDatabaseDialog").then((m) => ({ default: m.BackupDatabaseDialog }))
);

// Monitor aktywnosci serwera — tez dopiero przy otwarciu
const ActivityMonitorDialog = lazy(() =>
  import("./Activity/ActivityMonitorDialog").then((m) => ({ default: m.ActivityMonitorDialog }))
);

interface ActivityTarget {
  connectionId: string;
  workspaceId: string;
  engine: DatabaseEngine | undefined;
  serverLabel: string;
}

interface BackupTarget {
  connectionId: string;
  workspaceId: string;
  engine: "postgres" | "mysql";
  serverLabel: string;
  database: string;
}

interface RestoreTarget {
  connectionId: string;
  workspaceId: string;
  serverLabel: string;
  database?: string;
}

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

interface ContextMenuState {
  x: number;
  y: number;
  node: DbTreeNode | null;
}

interface MenuItem {
  label: string;
  action: string;
  separator?: boolean;
  children?: MenuItem[];
}

/** Podmenu "Script as" (akcje `script:<ScriptAction>`). */
function scriptAsMenu(isView: boolean): MenuItem {
  const children: MenuItem[] = [
    { label: "CREATE", action: "script:create" },
    { label: "DROP", action: "script:drop" },
    { label: "DROP and CREATE", action: "script:drop_create" },
    { label: "SELECT", action: "script:select", separator: true },
  ];
  if (!isView) {
    children.push(
      { label: "INSERT", action: "script:insert" },
      { label: "UPDATE", action: "script:update" },
      { label: "DELETE", action: "script:delete" }
    );
  }
  return { label: isView ? "Script View as" : "Script Table as", action: "script-menu", children };
}

const CHILD_LABEL: Record<TableChild["kind"], string> = {
  pk: "Key",
  unique: "Key",
  fk: "Key",
  check: "Constraint",
  default: "Constraint",
  exclude: "Constraint",
  index: "Index",
  trigger: "Trigger",
};

/** Podmenu "Script as" klucza/ograniczenia/indeksu/triggera (akcje `child:<rodzaj>`). */
function scriptChildMenu(child: TableChild): MenuItem {
  return {
    label: `Script ${CHILD_LABEL[child.kind]} as`,
    action: "child-script-menu",
    children: [
      { label: "CREATE", action: "child:create" },
      { label: "DROP", action: "child:drop" },
      { label: "DROP and CREATE", action: "child:drop_create" },
    ],
  };
}

/** Dopisek kolumny jak w SSMS: "PK, FK, int, not null". */
function columnDetail(col: TreeColumn): string {
  const parts: string[] = [];
  if (col.is_primary_key) parts.push("PK");
  if (col.is_foreign_key) parts.push("FK");
  parts.push(col.data_type, col.is_nullable ? "null" : "not null");
  return parts.join(", ");
}

/** Opis klucza/ograniczenia/indeksu/triggera w drzewie, np. "PK, clustered (Id)". */
function childDetail(c: TableChild): string {
  const cols = c.columns.join(", ");
  switch (c.kind) {
    case "pk":
    case "unique":
      return cols;
    case "fk":
      return `${cols} → ${c.references ?? "?"}`;
    case "check":
    case "exclude":
      return c.expression ?? "";
    case "default":
      return `${cols} = ${c.expression ?? ""}`;
    case "index": {
      const parts: string[] = [];
      if (c.is_primary) parts.push("PK");
      else if (c.is_unique) parts.push("unique");
      let shape = c.index_type ?? "";
      if (c.columns.length > 0) shape += ` (${cols})`;
      if (c.included.length > 0) shape += ` include (${c.included.join(", ")})`;
      if (c.expression) shape += ` where ${c.expression}`;
      parts.push(shape.trim());
      return parts.join(", ");
    }
    case "trigger":
      return `${c.timing ?? ""} ${c.events.join(", ")}${c.per_statement ? ", statement" : ""}`.trim();
  }
}

/**
 * Foldery pod tabela/widokiem: Columns, Keys, Constraints, Indexes, Triggers.
 * Tabela ma zawsze wszystkie (jak SSMS), widok tylko niepuste poza Columns.
 */
function tableChildren(node: DbTreeNode, details: TableDetails): DbTreeNode[] {
  const meta = {
    connectionId: node.meta!.connectionId,
    workspaceId: node.meta!.workspaceId,
    engine: node.meta!.engine,
    database: node.meta!.database,
    schema: node.meta!.schema,
    table: node.meta!.table,
  };
  const columns: DbTreeNode[] = details.columns.map((col) => ({
    id: `${node.id}/col/${col.name}`,
    name: col.name,
    type: "column",
    meta: { ...meta, detail: columnDetail(col), dataType: col.data_type, isPrimaryKey: col.is_primary_key, isForeignKey: col.is_foreign_key },
  }));
  const childNodes = (folder: string, items: TableChild[]): DbTreeNode[] =>
    items.map((child) => ({
      id: `${node.id}/${folder}/${child.kind}/${child.name}`,
      name: child.name,
      type: "child",
      meta: { ...meta, detail: childDetail(child), child },
    }));
  const folders: [string, string, DbTreeNode[]][] = [
    ["columns", "Columns", columns],
    ["keys", "Keys", childNodes("keys", details.keys)],
    ["constraints", "Constraints", childNodes("constraints", details.constraints)],
    ["indexes", "Indexes", childNodes("indexes", details.indexes)],
    ["triggers", "Triggers", childNodes("triggers", details.triggers)],
  ];
  return folders
    .filter(([key, , kids]) => node.type === "table" || key === "columns" || kids.length > 0)
    .map(([key, label, kids]) => ({
      id: `${node.id}/cat/${key}`,
      name: label,
      type: "category" as const,
      children: kids,
      meta,
    }));
}

// Custom mouse-based DnD state (HTML5 DnD doesn't work in WebView2)
interface DragState {
  workspaceId: string;
  startY: number;
  isDragging: boolean; // true after moving 5px threshold
}

interface FlatRow {
  node: DbTreeNode;
  depth: number;
  isOpen: boolean;
}

/** Wysokosc wiersza drzewa (h-[26px]) — wirtualizacja liczy na stalej wysokosci. */
const ROW_H = 26;
/** Okno renderowania przesuwa sie skokowo co tyle wierszy (mniej re-renderow przy scrollu). */
const SCROLL_STEP = 20;
const FILTER_DEBOUNCE_MS = 150;
/** Kolumny i obiekty tabel dopasowujemy od 2 znakow — 1 znak rozwinalby prawie kazda tabele. */
const COLUMN_MATCH_MIN_LEN = 2;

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
  const { run, runSilent } = useTauriCommand();
  const toastCooldownRef = useRef<Map<string, number>>(new Map());
  const [dbChildren, setDbChildren] = useState<Map<string, DbTreeNode[]>>(new Map());
  const dbChildrenRef = useRef(dbChildren);
  dbChildrenRef.current = dbChildren;
  const [loadingNodes, setLoadingNodes] = useState<Set<string>>(new Set());
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [openSubmenu, setOpenSubmenu] = useState<string | null>(null);
  /** Wezly, dla ktorych generuje sie "Script as" — drugie klikniecie nie otwiera drugiej karty. */
  const scriptingRef = useRef<Set<string>>(new Set());
  /** Te same wezly jako stan — etykieta "Scripting…" na wierszu (wolny serwer = kilka sekund). */
  const [scriptingNodes, setScriptingNodes] = useState<Set<string>>(new Set());
  const beginScripting = useCallback((id: string) => {
    if (scriptingRef.current.has(id)) return false;
    scriptingRef.current.add(id);
    setScriptingNodes((prev) => new Set(prev).add(id));
    return true;
  }, []);
  const endScripting = useCallback((id: string) => {
    scriptingRef.current.delete(id);
    setScriptingNodes((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }, []);
  /** Zaladowane foldery Security (takze puste) - do przeladowania po zmianie kont */
  const loadedSecurityRef = useRef<Set<string>>(new Set());
  const [dropTarget, setDropTarget] = useState<DbTreeNode | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<RestoreTarget | null>(null);
  const [backupTarget, setBackupTarget] = useState<BackupTarget | null>(null);
  const [activityTarget, setActivityTarget] = useState<ActivityTarget | null>(null);
  // Ostatnio klikniety wiersz (podswietlenie + cel klawisza Delete)
  const [activeNodeId, setActiveNodeId] = useState<string | null>(null);
  // Edycja nazwy w wierszu (F2): stan do renderu, ref do synchronicznych sprawdzen
  // (blur po Escape/Enter i w trakcie ask() nie moze zatwierdzic drugi raz)
  const [renaming, setRenaming] = useState<RenameState | null>(null);
  const renamingRef = useRef<RenameState | null>(null);
  // Wpisany tekst - wiersz wirtualizowany odmontowuje sie przy przewijaniu (bez blur)
  const renameDraftRef = useRef<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null); // folder id or "__root__"
  const dragRef = useRef<DragState | null>(null);
  const treeContainerRef = useRef<HTMLDivElement>(null);
  // Stan rozwiniecia wezlow DB (folderow — w workspace). Poza wierszami, zeby przetrwal
  // odmontowanie (filtr, wirtualizacja).
  const [openNodes, setOpenNodes] = useState<Set<string>>(new Set());
  // Filtr: `filter` = wartosc pola, `query` = zastosowana fraza (z opoznieniem)
  const [filter, setFilter] = useState("");
  const [query, setQuery] = useState("");
  // Wezly wymuszenie rozwiniete przez filtr, ktore uzytkownik zwinal (tylko do zmiany frazy)
  const [filterCollapsed, setFilterCollapsed] = useState<Set<string>>(new Set());
  const filterInputRef = useRef<HTMLInputElement>(null);
  const filterTimerRef = useRef<number | undefined>(undefined);
  const [scrollBucket, setScrollBucket] = useState(0);
  const [viewHeight, setViewHeight] = useState(600);

  // Clear DB children (and their expansion state) when a connection is disconnected
  useEffect(() => {
    setOpenNodes((prev) => {
      if (prev.size === 0) return prev;
      const active = [...activeConnections.keys()];
      const next = new Set([...prev].filter((id) => active.some((ws) => id.includes(ws))));
      return next.size === prev.size ? prev : next;
    });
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

  /**
   * Laduje dzieci wezla. Serwer: lista baz od nowa. Domyslnie (Refresh, polaczenie) stare
   * poddrzewa baz sa zwijane — inaczej rozwiniete bazy zostalyby puste. `keepExcept`
   * (DROP/RESTORE/RENAME): zaladowane dzieci pozostalych baz i folderu Security zostaja,
   * odrzucane tylko dla podanych id wezlow.
   */
  const loadChildren = useCallback(
    async (node: DbTreeNode, opts?: { keepExcept?: ReadonlySet<string> }) => {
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
            children.push(
              securityCategory(wsId, SERVER_SECURITY[engine], { connectionId: connId, workspaceId: wsId, engine })
            );
            const keepExcept = opts?.keepExcept;
            const previous = dbChildrenRef.current.get(wsId);
            if (keepExcept && previous) {
              const loaded = new Map(previous.map((n) => [n.id, n.children]));
              children = children.map((n) =>
                keepExcept.has(n.id) ? n : { ...n, children: loaded.get(n.id) ?? n.children }
              );
            } else if (previous) {
              const stale = new Set<string>();
              collectAllIds(previous, stale);
              setOpenNodes((prev) =>
                [...stale].some((id) => prev.has(id)) ? new Set([...prev].filter((id) => !stale.has(id))) : prev
              );
            }
            setDbChildren((prev) => new Map(prev).set(wsId, children));
            setOpenNodes((prev) => (prev.has(node.id) ? prev : new Set(prev).add(node.id)));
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
            if (engine === "mssql") {
              const db = node.meta!.database!;
              children.push(
                securityCategory(`${wsId}-${db}`, databaseSecurity(db), {
                  connectionId: connId,
                  workspaceId: wsId,
                  engine,
                  database: db,
                })
              );
            }
            break;
          }
          case "security": {
            const folder = node.meta!.security!;
            const items = await runSilent("securityList", () => securityList(connId, folder));
            children = principalNodes(node, items);
            loadedSecurityRef.current.add(node.id);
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

            // Indeks w id: przeciazone funkcje (PG) maja te sama nazwe — id musi byc unikalne (klucz React)
            const funcNodes = routines
              .filter((r) => r.routine_type === "FUNCTION")
              .map((r, i) => ({
                id: `routine-${wsId}-${db}-${sch}-${r.name}-f${i}`,
                name: r.data_type ? `${r.name} -> ${r.data_type}` : r.name,
                type: "routine" as const,
                meta: { ...baseMeta, routineType: "FUNCTION" },
              }));

            const procNodes = routines
              .filter((r) => r.routine_type === "PROCEDURE")
              .map((r, i) => ({
                id: `routine-${wsId}-${db}-${sch}-${r.name}-p${i}`,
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
            const details = await runSilent("getTableDetails", () =>
              getTableDetails(connId, node.meta!.database!, node.meta!.schema!, node.meta!.table!)
            );
            children = tableChildren(node, details);
            // Pierwsze rozwiniecie (nie Refresh) od razu pokazuje kolumny
            if (!node.children?.length) {
              const columnsId = `${node.id}/cat/columns`;
              setOpenNodes((prev) => (prev.has(columnsId) ? prev : new Set(prev).add(columnsId)));
            }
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

  /**
   * Script as CREATE/DROP klucza, ograniczenia, indeksu albo triggera. Skrypt z aktualnego
   * katalogu serwera (drzewo moze byc nieaktualne), spinner na wierszu jak przy tabeli.
   */
  const openChildScript = useCallback(
    async (node: DbTreeNode, action: ChildScriptAction) => {
      const meta = node.meta;
      const child = meta?.child;
      if (!child || !meta.connectionId || !meta.workspaceId || !meta.database || !meta.schema || !meta.table) return;
      if (!beginScripting(node.id)) return;
      try {
        const sql = await run("scriptTableChild", () =>
          scriptTableChild(meta.connectionId!, meta.database!, meta.schema!, meta.table!, child.kind, child.name, action)
        );
        onOpenScript(sql, meta.workspaceId!, meta.database);
      } catch {
        // toast z useTauriCommand
      } finally {
        endScripting(node.id);
      }
    },
    [onOpenScript, run, beginScripting, endScripting]
  );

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

  const setRename = useCallback((next: RenameState | null) => {
    if (next?.id !== renamingRef.current?.id) renameDraftRef.current = null;
    renamingRef.current = next;
    setRenaming(next);
  }, []);

  const setRenameDraft = useCallback((value: string) => {
    renameDraftRef.current = value;
  }, []);

  /**
   * Po DROP/RESTORE/RENAME: zwija wezly zmienionych baz (id z danych drzewa — nazwy moga
   * zawierac "-", wiec prefiks id nie wystarcza) i przeladowuje liste baz serwera.
   */
  const reloadServerAfterDatabaseChange = useCallback(
    (workspaceId: string, connectionId: string, engine: DatabaseEngine | undefined, databases: string[]) => {
      const roots = dbChildrenRef.current.get(workspaceId);
      const stale = new Set<string>();
      for (const db of databases) collectSubtreeIds(roots, `db-${workspaceId}-${db}`, stale);
      setOpenNodes((prev) => {
        if (![...stale].some((id) => prev.has(id))) return prev;
        const next = new Set(prev);
        stale.forEach((id) => next.delete(id));
        return next;
      });
      loadChildren(
        {
          id: `server-${workspaceId}`,
          name: "",
          type: "server",
          children: [],
          meta: { connectionId, workspaceId, engine },
        },
        { keepExcept: stale }
      );
    },
    [loadChildren]
  );

  /** F2 / "Rename": nazwa bazy (PG, MSSQL) albo folderu workspace edytowana w wierszu. */
  const startRename = useCallback(
    (node: DbTreeNode) => {
      const cur = renamingRef.current;
      if (cur?.busy) return;
      const canStart =
        (node.type === "folder" && !!node.meta?.workspaceId) ||
        (node.type === "database" && !!node.meta?.connectionId && !!node.meta.database);
      if (!canStart || cur?.id === node.id) return;
      if (node.type === "database" && !canRenameDatabase(node.meta?.engine)) {
        showToast(`${engineName(node.meta?.engine)} cannot rename a database`, "warning", 3000);
        return;
      }
      // Pole innego wiersza znika bez blur: folder zapisuje wpisany tekst (jak blur), baza — anuluje
      if (cur && cur.node.type === "folder") {
        const draft = renameDraftRef.current?.trim();
        if (draft && draft !== cur.node.name) onRenameFolder(cur.node.meta!.workspaceId!, draft);
      }
      setRename({ id: node.id, node, busy: false });
    },
    [setRename, showToast, onRenameFolder]
  );

  /** `value` = null: anulowanie (Escape, a dla bazy takze blur). Blad serwera zostawia pole do poprawki. */
  const submitRename = useCallback(
    async (node: DbTreeNode, value: string | null) => {
      const cur = renamingRef.current;
      if (!cur || cur.id !== node.id || cur.busy) return;
      const finish = () => {
        setRename(null);
        treeContainerRef.current?.focus();
      };
      const name = value?.trim();
      const original = node.type === "database" ? (node.meta?.database ?? node.name) : node.name;
      if (!name || name === original) return finish();

      if (node.type === "folder") {
        onRenameFolder(node.meta!.workspaceId!, name);
        return finish();
      }
      const meta = node.meta;
      if (node.type !== "database" || !meta?.connectionId || !meta.workspaceId || !meta.database) return finish();
      const { connectionId, workspaceId, database, engine } = meta;

      // busy przed ask(): blur pola przy otwarciu okna nie zatwierdzi drugi raz
      setRename({ id: node.id, node, busy: true });
      if (isProductionConnection(workspaceId)) {
        const ok = await ask(`Rename database "${database}" to "${name}" on a production connection?`, {
          title: "Rename database",
          kind: "warning",
        });
        if (!ok) return finish();
      }
      try {
        await run("renameDatabase", () => renameDatabase(connectionId, database, name));
      } catch {
        // toast z useTauriCommand; pole zostaje do poprawki
        setRename({ id: node.id, node, busy: false });
        return;
      }
      // Odbiorcy: metadane podpowiedzi, indeks Ctrl+T, karty i selektor bazy edytora
      emitDatabaseRenamed({ connectionId, workspaceId, from: database, to: name });
      showToast(`Database "${database}" renamed to "${name}"`, "success", 3000);
      setActiveNodeId(`db-${workspaceId}-${name}`);
      finish();
      reloadServerAfterDatabaseChange(workspaceId, connectionId, engine, [database]);
    },
    [setRename, onRenameFolder, isProductionConnection, run, showToast, reloadServerAfterDatabaseChange]
  );

  const handleContextMenu = useCallback((node: DbTreeNode | null, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (node) setActiveNodeId(node.id);
    setContextMenu({ x: e.clientX, y: e.clientY, node });
    setOpenSubmenu(null);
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
    [onSelectedChange, onToggleFolder, loadChildren]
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
        const meta = node?.meta;
        if (!node || !meta?.connectionId || !meta.workspaceId || !meta.database) return;
        // Spinner na wierszu: na MSSQL skrypt moze czekac w kolejce za ladowaniem podpowiedzi
        if (!beginScripting(node.id)) return;
        try {
          const sql = await run("scriptObject", () =>
            scriptObject(
              meta.connectionId!,
              meta.database!,
              meta.schema ?? "public",
              meta.table ?? node.name,
              node.type === "view",
              action.slice("script:".length) as ScriptAction
            )
          );
          onOpenScript(sql, meta.workspaceId, meta.database);
        } catch {
          // toast z useTauriCommand
        } finally {
          endScripting(node.id);
        }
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
          if (node?.meta?.connectionId && node.meta.database) setDropTarget(node);
          break;
        }
        case "restore-database": {
          const meta = node?.meta;
          if (!meta?.connectionId || !meta.workspaceId) return;
          const item = findWorkspaceItem(workspace.items, meta.workspaceId);
          setRestoreTarget({
            connectionId: meta.connectionId,
            workspaceId: meta.workspaceId,
            serverLabel: item?.kind === "Connection" ? item.config.display_name : node!.name,
            database: node!.type === "database" ? meta.database : undefined,
          });
          break;
        }
        case "activity-monitor": {
          const meta = node?.meta;
          if (!meta?.connectionId || !meta.workspaceId) return;
          const item = findWorkspaceItem(workspace.items, meta.workspaceId);
          setActivityTarget({
            connectionId: meta.connectionId,
            workspaceId: meta.workspaceId,
            engine: meta.engine,
            serverLabel: item?.kind === "Connection" ? item.config.display_name : node!.name,
          });
          break;
        }
        case "backup-database": {
          const meta = node?.meta;
          if (!meta?.connectionId || !meta.workspaceId || !meta.database) return;
          if (!canBackupDatabase(meta.engine)) return;
          const item = findWorkspaceItem(workspace.items, meta.workspaceId);
          setBackupTarget({
            connectionId: meta.connectionId,
            workspaceId: meta.workspaceId,
            engine: meta.engine,
            serverLabel: item?.kind === "Connection" ? item.config.display_name : meta.workspaceId,
            database: meta.database,
          });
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
      onTableSelect,
      onOpenScript,
      openChildScript,
      handleSecurityAction,
      beginScripting,
      endScripting,
      workspace,
      run,
      runSilent,
      showToast,
    ]
  );

  const closeDropDialog = useCallback(() => setDropTarget(null), []);
  const closeRestoreDialog = useCallback(() => setRestoreTarget(null), []);
  const closeBackupDialog = useCallback(() => setBackupTarget(null), []);
  const closeActivityMonitor = useCallback(() => setActivityTarget(null), []);
  /** Zapytanie sesji z monitora w nowej karcie; okno sie zamyka, zeby karta byla widoczna. */
  const openActivityQuery = useCallback(
    (sql: string, workspaceId: string, database?: string) => {
      onOpenScript(sql, workspaceId, database);
      setActivityTarget(null);
    },
    [onOpenScript]
  );

  /** Po restore: nowa/nadpisana baza w drzewie i w podpowiedziach. */
  const handleRestored = useCallback(
    (database: string) => {
      const t = restoreTarget;
      if (!t) return;
      invalidateSchemaCache(t.connectionId);
      showToast(`Database "${database}" restored`, "success", 3000);
      // Wezly nadpisanej bazy maja nieaktualne dzieci - zwijamy je
      reloadServerAfterDatabaseChange(t.workspaceId, t.connectionId, "mssql", [database]);
    },
    [restoreTarget, showToast, reloadServerAfterDatabaseChange]
  );

  const openRestoreScript = useCallback(
    (sql: string) => {
      if (!restoreTarget) return;
      onOpenScript(sql, restoreTarget.workspaceId);
      setRestoreTarget(null);
    },
    [restoreTarget, onOpenScript]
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
      setDropTarget(node);
    },
    [activeRow, startRename]
  );

  // Podswietlony wiersz: klikniety, a gdy zaznaczenie zmieniono z zewnatrz — wiersz polaczenia/folderu
  const highlightedId =
    activeRow && activeRow.meta?.workspaceId === selectedWorkspaceId
      ? activeRow.id
      : selectedWorkspaceId;

  const confirmDropDatabase = useCallback(
    async (force: boolean) => {
      const meta = dropTarget?.meta;
      if (!meta?.connectionId || !meta.workspaceId || !meta.database) return;
      const { connectionId, workspaceId, database, engine } = meta;
      await runSilent("dropDatabase", () => dropDatabase(connectionId, database, force));
      invalidateSchemaCache(connectionId);
      setDropTarget(null);
      showToast(`Database "${database}" dropped`, "success", 3000);
      // Zwiniecie wezlow usunietej bazy + przeladowanie listy baz serwera
      reloadServerAfterDatabaseChange(workspaceId, connectionId, engine, [database]);
    },
    [dropTarget, runSilent, showToast, reloadServerAfterDatabaseChange]
  );

  const renderContextMenu = () => {
    if (!contextMenu) return null;
    const node = contextMenu.node;
    const items: MenuItem[] = [];

    if (!node) {
      items.push({ label: "New Folder", action: "new-folder" });
      items.push({ label: "New Connection", action: "new-connection" });
      items.push({ label: "Import from DBeaver", action: "import-dbeaver" });
    } else if (node.type === "folder") {
      items.push({ label: "New Folder", action: "new-folder" });
      items.push({ label: "New Connection", action: "new-connection" });
      items.push({ label: "Import from DBeaver", action: "import-dbeaver" });
      items.push({ label: "Rename", action: "rename" });
      items.push({ label: "Delete", action: "delete", separator: true });
    } else if (node.type === "server") {
      if (node.meta?.isConnected) {
        items.push({ label: "Disconnect", action: "disconnect" });
        items.push({ label: "Refresh", action: "refresh" });
        items.push({ label: "Activity Monitor...", action: "activity-monitor", separator: true });
        if (node.meta.engine === "mssql") {
          items.push({ label: "Restore Database...", action: "restore-database" });
        }
      } else {
        items.push({ label: "Connect", action: "connect" });
      }
      items.push({ label: "Edit", action: "edit-connection" });
      items.push({ label: "Delete", action: "delete", separator: true });
    } else if (node.type === "database") {
      items.push({ label: "New Query", action: "new-query" });
      items.push({ label: "Copy name", action: "copy-name" });
      items.push({ label: "Refresh", action: "refresh" });
      if (canRenameDatabase(node.meta?.engine)) items.push({ label: "Rename", action: "rename" });
      // Operacje na calej bazie: jedna grupa, separator przed pierwsza
      const maintenance: MenuItem[] = [];
      if (node.meta?.engine === "mssql") maintenance.push({ label: "Restore Database...", action: "restore-database" });
      if (canBackupDatabase(node.meta?.engine)) {
        maintenance.push({ label: "Back Up Database...", action: "backup-database" });
      }
      maintenance.push({ label: "Drop Database...", action: "drop-database" });
      maintenance[0].separator = true;
      items.push(...maintenance);
    } else if (node.type === "table" || node.type === "view") {
      items.push({ label: "Select Top 1000 Rows", action: "select-top" });
      items.push(scriptAsMenu(node.type === "view"));
      items.push({ label: "Refresh", action: "refresh", separator: true });
    } else if (node.type === "routine") {
      items.push({ label: "Script as CREATE", action: "script-routine" });
    } else if (node.type === "child" && node.meta?.child) {
      items.push(scriptChildMenu(node.meta.child));
      items.push({ label: "Copy name", action: "copy-name", separator: true });
    } else if (node.type === "column") {
      items.push({ label: "Copy name", action: "copy-name" });
    } else if (node.type === "schema") {
      items.push({ label: "Refresh", action: "refresh" });
    } else {
      items.push(...(securityMenu(node) ?? []));
    }

    if (items.length === 0) return null;

    return (
      <div
        className="popover fixed z-50 min-w-[210px]"
        style={{ left: contextMenu.x, top: contextMenu.y }}
      >
        {items.map((item) => (
          <div
            key={item.action}
            className="relative"
            onMouseEnter={() => setOpenSubmenu(item.children ? item.action : null)}
          >
            {item.separator && <div className="menu-separator" />}
            {item.children ? (
              <>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpenSubmenu((cur) => (cur === item.action ? null : item.action));
                  }}
                  className="menu-item"
                  data-open={openSubmenu === item.action || undefined}
                >
                  {item.label}
                  <ChevronRightIcon size={12} className="opacity-70" />
                </button>
                {openSubmenu === item.action && (
                  <div
                    className={`popover absolute top-0 -mt-1 min-w-[170px] ${
                      contextMenu.x + 420 > window.innerWidth ? "right-full mr-1" : "left-full ml-1"
                    }`}
                  >
                    {item.children.map((child) => (
                      <div key={child.action}>
                        {child.separator && <div className="menu-separator" />}
                        <button onClick={menuAction(child.action)} className="menu-item">
                          {child.label}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <button onClick={menuAction(item.action)} className="menu-item">
                {item.label}
              </button>
            )}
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

      {renderContextMenu()}
      {dropTarget?.meta?.database && (
        <DropDatabaseDialog
          database={dropTarget.meta.database}
          engine={dropTarget.meta.engine ?? "postgres"}
          isProduction={isProductionConnection(dropTarget.meta.workspaceId)}
          onConfirm={confirmDropDatabase}
          onClose={closeDropDialog}
        />
      )}
      {securityDialog}
      {activityTarget && (
        <Suspense fallback={null}>
          <ActivityMonitorDialog
            connectionId={activityTarget.connectionId}
            workspaceId={activityTarget.workspaceId}
            engine={activityTarget.engine}
            serverLabel={activityTarget.serverLabel}
            isProduction={isProductionConnection(activityTarget.workspaceId)}
            onOpenScript={openActivityQuery}
            onClose={closeActivityMonitor}
          />
        </Suspense>
      )}
      {backupTarget && (
        <Suspense fallback={null}>
          <BackupDatabaseDialog
            connectionId={backupTarget.connectionId}
            workspaceId={backupTarget.workspaceId}
            engine={backupTarget.engine}
            serverLabel={backupTarget.serverLabel}
            database={backupTarget.database}
            onClose={closeBackupDialog}
          />
        </Suspense>
      )}
      {restoreTarget && (
        <Suspense fallback={null}>
          <RestoreDatabaseDialog
            connectionId={restoreTarget.connectionId}
            workspaceId={restoreTarget.workspaceId}
            serverLabel={restoreTarget.serverLabel}
            initialDatabase={restoreTarget.database}
            isProduction={isProductionConnection(restoreTarget.workspaceId)}
            onRestored={handleRestored}
            onOpenScript={openRestoreScript}
            onClose={closeRestoreDialog}
          />
        </Suspense>
      )}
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
      return node.id.startsWith("sec-")
        ? <ShieldIcon size={14} className="text-text-muted shrink-0" />
        : <FolderIcon size={14} className="text-text-muted shrink-0" />;
    case "security":
      return <FolderIcon size={14} className="text-text-muted shrink-0" />;
    case "principal": {
      const dim = node.meta?.principal?.disabled ? " opacity-50" : "";
      return node.meta?.security && ROLE_FOLDERS.includes(node.meta.security.kind)
        ? <UsersIcon size={14} className={`text-success shrink-0${dim}`} />
        : <UserIcon size={14} className={`text-accent shrink-0${dim}`} />;
    }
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
        : node.meta?.isForeignKey
          ? <KeyIcon size={13} className="text-text-secondary shrink-0" />
          : <ColumnIcon size={13} className="text-text-muted shrink-0" />;
    case "child": {
      const kind = node.meta?.child?.kind;
      const dim = node.meta?.child?.disabled ? " opacity-50" : "";
      switch (kind) {
        case "pk":
          return <KeyIcon size={13} className={`text-warning shrink-0${dim}`} />;
        case "unique":
        case "fk":
          return <KeyIcon size={13} className={`text-text-secondary shrink-0${dim}`} />;
        case "index":
          return <IndexIcon size={13} className={`text-accent shrink-0${dim}`} />;
        case "trigger":
          return <TriggerIcon size={13} className={`${ROUTINE_COLOR} shrink-0${dim}`} />;
        default:
          return <ConstraintIcon size={13} className={`text-success shrink-0${dim}`} />;
      }
    }
    default:
      return null;
  }
}

/** Nazwa + wyszarzony dopisek (`meta.detail`: typ kolumny, kolumny indeksu, zdarzenia triggera). */
function NodeLabel({ node, query }: { node: DbTreeNode; query: string }) {
  const name = searchableName(node);
  const rest = node.name.slice(name.length);
  const detail = node.meta?.detail;
  const disabled = node.meta?.child?.disabled;
  return (
    <span className="truncate" title={detail ? `${name} (${detail})` : undefined}>
      <span className={disabled ? "text-text-muted line-through" : ""}>
        <Highlight text={name} query={node.type === "category" ? "" : query} />
      </span>
      {rest}
      {detail && <span className="text-text-muted"> ({detail})</span>}
      {disabled && <span className="text-text-muted"> disabled</span>}
    </span>
  );
}

function Highlight({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>;
  const idx = text.toLowerCase().indexOf(query);
  if (idx < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="bg-warning/30 text-inherit rounded-sm">{text.slice(idx, idx + query.length)}</mark>
      {text.slice(idx + query.length)}
    </>
  );
}

/** Wezly bez dzieci (klik nie rozwija). */
function isLeafNode(node: DbTreeNode): boolean {
  return node.type === "column" || node.type === "routine" || node.type === "child" || node.type === "principal";
}

/** Nazwa bez dopiskow: "fn -> type" → "fn" (kolumny i obiekty tabeli maja dopisek w `meta.detail`). */
function searchableName(node: DbTreeNode): string {
  if (node.type === "routine") {
    const idx = node.name.indexOf(" -> ");
    if (idx > 0) return node.name.slice(0, idx);
  }
  return node.name;
}

/**
 * Zostawia wezly pasujace do frazy i ich przodkow. Przodkowie trafien sa wymuszenie
 * rozwinieci (`forceOpen`). Pasujacy wezel bez pasujacych potomkow zachowuje pelne
 * dzieci (rozwiniecie tabeli pokaze wszystkie kolumny), ale nie jest rozwijany.
 */
function filterTree(
  nodes: DbTreeNode[],
  query: string
): { nodes: DbTreeNode[]; forceOpen: Set<string> | null } {
  if (!query) return { nodes, forceOpen: null };
  const forceOpen = new Set<string>();
  const walk = (list: DbTreeNode[]): DbTreeNode[] => {
    const out: DbTreeNode[] = [];
    for (const n of list) {
      const kids = n.children?.length ? walk(n.children) : [];
      if (kids.length > 0) {
        forceOpen.add(n.id);
        out.push({ ...n, children: kids });
      } else if (
        n.type !== "category" &&
        ((n.type !== "column" && n.type !== "child") || query.length >= COLUMN_MATCH_MIN_LEN) &&
        searchableName(n).toLowerCase().includes(query)
      ) {
        out.push(n);
      }
    }
    return out;
  };
  return { nodes: walk(nodes), forceOpen };
}

interface TreeRowProps {
  node: DbTreeNode;
  depth: number;
  isOpen: boolean;
  isLoading: boolean;
  /** Trwa "Script as" dla tego wezla. */
  isScripting: boolean;
  isSelected: boolean;
  isDropTarget: boolean;
  query: string;
  /** Edycja nazwy w wierszu (F2); "busy" = zmiana trwa na serwerze. */
  rename?: "edit" | "busy";
  /** Tekst wpisany przed odmontowaniem wiersza (przewiniecie). */
  renameDraft: string | null;
  onRenameSubmit: (node: DbTreeNode, value: string | null) => void;
  onRenameDraft: (value: string) => void;
  onClick: (node: DbTreeNode, isOpen: boolean) => void;
  onDoubleClick: (node: DbTreeNode) => void;
  onContextMenu: (node: DbTreeNode | null, e: React.MouseEvent) => void;
  onMouseDown: (e: React.MouseEvent, node: DbTreeNode) => void;
}

const TreeRow = memo(function TreeRow({
  node,
  depth,
  isOpen,
  isLoading,
  isScripting,
  isSelected,
  isDropTarget,
  query,
  rename,
  renameDraft,
  onRenameSubmit,
  onRenameDraft,
  onClick,
  onDoubleClick,
  onContextMenu,
  onMouseDown,
}: TreeRowProps) {
  const isLeaf = isLeafNode(node);
  const isCategory = node.type === "category";
  const isDisconnectedServer = node.type === "server" && !node.meta?.isConnected;

  return (
    <div
      className={`flex items-center gap-1.5 h-[26px] pr-2 ${isScripting ? "cursor-progress" : "cursor-pointer"} text-[12.5px] select-none rounded-md
        ${isDisconnectedServer ? "text-text-muted" : "text-text-primary"}
        ${isSelected ? "bg-accent/20" : "hover:bg-text-primary/5"}
        ${isDropTarget ? "bg-accent/20 outline outline-1 outline-accent" : ""}`}
      style={{ paddingLeft: `${depth * 16 + 4}px` }}
      data-node-id={node.id}
      data-ws-id={node.meta?.workspaceId}
      data-node-type={node.type}
      onClick={() => onClick(node, isOpen)}
      onDoubleClick={() => onDoubleClick(node)}
      onContextMenu={(e) => onContextMenu(node, e)}
      onMouseDown={(e) => onMouseDown(e, node)}
    >
      {isLoading || isScripting || rename === "busy" ? (
        <span className="w-3.5 h-3.5 flex items-center justify-center shrink-0">
          <span className="w-2.5 h-2.5 border-[1.5px] border-accent border-t-transparent rounded-full animate-spin" />
        </span>
      ) : isLeaf ? (
        <span className="w-3.5 shrink-0" />
      ) : (
        <ChevronRightIcon
          size={14}
          className={`shrink-0 text-text-muted transition-transform duration-100 ${isOpen ? "rotate-90" : ""}`}
        />
      )}
      <NodeIcon node={node} />
      {rename ? (
        <RenameInput
          initial={renameDraft ?? (node.type === "database" ? (node.meta?.database ?? node.name) : node.name)}
          busy={rename === "busy"}
          // Zmiana na serwerze tylko po Enter - przypadkowe klikniecie obok nie robi ALTER DATABASE
          commitOnBlur={node.type !== "database"}
          onSubmit={(value) => onRenameSubmit(node, value)}
          onDraft={onRenameDraft}
        />
      ) : (
        <NodeLabel node={node} query={query} />
      )}
      {node.type === "server" && connectionColorHex(node.meta?.color) && (
        <span
          className="w-2 h-2 rounded-full shrink-0"
          style={{ backgroundColor: connectionColorHex(node.meta?.color), opacity: node.meta?.isConnected ? 1 : 0.5 }}
        />
      )}
      {isScripting && (
        <span className="ml-auto pl-2 shrink-0 text-[11px] text-accent animate-pulse">Scripting…</span>
      )}
      {((isCategory && !node.meta?.hideCount) || node.type === "security") && node.children && node.children.length > 0 && (
        <span className="ml-auto pl-2 text-[11px] text-text-muted">{node.children.length}</span>
      )}
    </div>
  );
});

interface RenameState {
  id: string;
  /** Wezel z chwili rozpoczecia — do zapisu folderu, gdy edycje przerwie F2 na innym wierszu. */
  node: DbTreeNode;
  busy: boolean;
}

const stopEvent = (e: React.SyntheticEvent) => e.stopPropagation();

/** Pole nazwy w wierszu: Enter = zatwierdz, Escape = anuluj, blur = zatwierdz albo anuluj
 *  (`commitOnBlur`). Zdarzenia nie ida do wiersza ani drzewa (klik, DnD, Delete = DROP DATABASE). */
function RenameInput({
  initial,
  busy,
  commitOnBlur,
  onSubmit,
  onDraft,
}: {
  initial: string;
  busy: boolean;
  commitOnBlur: boolean;
  onSubmit: (value: string | null) => void;
  onDraft: (value: string) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.select();
  }, []);
  // Po bledzie (koniec busy) albo zamknieciu ask() fokus wraca do pola
  useEffect(() => {
    if (!busy) ref.current?.focus();
  }, [busy]);
  return (
    <input
      ref={ref}
      defaultValue={initial}
      readOnly={busy}
      spellCheck={false}
      className="flex-1 min-w-0 h-[20px] px-1 -ml-1 rounded-sm bg-bg-app border border-accent outline-none text-[12.5px] text-text-primary read-only:opacity-60"
      onChange={(e) => onDraft(e.currentTarget.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (busy) return;
        if (e.key === "Enter") {
          e.preventDefault();
          onSubmit(e.currentTarget.value);
        } else if (e.key === "Escape") {
          e.preventDefault();
          onSubmit(null);
        }
      }}
      onBlur={(e) => onSubmit(commitOnBlur ? e.currentTarget.value : null)}
      onMouseDown={stopEvent}
      onClick={stopEvent}
      onDoubleClick={stopEvent}
      onContextMenu={stopEvent}
    />
  );
}

/** Dodaje id wezla `id` (wsrod `roots`) i wszystkich jego zaladowanych potomkow; samo `id` zawsze. */
function collectSubtreeIds(roots: DbTreeNode[] | undefined, id: string, out: Set<string>) {
  out.add(id);
  collectAllIds(roots?.find((n) => n.id === id)?.children, out);
}

/** Id wszystkich zaladowanych wezlow `nodes` i ich potomkow. */
function collectAllIds(nodes: DbTreeNode[] | undefined, out: Set<string>) {
  for (const n of nodes ?? []) {
    out.add(n.id);
    collectAllIds(n.children, out);
  }
}

function toggleInSet(id: string) {
  return (prev: Set<string>): Set<string> => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  };
}

function updateNodeChildren(
  nodes: DbTreeNode[],
  id: string,
  children: DbTreeNode[]
): DbTreeNode[] {
  // Kopiujemy tylko sciezke do zmienionego wezla — reszta zachowuje tozsamosc,
  // dzieki czemu memo TreeRow nie przerysowuje calego poddrzewa po kazdym ladowaniu.
  let changed = false;
  const out = nodes.map((node) => {
    if (node.id === id) {
      changed = true;
      return { ...node, children };
    }
    if (node.children) {
      const next = updateNodeChildren(node.children, id, children);
      if (next !== node.children) {
        changed = true;
        return { ...node, children: next };
      }
    }
    return node;
  });
  return changed ? out : nodes;
}
