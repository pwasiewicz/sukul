import { useCallback, useRef, useState } from "react";
import {
  buildSelectQuery,
  type ChildScriptAction,
  getRoutineDefinition,
  type ScriptAction,
  scriptObject,
  scriptTableChild,
} from "../../../api/tauri";
import { useToast } from "../../ToastHost";
import { useTauriCommand } from "../../../hooks/useTauriCommand";
import type { DbTreeNode } from "../../../types/database";
import { formatError, normalizeError } from "../../../utils/errors";

interface UseTreeScriptsOptions {
  onTableSelect: (sql: string, workspaceId: string, database?: string) => void;
  onExecuteQuery: (sql: string, connectionId: string, database?: string) => void;
  onOpenScript: (sql: string, workspaceId: string, database?: string) => void;
  showThrottledError: (key: string, message: string) => void;
}

/** SQL z wezlow drzewa: SELECT z tabeli, Script as (ze stanem "Scripting…" na wierszu). */
export function useTreeScripts({ onTableSelect, onExecuteQuery, onOpenScript, showThrottledError }: UseTreeScriptsOptions) {
  const { showToast } = useToast();
  const { run, runSilent } = useTauriCommand();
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
        showThrottledError("build-query", `Failed to build query: ${formatError(err)}`);
      }
    },
    [onTableSelect, onExecuteQuery, showThrottledError, runSilent]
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

  /** Script as dla tabeli/widoku. */
  const openObjectScript = useCallback(
    async (node: DbTreeNode, action: ScriptAction) => {
      const meta = node.meta;
      if (!meta?.connectionId || !meta.workspaceId || !meta.database) return;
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
            action
          )
        );
        onOpenScript(sql, meta.workspaceId, meta.database);
      } catch {
        // toast z useTauriCommand
      } finally {
        endScripting(node.id);
      }
    },
    [onOpenScript, run, beginScripting, endScripting]
  );

  /** Definicja funkcji/procedury w edytorze. */
  const openRoutineDefinition = useCallback(
    async (node: DbTreeNode) => {
      if (!node.meta?.connectionId || !node.meta?.workspaceId || !node.meta?.schema || !node.meta?.database) return;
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
    },
    [onTableSelect, runSilent, showToast]
  );

  return { scriptingNodes, beginScripting, endScripting, selectFromTable, openChildScript, openObjectScript, openRoutineDefinition };
}
