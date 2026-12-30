// Menu PPM drzewa: pozycje wg rodzaju wezla.

import type { DbTreeNode, TableChild } from "../../../types/database";
import { canBackupDatabase, canRenameDatabase } from "../../../utils/engineCapabilities";

export interface ContextMenuState {
  x: number;
  y: number;
  node: DbTreeNode | null;
}

export interface MenuItem {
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

/** Pozycje menu PPM dla wezla (null = puste miejsce drzewa). `securityMenu` — wezly Security. */
export function contextMenuItems(
  node: DbTreeNode | null,
  securityMenu: (node: DbTreeNode) => MenuItem[] | null | undefined
): MenuItem[] {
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

  return items;
}
