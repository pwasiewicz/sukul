/** Ostatnio uzyte pliki .bak per polaczenie (workspaceId) — localStorage. */

const KEY = "sukul-restore-recent";
const MAX_FILES = 10;

type Store = Record<string, string[]>;

function read(): Store {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? (parsed as Store) : {};
  } catch {
    return {};
  }
}

export function getRecentBackupFiles(workspaceId: string): string[] {
  const list = read()[workspaceId];
  return Array.isArray(list) ? list.filter((s) => typeof s === "string") : [];
}

export function pushRecentBackupFile(workspaceId: string, path: string): void {
  const store = read();
  const list = (store[workspaceId] ?? []).filter((p) => p !== path);
  store[workspaceId] = [path, ...list].slice(0, MAX_FILES);
  try {
    localStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    // pelny localStorage - historia nie jest krytyczna
  }
}
