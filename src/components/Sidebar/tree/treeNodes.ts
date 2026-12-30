// Operacje na wezlach drzewa bez Reacta: budowa, filtr, wyszukiwanie, podmiana dzieci.

import type { DbTreeNode, WorkspaceItem } from "../../../types/database";

/** Kolumny i obiekty tabel dopasowujemy od 2 znakow — 1 znak rozwinalby prawie kazda tabele. */
const COLUMN_MATCH_MIN_LEN = 2;

export interface FlatRow {
  node: DbTreeNode;
  depth: number;
  isOpen: boolean;
}

/** Wezly bez dzieci (klik nie rozwija). */
export function isLeafNode(node: DbTreeNode): boolean {
  return node.type === "column" || node.type === "routine" || node.type === "child" || node.type === "principal";
}

/** Nazwa bez dopiskow: "fn -> type" → "fn" (kolumny i obiekty tabeli maja dopisek w `meta.detail`). */
export function searchableName(node: DbTreeNode): string {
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
export function filterTree(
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

/** Dodaje id wezla `id` (wsrod `roots`) i wszystkich jego zaladowanych potomkow; samo `id` zawsze. */
export function collectSubtreeIds(roots: DbTreeNode[] | undefined, id: string, out: Set<string>) {
  out.add(id);
  collectAllIds(roots?.find((n) => n.id === id)?.children, out);
}

/** Id wszystkich zaladowanych wezlow `nodes` i ich potomkow. */
export function collectAllIds(nodes: DbTreeNode[] | undefined, out: Set<string>) {
  for (const n of nodes ?? []) {
    out.add(n.id);
    collectAllIds(n.children, out);
  }
}

export function toggleInSet(id: string) {
  return (prev: Set<string>): Set<string> => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  };
}

export function updateNodeChildren(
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

/** Drzewo workspace (foldery, serwery) z zaladowanymi danymi baz polaczonych serwerow. */
export function buildTree(
  items: WorkspaceItem[],
  activeConnections: Map<string, string>,
  dbChildren: Map<string, DbTreeNode[]>
): DbTreeNode[] {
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
  return buildNodes(items);
}
