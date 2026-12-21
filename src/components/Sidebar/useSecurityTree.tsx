import { lazy, Suspense, useCallback, useState, type ReactNode, type RefObject } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import type { DbTreeNode, PrincipalItem, PrincipalRef, SecurityFolder, Workspace } from "../../types/database";
import { securityDrop, securityScriptObject } from "../../api/tauri";
import type { useTauriCommand } from "../../hooks/useTauriCommand";
import type { useToast } from "../ToastHost";
import { findWorkspaceItem } from "../../utils/workspace";
import { DROP_NOTES, NEW_PRINCIPAL_LABEL, principalLabel } from "../../utils/principal";

// Okno wlasciwosci konta/roli
const SecurityDialog = lazy(() => import("./SecurityDialog").then((m) => ({ default: m.SecurityDialog })));

type NodeMeta = NonNullable<DbTreeNode["meta"]>;

interface MenuItem {
  label: string;
  action: string;
  separator?: boolean;
  children?: MenuItem[];
}

interface SecurityTarget {
  connectionId: string;
  workspaceId: string;
  serverLabel: string;
  target: PrincipalRef;
  /** Folder do przeladowania po zapisie */
  folderNode: DbTreeNode;
}

/** Kategoria "Security" z folderami (te laduja wpisy leniwie). */
export function securityCategory(idPrefix: string, folders: [SecurityFolder, string][], meta: NodeMeta): DbTreeNode {
  return {
    id: `sec-${idPrefix}`,
    name: "Security",
    type: "category",
    meta: { ...meta, hideCount: true },
    children: folders.map(([folder, label]) => ({
      id: `secf-${idPrefix}-${folder.kind}`,
      name: label,
      type: "security" as const,
      children: [],
      meta: { ...meta, security: folder },
    })),
  };
}

/** Wpisy folderu Security jako wezly drzewa. */
export function principalNodes(folderNode: DbTreeNode, items: PrincipalItem[]): DbTreeNode[] {
  const meta = folderNode.meta!;
  const folder = meta.security!;
  return items.map((p) => ({
    id: `${folderNode.id}/${p.name}@${p.host ?? ""}`,
    name: principalLabel(p.name, p.host, folder.kind),
    type: "principal" as const,
    meta: {
      connectionId: meta.connectionId,
      workspaceId: meta.workspaceId,
      engine: meta.engine,
      database: meta.database,
      security: folder,
      principal: p,
      parentId: folderNode.id,
      detail: p.detail ?? undefined,
    },
  }));
}

/** Wskazanie konta/roli z wezla (folder = nowy obiekt). */
function principalRef(node: DbTreeNode): PrincipalRef | null {
  const folder = node.meta?.security;
  if (!folder) return null;
  const p = node.type === "principal" ? node.meta?.principal : undefined;
  return { folder, name: p?.name ?? null, host: p?.host ?? null };
}

/** Folder Security wpisu (do przeladowania). */
function folderOf(node: DbTreeNode): DbTreeNode {
  if (node.type === "security") return node;
  const m = node.meta!;
  return {
    id: m.parentId!,
    name: "",
    type: "security",
    children: [],
    meta: {
      connectionId: m.connectionId,
      workspaceId: m.workspaceId,
      engine: m.engine,
      database: m.database,
      security: m.security,
    },
  };
}

interface UseSecurityTreeOptions {
  workspace: Workspace;
  dbChildrenRef: RefObject<Map<string, DbTreeNode[]>>;
  /** Id folderow Security juz zaladowanych (takze pustych) - przeladowanie po zmianie */
  loadedFolders: RefObject<Set<string>>;
  loadChildren: (node: DbTreeNode) => Promise<void>;
  run: ReturnType<typeof useTauriCommand>["run"];
  showToast: ReturnType<typeof useToast>["showToast"];
  onOpenScript: (sql: string, workspaceId: string, database?: string) => void;
  isProductionConnection: (workspaceId: string | undefined) => boolean;
  /** Spinner "Scripting…" na wierszu; false = juz trwa */
  beginScripting: (nodeId: string) => boolean;
  endScripting: (nodeId: string) => void;
}

/** Folder Security w drzewie: okno wlasciwosci, DROP, Script as, menu kontekstowe. */
export function useSecurityTree({
  workspace,
  dbChildrenRef,
  loadedFolders,
  loadChildren,
  run,
  showToast,
  onOpenScript,
  isProductionConnection,
  beginScripting,
  endScripting,
}: UseSecurityTreeOptions) {
  const [securityTarget, setSecurityTarget] = useState<SecurityTarget | null>(null);

  /**
   * Po zmianie kont: folder i pozostale zaladowane foldery Security serwera - takze puste
   * (mapowanie loginu tworzy/usuwa uzytkownikow baz, nowa rola pojawia sie w innych listach).
   */
  const reloadSecurity = useCallback(
    (folderNode: DbTreeNode) => {
      const wsId = folderNode.meta?.workspaceId;
      if (!wsId) return;
      const loaded: DbTreeNode[] = [];
      const walk = (list: DbTreeNode[]) => {
        for (const n of list) {
          if (n.type === "security") {
            if (n.id !== folderNode.id && loadedFolders.current.has(n.id)) loaded.push(n);
          } else if (n.children) {
            walk(n.children);
          }
        }
      };
      walk(dbChildrenRef.current.get(wsId) ?? []);
      loadChildren(folderNode);
      for (const n of loaded) loadChildren(n);
    },
    [dbChildrenRef, loadedFolders, loadChildren]
  );

  /** Okno wlasciwosci konta/roli; na folderze Security — nowy obiekt. */
  const openSecurity = useCallback(
    (node: DbTreeNode) => {
      const meta = node.meta;
      const target = principalRef(node);
      if (!target || !meta?.connectionId || !meta.workspaceId) return;
      const item = findWorkspaceItem(workspace.items, meta.workspaceId);
      setSecurityTarget({
        connectionId: meta.connectionId,
        workspaceId: meta.workspaceId,
        serverLabel: item?.kind === "Connection" ? item.config.display_name : "",
        target,
        folderNode: folderOf(node),
      });
    },
    [workspace.items]
  );

  const dropPrincipal = useCallback(
    async (node: DbTreeNode) => {
      const meta = node.meta;
      const target = principalRef(node);
      if (!target?.name || !meta?.connectionId || !meta.workspaceId) return;
      const production = isProductionConnection(meta.workspaceId) ? "PRODUCTION connection.\n\n" : "";
      const note = DROP_NOTES[target.folder.kind];
      const confirmed = await ask(`${production}Drop "${node.name}"?${note ? `\n\n${note}` : ""}`, {
        title: "Drop",
        kind: "warning",
      });
      if (!confirmed) return;
      try {
        await run("securityDrop", () => securityDrop(meta.connectionId!, target));
        showToast(`"${node.name}" dropped`, "success", 3000);
        reloadSecurity(folderOf(node));
      } catch {
        // toast z useTauriCommand
      }
    },
    [isProductionConnection, run, showToast, reloadSecurity]
  );

  /** Script as CREATE (aktualny stan z serwera) / DROP konta albo roli. */
  const scriptPrincipal = useCallback(
    async (node: DbTreeNode, action: "create" | "drop") => {
      const meta = node.meta;
      const target = principalRef(node);
      if (!target || !meta?.connectionId || !meta.workspaceId) return;
      if (!beginScripting(node.id)) return;
      try {
        const sql = await run("securityScriptObject", () => securityScriptObject(meta.connectionId!, target, action));
        onOpenScript(sql, meta.workspaceId, meta.database);
      } catch {
        // toast z useTauriCommand
      } finally {
        endScripting(node.id);
      }
    },
    [run, onOpenScript, beginScripting, endScripting]
  );

  /** Pozycje menu kontekstowego wezla Security; null = wezel nie z Security. */
  const securityMenu = useCallback((node: DbTreeNode): MenuItem[] | null => {
    if (node.type === "security" && node.meta?.security) {
      return [
        { label: NEW_PRINCIPAL_LABEL[node.meta.security.kind], action: "sec-open" },
        { label: "Refresh", action: "refresh", separator: true },
      ];
    }
    if (node.type !== "principal") return null;
    const builtin = !!node.meta?.principal?.builtin;
    const items: MenuItem[] = [
      { label: "Properties...", action: "sec-open" },
      {
        label: "Script as",
        action: "secscript-menu",
        children: builtin
          ? [{ label: "CREATE", action: "secscript:create" }]
          : [
              { label: "CREATE", action: "secscript:create" },
              { label: "DROP", action: "secscript:drop" },
            ],
      },
      { label: "Copy name", action: "copy-name", separator: true },
    ];
    if (!builtin) items.push({ label: "Drop...", action: "sec-drop", separator: true });
    return items;
  }, []);

  /** Akcja menu Security; false = nie nasza. */
  const handleSecurityAction = useCallback(
    (action: string, node: DbTreeNode | null | undefined): boolean => {
      if (action === "sec-open") {
        if (node) openSecurity(node);
      } else if (action === "sec-drop") {
        if (node) dropPrincipal(node);
      } else if (action.startsWith("secscript:")) {
        if (node) scriptPrincipal(node, action.slice("secscript:".length) as "create" | "drop");
      } else {
        return false;
      }
      return true;
    },
    [openSecurity, dropPrincipal, scriptPrincipal]
  );

  const closeSecurityDialog = useCallback(() => setSecurityTarget(null), []);

  const handleSecuritySaved = useCallback(() => {
    if (!securityTarget) return;
    reloadSecurity(securityTarget.folderNode);
    showToast("Changes applied", "success", 2500);
    setSecurityTarget(null);
  }, [securityTarget, reloadSecurity, showToast]);

  const openSecurityScript = useCallback(
    (sql: string) => {
      if (!securityTarget) return;
      onOpenScript(sql, securityTarget.workspaceId, securityTarget.folderNode.meta?.database);
      setSecurityTarget(null);
    },
    [securityTarget, onOpenScript]
  );

  const securityDialog: ReactNode = securityTarget && (
    <Suspense fallback={null}>
      <SecurityDialog
        connectionId={securityTarget.connectionId}
        serverLabel={securityTarget.serverLabel}
        target={securityTarget.target}
        isProduction={isProductionConnection(securityTarget.workspaceId)}
        onSaved={handleSecuritySaved}
        onOpenScript={openSecurityScript}
        onClose={closeSecurityDialog}
      />
    </Suspense>
  );

  return { openSecurity, securityMenu, handleSecurityAction, securityDialog };
}
