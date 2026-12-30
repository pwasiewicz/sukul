// Wezly pod tabela/widokiem: kolumny, klucze, ograniczenia, indeksy, triggery.

import type { DbTreeNode, TableChild, TableDetails, TreeColumn } from "../../../types/database";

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
export function tableChildren(node: DbTreeNode, details: TableDetails): DbTreeNode[] {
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
