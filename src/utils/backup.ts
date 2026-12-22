/**
 * Okno "Back up database" (pg_dump, mysqldump): opcje domyslne per silnik, nazwa pliku,
 * wybor narzedzia, zapamietane ustawienia. Sciezki sa LOKALNE (narzedzie dziala tutaj).
 */
import type { DumpOptions, DumpToolChoice, MysqlDumpOptions, PgDumpOptions } from "../types/database";

export type BackupEngine = DumpOptions["engine"];

export const PG_DEFAULTS: PgDumpOptions = {
  engine: "postgres",
  format: "custom",
  content: "all",
  no_owner: false,
  no_privileges: false,
  clean: false,
  create: false,
};

export const MYSQL_DEFAULTS: MysqlDumpOptions = {
  engine: "mysql",
  content: "all",
  routines: true,
  events: true,
  single_transaction: true,
  create_database: false,
};

const PG_EXT = { custom: "dump", plain: "sql", tar: "tar" } as const;

/** Rozszerzenie pliku dla opcji (PG wg formatu, MySQL zawsze .sql). */
export function extensionFor(options: DumpOptions): string {
  return options.engine === "postgres" ? PG_EXT[options.format] : "sql";
}

/** Filtr okna zapisu. */
export function fileFilter(options: DumpOptions): { name: string; extensions: string[] } {
  if (options.engine === "mysql") return { name: "SQL script", extensions: ["sql"] };
  const names = { custom: "Custom dump", plain: "SQL script", tar: "Tar archive" } as const;
  return { name: names[options.format], extensions: [PG_EXT[options.format]] };
}

/** Zapamietane opcje silnika nalozone na domyslne (nowe pola dostaja wartosc domyslna). */
export function optionsFor(engine: BackupEngine, saved?: Partial<DumpOptions>): DumpOptions {
  return engine === "postgres"
    ? { ...PG_DEFAULTS, ...(saved as Partial<PgDumpOptions>), engine: "postgres" }
    : { ...MYSQL_DEFAULTS, ...(saved as Partial<MysqlDumpOptions>), engine: "mysql" };
}

/**
 * Domyslne narzedzie: zapamietane, jesli nadal jest i nie jest niezgodne; inaczej pierwsze
 * bez zastrzezen, potem pierwsze uruchamialne. `tools` od najnowszego.
 */
export function pickTool(tools: DumpToolChoice[], preferredPath?: string): DumpToolChoice | null {
  const preferred = preferredPath ? tools.find((t) => t.path === preferredPath) : undefined;
  if (preferred && preferred.compat.level !== "incompatible") return preferred;
  return (
    tools.find((t) => t.compat.level === "ok") ?? tools.find((t) => t.compat.level !== "incompatible") ?? tools[0] ?? null
  );
}

/** Lista bez powtorzen sciezek, od najnowszego narzedzia. */
export function mergeTools(a: DumpToolChoice[], b: DumpToolChoice[]): DumpToolChoice[] {
  const seen = new Set<string>();
  return [...a, ...b]
    .filter((t) => (seen.has(t.path) ? false : (seen.add(t.path), true)))
    .sort((x, y) => y.version_num - x.version_num);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** `sales_20261222_143005.dump` — znaki niedozwolone w nazwach plikow (Windows) → `_`. */
export function backupFileName(database: string, ext: string, now: Date): string {
  // eslint-disable-next-line no-control-regex
  const safe = database.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").replace(/[. ]+$/, "") || "database";
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${safe}_${stamp}.${ext}`;
}

/** Zmiana formatu po wybraniu pliku: znane rozszerzenie zamieniane, inne zostaja. */
export function withExtension(path: string, ext: string): string {
  const m = /\.(dump|backup|sql|tar)$/i.exec(path);
  return m ? path.slice(0, m.index) + "." + ext : path;
}

/** Katalog lokalnej sciezki (`/` albo `\`). */
export function localDir(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i > 0 ? path.slice(0, i) : i === 0 ? path.slice(0, 1) : "";
}

const KEY = "sukul-backup";

interface EnginePrefs {
  /** Ostatnio uzyte narzedzie. */
  toolPath?: string;
  /** Narzedzia wskazane recznie (Browse…) — wykrywanie ich nie znajdzie. */
  customTools?: string[];
  options?: Partial<DumpOptions>;
}

interface BackupPrefs {
  engines?: Partial<Record<BackupEngine, EnginePrefs>>;
  /** Ostatni katalog zapisu per polaczenie (workspaceId). */
  dirs?: Record<string, string>;
}

function load(): BackupPrefs {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return v && typeof v === "object" ? (v as BackupPrefs) : {};
  } catch {
    return {};
  }
}

function store(p: BackupPrefs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    // pelny localStorage - ustawienia nie sa krytyczne
  }
}

export function enginePrefs(engine: BackupEngine): EnginePrefs {
  return load().engines?.[engine] ?? {};
}

export function saveEnginePrefs(engine: BackupEngine, update: Partial<EnginePrefs>): void {
  const p = load();
  store({ ...p, engines: { ...p.engines, [engine]: { ...p.engines?.[engine], ...update } } });
}

export function lastDir(workspaceId: string): string | undefined {
  return load().dirs?.[workspaceId];
}

export function saveLastDir(workspaceId: string, dir: string): void {
  const p = load();
  store({ ...p, dirs: { ...p.dirs, [workspaceId]: dir } });
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${Math.max(s, 0)}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
