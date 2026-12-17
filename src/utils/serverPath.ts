/**
 * Sciezki na hoscie SQL Servera (Windows `\` albo Linux `/`) — niezalezne od systemu,
 * na ktorym dziala aplikacja.
 */

export interface PathSegment {
  label: string;
  path: string;
}

const isSep = (c: string) => c === "\\" || c === "/";

/** Korzen sciezki: `C:\`, `\\serwer\udzial\`, `/` albo "" (sciezka wzgledna). */
function rootOf(path: string, sep: string): string {
  if (/^[a-zA-Z]:/.test(path)) return path.slice(0, 2).toUpperCase() + sep;
  if (path.startsWith("\\\\") || path.startsWith("//")) {
    const parts = path.slice(2).split(/[\\/]/).filter(Boolean);
    return `${sep}${sep}${parts.slice(0, 2).join(sep)}${sep}`;
  }
  if (isSep(path[0] ?? "")) return sep;
  return "";
}

/** Czesci sciezki za korzeniem. */
function partsOf(path: string, root: string): string[] {
  const rest = root.startsWith("\\\\") || root.startsWith("//")
    ? path.slice(2).split(/[\\/]/).filter(Boolean).slice(2)
    : path.slice(root ? (/^[a-zA-Z]:/.test(path) ? 2 : 1) : 0).split(/[\\/]/).filter(Boolean);
  return rest;
}

export function normalizePath(path: string, sep: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "";
  const root = rootOf(trimmed, sep);
  const parts = partsOf(trimmed, root);
  return root + parts.join(sep);
}

export function joinPath(dir: string, name: string, sep: string): string {
  if (!dir) return name;
  return isSep(dir[dir.length - 1]) ? dir + name : dir + sep + name;
}

/** Katalog nadrzedny; null dla korzenia. */
export function parentPath(path: string, sep: string): string | null {
  const root = rootOf(path, sep);
  const parts = partsOf(path, root);
  if (parts.length === 0) return null;
  return root + parts.slice(0, -1).join(sep);
}

/** Segmenty do paska sciezki (breadcrumb): korzen + kolejne katalogi. */
export function pathSegments(path: string, sep: string): PathSegment[] {
  const root = rootOf(path, sep);
  const parts = partsOf(path, root);
  const out: PathSegment[] = [];
  if (root) {
    const label = root === sep ? sep : root.replace(/[\\/]+$/, "").replace(/^[\\/]{2}/, "\\\\");
    out.push({ label, path: root });
  }
  let acc = root;
  for (const part of parts) {
    acc = acc && !isSep(acc[acc.length - 1]) ? acc + sep + part : acc + part;
    out.push({ label: part, path: acc });
  }
  return out;
}

/** Nazwa pliku z pelnej sciezki (dowolny separator — backup mogl powstac na innym systemie). */
export function baseName(path: string): string {
  const idx = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return idx >= 0 ? path.slice(idx + 1) : path;
}

export function dirName(path: string): string {
  const idx = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return idx > 0 ? path.slice(0, idx) : "";
}

export function extension(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx > 0 ? name.slice(idx).toLowerCase() : "";
}

export function samePath(a: string, b: string, sep: string): boolean {
  const na = normalizePath(a, sep);
  const nb = normalizePath(b, sep);
  return sep === "\\" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}
