/**
 * Okno "Back up database" (pg_dump): wybor binarki, nazwa pliku, zapamietane ustawienia.
 * Sciezki sa LOKALNE (pg_dump dziala na tym komputerze).
 */
import type { PgDumpFormat, PgDumpOptions, PgDumpTool } from "../types/database";

export const FORMAT_EXT: Record<PgDumpFormat, string> = { custom: "dump", plain: "sql", tar: "tar" };

export const DEFAULT_OPTIONS: PgDumpOptions = {
  format: "custom",
  content: "all",
  no_owner: false,
  no_privileges: false,
  clean: false,
  create: false,
};

/** server_version_num → wersja glowna w tej samej skali (160002 → 160000, 90624 → 90600). */
export function serverMajorNum(versionNum: number): number {
  return versionNum >= 100_000 ? Math.floor(versionNum / 10_000) * 10_000 : Math.floor(versionNum / 100) * 100;
}

/** 160000 → "16", 90600 → "9.6". */
export function majorLabel(majorNum: number): string {
  return majorNum >= 100_000
    ? String(Math.floor(majorNum / 10_000))
    : `${Math.floor(majorNum / 10_000)}.${Math.floor(majorNum / 100) % 100}`;
}

/** pg_dump musi byc co najmniej w wersji glownej serwera. */
export function isCompatible(tool: PgDumpTool, serverVersionNum: number): boolean {
  return tool.major_num >= serverMajorNum(serverVersionNum);
}

/**
 * Domyslna binarka: zapamietana, jesli nadal jest i pasuje do serwera; inaczej najnowsza
 * (nowszy pg_dump zrzuci starszy serwer). `tools` od najnowszej.
 */
export function pickTool(tools: PgDumpTool[], serverVersionNum: number, preferredPath?: string): PgDumpTool | null {
  const preferred = preferredPath ? tools.find((t) => t.path === preferredPath) : undefined;
  if (preferred && isCompatible(preferred, serverVersionNum)) return preferred;
  return tools[0] ?? null;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** `sales_20261222_143005.dump` — znaki niedozwolone w nazwach plikow (Windows) → `_`. */
export function backupFileName(database: string, format: PgDumpFormat, now: Date): string {
  // eslint-disable-next-line no-control-regex
  const safe = database.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").replace(/[. ]+$/, "") || "database";
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${safe}_${stamp}.${FORMAT_EXT[format]}`;
}

/** Zmiana formatu po wybraniu pliku: znane rozszerzenie zamieniane, inne zostaja. */
export function withFormatExtension(path: string, format: PgDumpFormat): string {
  const m = /\.(dump|backup|sql|tar)$/i.exec(path);
  return m ? path.slice(0, m.index) + "." + FORMAT_EXT[format] : path;
}

/** Katalog lokalnej sciezki (`/` albo `\`). */
export function localDir(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i > 0 ? path.slice(0, i) : i === 0 ? path.slice(0, 1) : "";
}

const KEY = "sukul-pg-dump";

interface BackupPrefs {
  /** Ostatnio uzyta binarka pg_dump. */
  toolPath?: string;
  /** Binarki wskazane recznie (Browse…) — wykrywanie ich nie znajdzie. */
  customTools?: string[];
  options?: PgDumpOptions;
  /** Ostatni katalog zapisu per polaczenie (workspaceId). */
  dirs?: Record<string, string>;
}

export function loadBackupPrefs(): BackupPrefs {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return v && typeof v === "object" ? (v as BackupPrefs) : {};
  } catch {
    return {};
  }
}

export function saveBackupPrefs(update: Partial<BackupPrefs>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...loadBackupPrefs(), ...update }));
  } catch {
    // pelny localStorage - ustawienia nie sa krytyczne
  }
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${Math.max(s, 0)}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
