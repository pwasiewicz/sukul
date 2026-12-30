import { useCallback, useEffect, useRef, useState } from "react";
import {
  getDatabases,
  getRoutines,
  getSchemas,
  getTableDetails,
  getTables,
  securityList,
} from "../../../api/tauri";
import { tableChildren } from "./tableNodes";
import { collectAllIds, collectSubtreeIds, updateNodeChildren } from "./treeNodes";
import { principalNodes, securityCategory } from "../useSecurityTree";
import { useTauriCommand } from "../../../hooks/useTauriCommand";
import type { DatabaseEngine, DbTreeNode, WorkspaceItem } from "../../../types/database";
import { formatError, normalizeError } from "../../../utils/errors";
import { databaseSecurity, SERVER_SECURITY } from "../../../utils/principal";
import { findWorkspaceItem } from "../../../utils/workspace";

interface UseTreeLoaderOptions {
  workspaceItems: WorkspaceItem[];
  activeConnections: Map<string, string>;
  lastConnectedId: string | null;
  onLastConnectedHandled: () => void;
  /** Toast nie czesciej niz co 2 s dla tego samego klucza */
  showThrottledError: (key: string, message: string) => void;
}

/** Zaladowane (leniwie) wezly baz per polaczenie, ich rozwiniecie i przeladowanie. */
export function useTreeLoader({
  workspaceItems,
  activeConnections,
  lastConnectedId,
  onLastConnectedHandled,
  showThrottledError,
}: UseTreeLoaderOptions) {
  const { runSilent } = useTauriCommand();
  const [dbChildren, setDbChildren] = useState<Map<string, DbTreeNode[]>>(new Map());
  const dbChildrenRef = useRef(dbChildren);
  dbChildrenRef.current = dbChildren;
  const [loadingNodes, setLoadingNodes] = useState<Set<string>>(new Set());
  /** Zaladowane foldery Security (takze puste) - do przeladowania po zmianie kont */
  const loadedSecurityRef = useRef<Set<string>>(new Set());
  // Stan rozwiniecia wezlow DB (folderow — w workspace). Poza wierszami, zeby przetrwal
  // odmontowanie (filtr, wirtualizacja).
  const [openNodes, setOpenNodes] = useState<Set<string>>(new Set());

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
        showThrottledError("load-children", `Failed to load tree children: ${formatError(err)}`);
      } finally {
        setLoadingNodes((prev) => {
          const next = new Set(prev);
          next.delete(node.id);
          return next;
        });
      }
    },
    [showThrottledError, runSilent]
  );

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

  // Auto-load databases when a new connection is established
  // Triggered by App.tsx setting lastConnectedId after successful connect
  useEffect(() => {
    if (!lastConnectedId) return;
    const runtimeId = activeConnections.get(lastConnectedId);
    if (!runtimeId) return;

    onLastConnectedHandled();

    // Find the engine from workspace
    const item = findWorkspaceItem(workspaceItems, lastConnectedId);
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

  return { dbChildren, dbChildrenRef, loadingNodes, loadedSecurityRef, openNodes, setOpenNodes, loadChildren, reloadServerAfterDatabaseChange };
}
