import type { Workspace, WorkspaceItem, WorkspaceFolder, SavedConnectionConfig } from "../types/database";

export function removeItem(
  items: WorkspaceItem[],
  id: string
): [WorkspaceItem[], WorkspaceItem | null] {
  for (let i = 0; i < items.length; i++) {
    if (items[i].id === id) {
      const removed = items[i];
      return [[...items.slice(0, i), ...items.slice(i + 1)], removed];
    }
    const item = items[i];
    if (item.kind === "Folder") {
      const [updatedChildren, removed] = removeItem(item.children, id);
      if (removed) {
        const updated = [...items];
        updated[i] = { ...item, children: updatedChildren };
        return [updated, removed];
      }
    }
  }
  return [items, null];
}

export function insertItem(
  items: WorkspaceItem[],
  item: WorkspaceItem,
  targetFolderId: string | null
): WorkspaceItem[] {
  if (targetFolderId === null) {
    return [...items, item];
  }
  return items.map((existing) => {
    if (existing.id === targetFolderId && existing.kind === "Folder") {
      return { ...existing, children: [...existing.children, item] };
    }
    if (existing.kind === "Folder") {
      return {
        ...existing,
        children: insertItem(existing.children, item, targetFolderId),
      };
    }
    return existing;
  });
}

export function moveItem(
  workspace: Workspace,
  itemId: string,
  targetFolderId: string | null
): Workspace {
  const [withoutItem, removed] = removeItem(workspace.items, itemId);
  if (!removed) return workspace;
  const newItems = insertItem(withoutItem, removed, targetFolderId);
  return { ...workspace, items: newItems };
}

export function addFolder(
  workspace: Workspace,
  id: string,
  name: string,
  parentFolderId: string | null
): Workspace {
  const folder: WorkspaceFolder = {
    kind: "Folder",
    id,
    name,
    children: [],
    expanded: true,
  };
  return {
    ...workspace,
    items: insertItem(workspace.items, folder, parentFolderId),
  };
}

export function renameFolder(
  workspace: Workspace,
  folderId: string,
  newName: string
): Workspace {
  function walk(items: WorkspaceItem[]): WorkspaceItem[] {
    return items.map((item) => {
      if (item.id === folderId && item.kind === "Folder") {
        return { ...item, name: newName };
      }
      if (item.kind === "Folder") {
        return { ...item, children: walk(item.children) };
      }
      return item;
    });
  }
  return { ...workspace, items: walk(workspace.items) };
}

export function updateConnectionConfig(
  workspace: Workspace,
  connectionId: string,
  config: SavedConnectionConfig
): Workspace {
  function walk(items: WorkspaceItem[]): WorkspaceItem[] {
    return items.map((item) => {
      if (item.kind === "Connection" && item.id === connectionId) {
        return { ...item, config };
      }
      if (item.kind === "Folder") {
        return { ...item, children: walk(item.children) };
      }
      return item;
    });
  }
  return { ...workspace, items: walk(workspace.items) };
}

export function deleteItem(workspace: Workspace, id: string): Workspace {
  const [items] = removeItem(workspace.items, id);
  return { ...workspace, items };
}

export function toggleFolderExpanded(
  workspace: Workspace,
  folderId: string
): Workspace {
  function walk(items: WorkspaceItem[]): WorkspaceItem[] {
    return items.map((item) => {
      if (item.id === folderId && item.kind === "Folder") {
        return { ...item, expanded: !item.expanded };
      }
      if (item.kind === "Folder") {
        return { ...item, children: walk(item.children) };
      }
      return item;
    });
  }
  return { ...workspace, items: walk(workspace.items) };
}

export function isDescendantOf(
  items: WorkspaceItem[],
  parentId: string,
  childId: string
): boolean {
  function findAndCheck(items: WorkspaceItem[], insideParent: boolean): boolean {
    for (const item of items) {
      if (item.id === childId && insideParent) return true;
      if (item.kind === "Folder") {
        const nowInside = insideParent || item.id === parentId;
        if (findAndCheck(item.children, nowInside)) return true;
      }
    }
    return false;
  }
  return findAndCheck(items, false);
}

export function findContainingFolderId(
  items: WorkspaceItem[],
  itemId: string
): string | null {
  for (const item of items) {
    if (item.id === itemId) return null; // at root level
    if (item.kind === "Folder") {
      for (const child of item.children) {
        if (child.id === itemId) return item.id;
      }
      const deeper = findContainingFolderId(item.children, itemId);
      if (deeper !== null) return deeper;
    }
  }
  return null; // not found
}

export function findActiveFolder(
  items: WorkspaceItem[],
  selectedId: string | null
): string | null {
  if (!selectedId) return null;

  // If selectedId is a folder, use it directly
  function findItem(items: WorkspaceItem[]): WorkspaceItem | null {
    for (const item of items) {
      if (item.id === selectedId) return item;
      if (item.kind === "Folder") {
        const found = findItem(item.children);
        if (found) return found;
      }
    }
    return null;
  }

  const selected = findItem(items);
  if (!selected) return null;
  if (selected.kind === "Folder") return selected.id;

  // It's a connection - find its parent folder
  return findContainingFolderId(items, selectedId) ?? null;
}

/** Czy zmiana konfiguracji wymaga nowego polaczenia (sesje kart i ich transakcje przepadaja).
 *  Sama nazwa/kolor — nie. */
export function connectionSessionChanged(prev: SavedConnectionConfig | null, next: SavedConnectionConfig): boolean {
  return (
    !prev ||
    prev.engine !== next.engine ||
    prev.connection_string !== next.connection_string ||
    JSON.stringify(prev.ssh_tunnel ?? null) !== JSON.stringify(next.ssh_tunnel ?? null)
  );
}

export function collectConnectionIds(items: WorkspaceItem[]): string[] {
  const ids: string[] = [];
  for (const item of items) {
    if (item.kind === "Connection") {
      ids.push(item.id);
    } else {
      ids.push(...collectConnectionIds(item.children));
    }
  }
  return ids;
}

export function findWorkspaceItem(
  items: WorkspaceItem[],
  id: string
): WorkspaceItem | null {
  for (const item of items) {
    if (item.id === id) return item;
    if (item.kind === "Folder") {
      const found = findWorkspaceItem(item.children, id);
      if (found) return found;
    }
  }
  return null;
}
