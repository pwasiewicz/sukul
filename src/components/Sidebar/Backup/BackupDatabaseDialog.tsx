import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { downloadDir, homeDir, join } from "@tauri-apps/api/path";
import { open, save } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import type {
  DumpOptions,
  DumpProgressEvent,
  DumpResult,
  DumpSetup,
  DumpToolChoice,
} from "../../../types/database";
import { cancelDump, dumpDatabase, dumpProbe, dumpSetup } from "../../../api/tauri";
import { formatError, normalizeError } from "../../../utils/errors";
import { formatBytes } from "../../../utils/serverPath";
import {
  type BackupEngine,
  backupFileName,
  enginePrefs,
  extensionFor,
  fileFilter,
  formatDuration,
  lastDir,
  localDir,
  mergeTools,
  optionsFor,
  pickTool,
  saveEnginePrefs,
  saveLastDir,
  withExtension,
} from "../../../utils/backup";
import { AlertIcon, ArchiveIcon, CheckIcon, CloseIcon } from "../../ui/Icons";
import { SectionTitle } from "./OptionControls";
import { PgDumpOptionsPanel } from "./PgDumpOptionsPanel";
import { MysqlDumpOptionsPanel } from "./MysqlDumpOptionsPanel";

interface BackupDatabaseDialogProps {
  connectionId: string;
  workspaceId: string;
  engine: BackupEngine;
  serverLabel: string;
  database: string;
  onClose: () => void;
}

/** Panel opcji wlasciwy dla silnika — jedyne miejsce, gdzie okno zna silniki. */
function OptionsPanel({
  options,
  onChange,
  disabled,
}: {
  options: DumpOptions;
  onChange: (o: DumpOptions) => void;
  disabled: boolean;
}) {
  switch (options.engine) {
    case "postgres":
      return <PgDumpOptionsPanel options={options} onChange={onChange} disabled={disabled} />;
    case "mysql":
      return <MysqlDumpOptionsPanel options={options} onChange={onChange} disabled={disabled} />;
  }
}

export const BackupDatabaseDialog = memo(function BackupDatabaseDialog({
  connectionId,
  workspaceId,
  engine,
  serverLabel,
  database,
  onClose,
}: BackupDatabaseDialogProps) {
  const [options, setOptions] = useState<DumpOptions>(() => optionsFor(engine, enginePrefs(engine).options));
  const [setup, setSetup] = useState<DumpSetup | null>(null);
  const [tools, setTools] = useState<DumpToolChoice[] | null>(null);
  const [toolPath, setToolPath] = useState("");
  const [outputPath, setOutputPath] = useState("");
  const [running, setRunning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [progress, setProgress] = useState<DumpProgressEvent | null>(null);
  const [result, setResult] = useState<DumpResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const dumpIdRef = useRef<string | null>(null);
  /** Stop: blad "cancelled" z backendu nie jest bledem do pokazania. */
  const stoppedRef = useRef(false);

  // Start: serwer + narzedzia (wykryte i wskazane wczesniej) + domyslny plik
  useEffect(() => {
    let alive = true;
    const prefs = enginePrefs(engine);
    (async () => {
      try {
        const [s, custom, dir] = await Promise.all([
          dumpSetup(connectionId, database),
          Promise.all((prefs.customTools ?? []).map((p) => dumpProbe(connectionId, database, p).catch(() => null))),
          (async () => lastDir(workspaceId) ?? (await downloadDir().catch(() => homeDir())))(),
        ]);
        if (!alive) return;
        const all = mergeTools(s.tools, custom.filter((t): t is DumpToolChoice => t !== null));
        setSetup(s);
        setTools(all);
        setToolPath(pickTool(all, prefs.toolPath)?.path ?? "");
        const ext = extensionFor(optionsFor(engine, prefs.options));
        setOutputPath(await join(dir, backupFileName(database, ext, new Date())));
      } catch (e) {
        if (alive) setError(formatError(normalizeError(e, "Failed to prepare backup")));
      }
    })();
    return () => {
      alive = false;
    };
  }, [connectionId, database, workspaceId, engine]);

  // Odmontowanie w trakcie (np. rozlaczenie) — nie zostawiamy narzedzia w tle
  useEffect(
    () => () => {
      if (dumpIdRef.current) cancelDump(dumpIdRef.current).catch(() => {});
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
  const toolName = setup?.tool_name ?? (engine === "postgres" ? "pg_dump" : "mysqldump");
  const locked = running || result !== null;
  const canRun = !!setup && !!tool && tool.compat.level !== "incompatible" && outputPath.trim() !== "" && !locked;

  // Zmiana formatu (PG) zmienia tez rozszerzenie wybranego pliku
  const changeOptions = (next: DumpOptions) => {
    const ext = extensionFor(next);
    if (ext !== extensionFor(options)) setOutputPath((p) => withExtension(p, ext));
    setOptions(next);
  };

  const browseOutput = async () => {
    const picked = await save({
      title: "Save backup as",
      defaultPath: outputPath || undefined,
      filters: [fileFilter(options)],
    });
    if (picked) setOutputPath(picked);
  };

  const browseTool = async () => {
    const picked = await open({ title: `Select ${toolName}`, multiple: false, directory: false });
    const path = typeof picked === "string" ? picked : null;
    if (!path) return;
    setError(null);
    try {
      const t = await dumpProbe(connectionId, database, path);
      setTools((ts) => mergeTools(ts ?? [], [t]));
      setToolPath(t.path);
      const custom = enginePrefs(engine).customTools ?? [];
      saveEnginePrefs(engine, { customTools: [...new Set([...custom, t.path])] });
    } catch (e) {
      setError(formatError(normalizeError(e, `Not a ${toolName} executable`)));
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
    saveEnginePrefs(engine, { toolPath: tool.path, options });
    saveLastDir(workspaceId, localDir(path));
    const unlisten = await listen<DumpProgressEvent>("dump-progress", (ev) => {
      if (ev.payload.dump_id === dumpId) setProgress(ev.payload);
    });
    try {
      setResult(await dumpDatabase(connectionId, dumpId, database, tool.path, path, options));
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
    await cancelDump(id).catch(() => {});
  }, []);

  const totalTables = setup?.server.data_tables ?? 0;
  const tracksTables = options.content !== "schema_only" && totalTables > 0;
  const pct = useMemo(() => {
    if (!progress || !tracksTables) return 0;
    return Math.min(100, (progress.tables_done / totalTables) * 100);
  }, [progress, tracksTables, totalTables]);

  const input =
    "h-8 px-2.5 rounded-md bg-bg-app border border-border focus:border-accent outline-none text-[12px] text-text-primary disabled:opacity-60";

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
              {setup && ` · ${setup.server.flavor} ${setup.server.version}`}
              {setup && ` · ${formatBytes(setup.server.database_size)}`}
            </p>
          </div>
          <button onClick={onClose} disabled={running} className="tool-btn ml-auto" title="Close (Esc)">
            <CloseIcon size={14} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 flex flex-col gap-5">
          <section className="flex flex-col gap-2">
            <SectionTitle>Save to (this computer)</SectionTitle>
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

          <OptionsPanel options={options} onChange={changeOptions} disabled={locked} />

          <section className="flex flex-col gap-2">
            <SectionTitle>{toolName}</SectionTitle>
            <div className="flex gap-2">
              <select
                value={toolPath}
                onChange={(e) => setToolPath(e.target.value)}
                disabled={locked || !tools || tools.length === 0}
                className={`${input} flex-1 min-w-0 font-mono`}
              >
                {tools === null && <option value="">Searching…</option>}
                {tools?.length === 0 && <option value="">{toolName} not found</option>}
                {tools?.map((t) => (
                  <option key={t.path} value={t.path}>
                    {t.flavor} {t.version} — {t.path}
                    {t.compat.level === "incompatible" ? "  (too old for this server)" : ""}
                  </option>
                ))}
              </select>
              <button onClick={browseTool} disabled={locked} className="tool-btn h-8 px-3 text-xs">
                Browse…
              </button>
            </div>
            {tools?.length === 0 && setup && (
              <p className="text-[11px] text-warning leading-snug">{setup.install_hint}</p>
            )}
            {tool?.compat.message && (
              <p className={`text-[11px] leading-snug ${tool.compat.level === "incompatible" ? "text-error" : "text-warning"}`}>
                {tool.compat.message}
              </p>
            )}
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
