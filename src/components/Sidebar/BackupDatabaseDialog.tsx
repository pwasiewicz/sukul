import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { downloadDir, homeDir, join } from "@tauri-apps/api/path";
import { open, save } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import type {
  PgDumpContent,
  PgDumpFormat,
  PgDumpInfo,
  PgDumpOptions,
  PgDumpProgressEvent,
  PgDumpResult,
  PgDumpTool,
} from "../../types/database";
import { cancelPgDump, pgDumpDatabase, pgDumpInfo, pgDumpProbe, pgDumpTools } from "../../api/tauri";
import { formatError, normalizeError } from "../../utils/errors";
import { formatBytes } from "../../utils/serverPath";
import {
  DEFAULT_OPTIONS,
  FORMAT_EXT,
  backupFileName,
  formatDuration,
  isCompatible,
  loadBackupPrefs,
  localDir,
  majorLabel,
  pickTool,
  saveBackupPrefs,
  serverMajorNum,
  withFormatExtension,
} from "../../utils/pgDump";
import { AlertIcon, ArchiveIcon, CheckIcon, CloseIcon } from "../ui/Icons";

interface BackupDatabaseDialogProps {
  connectionId: string;
  workspaceId: string;
  serverLabel: string;
  database: string;
  onClose: () => void;
}

const FORMATS: { value: PgDumpFormat; label: string; hint: string }[] = [
  { value: "custom", label: "Custom", hint: "Compressed .dump for pg_restore (pick objects, parallel restore)" },
  { value: "plain", label: "Plain SQL", hint: "Readable .sql script, restore with psql or run it in an editor" },
  { value: "tar", label: "Tar", hint: ".tar archive for pg_restore" },
];

const CONTENTS: { value: PgDumpContent; label: string }[] = [
  { value: "all", label: "Schema and data" },
  { value: "schema_only", label: "Schema only" },
  { value: "data_only", label: "Data only" },
];

const INSTALL_HINT =
  "Install the PostgreSQL client tools (Linux: postgresql-client / postgresql package, Windows: PostgreSQL installer or pgAdmin, macOS: brew install libpq), or point to pg_dump with Browse.";

function mergeTools(a: PgDumpTool[], b: PgDumpTool[]): PgDumpTool[] {
  const seen = new Set<string>();
  return [...a, ...b]
    .filter((t) => (seen.has(t.path) ? false : (seen.add(t.path), true)))
    .sort((x, y) => y.major_num - x.major_num);
}

export const BackupDatabaseDialog = memo(function BackupDatabaseDialog({
  connectionId,
  workspaceId,
  serverLabel,
  database,
  onClose,
}: BackupDatabaseDialogProps) {
  const [options, setOptions] = useState<PgDumpOptions>(() => ({ ...DEFAULT_OPTIONS, ...loadBackupPrefs().options }));
  const [info, setInfo] = useState<PgDumpInfo | null>(null);
  const [tools, setTools] = useState<PgDumpTool[] | null>(null);
  const [toolPath, setToolPath] = useState("");
  const [outputPath, setOutputPath] = useState("");
  const [running, setRunning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [progress, setProgress] = useState<PgDumpProgressEvent | null>(null);
  const [result, setResult] = useState<PgDumpResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const dumpIdRef = useRef<string | null>(null);
  /** Stop: blad "cancelled" z backendu nie jest bledem do pokazania. */
  const stoppedRef = useRef(false);

  // Start: wersja serwera + binarki (wykryte i wskazane wczesniej) + domyslny plik
  useEffect(() => {
    let alive = true;
    const prefs = loadBackupPrefs();
    (async () => {
      try {
        const [serverInfo, found, custom, dir] = await Promise.all([
          pgDumpInfo(connectionId, database),
          pgDumpTools(),
          Promise.all((prefs.customTools ?? []).map((p) => pgDumpProbe(p).catch(() => null))),
          (async () => prefs.dirs?.[workspaceId] ?? (await downloadDir().catch(() => homeDir())))(),
        ]);
        if (!alive) return;
        const all = mergeTools(found, custom.filter((t): t is PgDumpTool => t !== null));
        setInfo(serverInfo);
        setTools(all);
        setToolPath(pickTool(all, serverInfo.server_version_num, prefs.toolPath)?.path ?? "");
        const fmt = { ...DEFAULT_OPTIONS, ...prefs.options }.format;
        setOutputPath(await join(dir, backupFileName(database, fmt, new Date())));
      } catch (e) {
        if (alive) setError(formatError(normalizeError(e, "Failed to prepare backup")));
      }
    })();
    return () => {
      alive = false;
    };
  }, [connectionId, database, workspaceId]);

  // Odmontowanie w trakcie (np. rozlaczenie) — nie zostawiamy pg_dump w tle
  useEffect(
    () => () => {
      if (dumpIdRef.current) cancelPgDump(dumpIdRef.current).catch(() => {});
    },
    []
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !running) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [running, onClose]);

  // Czas trwania na zywo
  useEffect(() => {
    if (!running) return;
    const start = Date.now();
    setElapsed(0);
    const t = window.setInterval(() => setElapsed(Date.now() - start), 500);
    return () => window.clearInterval(t);
  }, [running]);

  const tool = tools?.find((t) => t.path === toolPath) ?? null;
  const serverVersion = info?.server_version_num ?? 0;
  const toolError =
    tool && info && !isCompatible(tool, serverVersion)
      ? `pg_dump ${tool.version} is older than the server (PostgreSQL ${majorLabel(serverMajorNum(serverVersion))}). Choose pg_dump ${majorLabel(serverMajorNum(serverVersion))} or newer.`
      : null;
  const locked = running || result !== null;
  const canRun = !!info && !!tool && !toolError && outputPath.trim() !== "" && !locked;

  const setOpt = <K extends keyof PgDumpOptions>(key: K, value: PgDumpOptions[K]) =>
    setOptions((o) => ({ ...o, [key]: value }));

  const setFormat = (format: PgDumpFormat) => {
    setOpt("format", format);
    setOutputPath((p) => withFormatExtension(p, format));
  };

  const browseOutput = async () => {
    const ext = FORMAT_EXT[options.format];
    const picked = await save({
      title: "Save backup as",
      defaultPath: outputPath || undefined,
      filters: [{ name: FORMATS.find((f) => f.value === options.format)!.label, extensions: [ext] }],
    });
    if (picked) setOutputPath(picked);
  };

  const browseTool = async () => {
    const picked = await open({ title: "Select pg_dump", multiple: false, directory: false });
    const path = typeof picked === "string" ? picked : null;
    if (!path) return;
    setError(null);
    try {
      const t = await pgDumpProbe(path);
      setTools((ts) => mergeTools(ts ?? [], [t]));
      setToolPath(t.path);
      const prefs = loadBackupPrefs();
      saveBackupPrefs({ customTools: [...new Set([...(prefs.customTools ?? []), t.path])] });
    } catch (e) {
      setError(formatError(normalizeError(e, "Not a pg_dump executable")));
    }
  };

  const run = async () => {
    if (!canRun || !tool) return;
    const path = outputPath.trim();
    const dumpId = `dump-${crypto.randomUUID()}`;
    dumpIdRef.current = dumpId;
    stoppedRef.current = false;
    setRunning(true);
    setCancelling(false);
    setError(null);
    setProgress(null);
    saveBackupPrefs({
      toolPath: tool.path,
      options,
      dirs: { ...loadBackupPrefs().dirs, [workspaceId]: localDir(path) },
    });
    const unlisten = await listen<PgDumpProgressEvent>("pg-dump-progress", (ev) => {
      if (ev.payload.dump_id === dumpId) setProgress(ev.payload);
    });
    try {
      setResult(await pgDumpDatabase(connectionId, dumpId, database, tool.path, path, options));
    } catch (e) {
      if (!stoppedRef.current) setError(formatError(normalizeError(e, "Backup failed")));
    } finally {
      unlisten();
      dumpIdRef.current = null;
      setRunning(false);
      setCancelling(false);
    }
  };

  const stop = useCallback(async () => {
    const id = dumpIdRef.current;
    if (!id) return;
    stoppedRef.current = true;
    setCancelling(true);
    await cancelPgDump(id).catch(() => {});
  }, []);

  const totalTables = info?.data_tables ?? 0;
  const tracksTables = options.content !== "schema_only" && totalTables > 0;
  const pct = useMemo(() => {
    if (!progress || !tracksTables) return 0;
    return Math.min(100, (progress.tables_done / totalTables) * 100);
  }, [progress, tracksTables, totalTables]);

  const input =
    "h-8 px-2.5 rounded-md bg-bg-app border border-border focus:border-accent outline-none text-[12px] text-text-primary disabled:opacity-60";
  const sectionTitle = "text-[11px] font-semibold uppercase tracking-wider text-text-muted";

  const check = (key: "no_owner" | "no_privileges" | "clean" | "create", label: string, hint: string, disabled = false) => (
    <label className={`flex gap-2 items-start ${disabled ? "opacity-50" : "cursor-pointer"}`}>
      <input
        type="checkbox"
        checked={options[key] && !disabled}
        disabled={locked || disabled}
        onChange={(e) => setOpt(key, e.target.checked)}
        className="mt-0.5 accent-[var(--color-accent)]"
      />
      <span className="flex flex-col">
        <span className="text-[12px] text-text-primary">{label}</span>
        <span className="text-[11px] text-text-muted leading-snug">{hint}</span>
      </span>
    </label>
  );

  const plain = options.format === "plain";
  const dataOnly = options.content === "data_only";

  return (
    <div
      className="fixed inset-0 z-[55] flex items-center justify-center bg-black/50 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !running) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="backup-db-title"
        className="bg-bg-secondary border border-border rounded-xl shadow-2xl w-[min(620px,94vw)] max-h-[90vh] flex flex-col"
      >
        <div className="flex items-center gap-3 px-5 py-3.5 border-b border-border">
          <div className="w-8 h-8 rounded-lg bg-accent/15 text-accent flex items-center justify-center shrink-0">
            <ArchiveIcon size={17} />
          </div>
          <div className="min-w-0">
            <h2 id="backup-db-title" className="text-text-primary text-sm font-semibold leading-tight">
              Back up database
            </h2>
            <p className="text-[11px] text-text-muted truncate">
              {serverLabel} · <span className="text-text-secondary">{database}</span>
              {info && ` · PostgreSQL ${majorLabel(serverMajorNum(info.server_version_num))}`}
              {info && ` · ${formatBytes(info.database_size)}`}
            </p>
          </div>
          <button onClick={onClose} disabled={running} className="tool-btn ml-auto" title="Close (Esc)">
            <CloseIcon size={14} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 flex flex-col gap-5">
          <section className="flex flex-col gap-2">
            <div className={sectionTitle}>Save to (this computer)</div>
            <div className="flex gap-2">
              <input
                value={outputPath}
                onChange={(e) => setOutputPath(e.target.value)}
                disabled={locked}
                spellCheck={false}
                placeholder="Backup file"
                className={`${input} flex-1 min-w-0 font-mono`}
              />
              <button onClick={browseOutput} disabled={locked} className="tool-btn h-8 px-3 text-xs">
                Browse…
              </button>
            </div>
          </section>

          <section className="flex flex-col gap-2">
            <div className={sectionTitle}>Format</div>
            <div className="grid grid-cols-3 gap-2">
              {FORMATS.map((f) => (
                <label
                  key={f.value}
                  className={`flex flex-col gap-0.5 p-2.5 rounded-lg border ${locked ? "" : "cursor-pointer"}
                    ${options.format === f.value ? "border-accent bg-accent/10" : "border-border hover:bg-text-primary/5"}`}
                >
                  <span className="flex items-center gap-2">
                    <input
                      type="radio"
                      name="dump-format"
                      checked={options.format === f.value}
                      onChange={() => setFormat(f.value)}
                      disabled={locked}
                      className="accent-[var(--color-accent)]"
                    />
                    <span className="text-xs text-text-primary font-medium">{f.label}</span>
                  </span>
                  <span className="text-[11px] text-text-muted leading-snug">{f.hint}</span>
                </label>
              ))}
            </div>
          </section>

          <section className="flex flex-col gap-2">
            <div className={sectionTitle}>Content</div>
            <div className="flex gap-4">
              {CONTENTS.map((c) => (
                <label key={c.value} className="flex items-center gap-1.5 text-[12px] text-text-primary cursor-pointer">
                  <input
                    type="radio"
                    name="dump-content"
                    checked={options.content === c.value}
                    onChange={() => setOpt("content", c.value)}
                    disabled={locked}
                    className="accent-[var(--color-accent)]"
                  />
                  {c.label}
                </label>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-x-4 gap-y-2 mt-1">
              {check("no_owner", "No owner", "Skip ALTER … OWNER (restore as another user)")}
              {check("no_privileges", "No privileges", "Skip GRANT / REVOKE")}
              {check("clean", "Drop objects first", "DROP … IF EXISTS before CREATE (plain SQL)", !plain || dataOnly)}
              {check("create", "Create database", "CREATE DATABASE and connect to it (plain SQL)", !plain || dataOnly)}
            </div>
          </section>

          <section className="flex flex-col gap-2">
            <div className={sectionTitle}>pg_dump</div>
            <div className="flex gap-2">
              <select
                value={toolPath}
                onChange={(e) => setToolPath(e.target.value)}
                disabled={locked || !tools || tools.length === 0}
                className={`${input} flex-1 min-w-0 font-mono`}
              >
                {tools === null && <option value="">Searching…</option>}
                {tools?.length === 0 && <option value="">pg_dump not found</option>}
                {tools?.map((t) => (
                  <option key={t.path} value={t.path}>
                    {t.version} — {t.path}
                    {info && !isCompatible(t, serverVersion) ? "  (too old for this server)" : ""}
                  </option>
                ))}
              </select>
              <button onClick={browseTool} disabled={locked} className="tool-btn h-8 px-3 text-xs">
                Browse…
              </button>
            </div>
            {tools?.length === 0 && <p className="text-[11px] text-warning leading-snug">{INSTALL_HINT}</p>}
            {toolError && <p className="text-[11px] text-warning leading-snug">{toolError}</p>}
          </section>

          {error && (
            <div className="flex gap-2 text-[11.5px] text-error bg-error/10 border border-error/30 rounded-md px-3 py-2 break-words whitespace-pre-wrap select-text max-h-48 overflow-auto">
              <AlertIcon size={14} className="shrink-0 mt-px" />
              <span>{error}</span>
            </div>
          )}
          {result && result.warnings.length > 0 && (
            <div className="text-[11.5px] text-warning bg-warning/10 border border-warning/30 rounded-md px-3 py-2 whitespace-pre-wrap select-text max-h-32 overflow-auto">
              {result.warnings.join("\n")}
            </div>
          )}
        </div>

        {(running || result) && (
          <div className="px-5 py-3 border-t border-border flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-3 text-[11.5px]">
              <span className={`min-w-0 truncate ${result ? "text-success flex items-center gap-1.5" : "text-text-secondary"}`}>
                {result ? (
                  <>
                    <CheckIcon size={13} /> Backup saved · {formatBytes(result.bytes)} · {formatDuration(result.elapsed_ms)}
                  </>
                ) : cancelling ? (
                  "Stopping…"
                ) : progress?.current_table ? (
                  <>
                    Dumping <span className="font-mono">{progress.current_table}</span>
                    {tracksTables && ` · ${Math.min(progress.tables_done, totalTables)} of ~${totalTables} tables`}
                  </>
                ) : (
                  "Reading schema…"
                )}
              </span>
              {!result && (
                <span className="text-text-muted tabular-nums shrink-0">
                  {progress && progress.bytes > 0 ? `${formatBytes(progress.bytes)} · ` : ""}
                  {formatDuration(elapsed)}
                </span>
              )}
            </div>
            <div className="h-1.5 rounded-full bg-text-primary/10 overflow-hidden">
              {result || pct > 0 ? (
                <div
                  className={`h-full rounded-full transition-[width] duration-500 ${result ? "bg-success" : "bg-accent"}`}
                  style={{ width: `${result ? 100 : pct}%` }}
                />
              ) : (
                <div className="h-full w-1/3 rounded-full bg-accent/70 restore-indeterminate" />
              )}
            </div>
          </div>
        )}

        <div className="px-5 py-3 border-t border-border flex items-center justify-end gap-2">
          {result ? (
            <>
              <button onClick={() => revealItemInDir(result.path).catch(() => {})} className="tool-btn h-8 px-3.5 text-xs">
                Show in folder
              </button>
              <button
                onClick={onClose}
                autoFocus
                className="h-8 px-4 rounded-md text-xs font-medium bg-accent text-on-accent hover:bg-accent-hover cursor-pointer"
              >
                Close
              </button>
            </>
          ) : running ? (
            <button
              onClick={stop}
              disabled={cancelling}
              className="h-8 px-4 rounded-md text-xs font-medium border border-error/50 text-error hover:bg-error/10 disabled:opacity-50 cursor-pointer"
            >
              Stop
            </button>
          ) : (
            <>
              <button onClick={onClose} className="tool-btn h-8 px-3.5 text-xs">
                Cancel
              </button>
              <button
                onClick={run}
                disabled={!canRun}
                className="h-8 px-4 rounded-md text-xs font-medium bg-accent text-on-accent hover:bg-accent-hover disabled:opacity-50 cursor-pointer"
              >
                Back up
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
});
