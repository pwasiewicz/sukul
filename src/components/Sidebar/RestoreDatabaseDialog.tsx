import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { ask } from "@tauri-apps/plugin-dialog";
import type {
  BackupFile,
  BackupSet,
  RestoreOptions,
  RestoreProgressEvent,
  RestoreServerInfo,
} from "../../types/database";
import {
  buildRestoreScript,
  cancelQuery,
  getDatabases,
  restoreDatabase,
  restoreReadFiles,
  restoreReadHeaders,
  restoreServerInfo,
  restoreTargetInfo,
} from "../../api/tauri";
import { formatError, normalizeError } from "../../utils/errors";
import { baseName, dirName, extension, formatBytes, joinPath } from "../../utils/serverPath";
import { getRecentBackupFiles, pushRecentBackupFile } from "../../utils/restoreHistory";
import { ServerFileBrowser } from "./ServerFileBrowser";
import { AlertIcon, BackupFileIcon, CheckIcon, ChevronRightIcon, CloseIcon, DatabaseIcon, FolderIcon } from "../ui/Icons";

interface RestoreDatabaseDialogProps {
  connectionId: string;
  workspaceId: string;
  serverLabel: string;
  /** Baza z drzewa (PPM na bazie) — domyslny cel. */
  initialDatabase?: string;
  isProduction: boolean;
  onRestored: (database: string) => void;
  onOpenScript: (sql: string) => void;
  onClose: () => void;
}

const SYSTEM_DATABASES = new Set(["master", "model", "msdb", "tempdb"]);

const BACKUP_TYPES: Record<number, string> = {
  1: "Full",
  2: "Transaction log",
  4: "File",
  5: "Differential",
  6: "Differential file",
  7: "Partial",
  8: "Differential partial",
};

const FILE_TYPES: Record<string, { label: string; cls: string }> = {
  D: { label: "Data", cls: "bg-accent/15 text-accent" },
  L: { label: "Log", cls: "bg-warning/15 text-warning" },
  F: { label: "Full-text", cls: "bg-text-primary/10 text-text-secondary" },
  S: { label: "FILESTREAM", cls: "bg-text-primary/10 text-text-secondary" },
};

function formatEta(ms: number | null): string {
  if (!ms || ms <= 0) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `~${s}s left`;
  const m = Math.floor(s / 60);
  return m < 60 ? `~${m}m ${s % 60}s left` : `~${Math.floor(m / 60)}h ${m % 60}m left`;
}

function replaceInsensitive(text: string, search: string, replacement: string): string | null {
  if (!search) return null;
  const idx = text.toLowerCase().indexOf(search.toLowerCase());
  if (idx < 0) return null;
  return text.slice(0, idx) + replacement + text.slice(idx + search.length);
}

/**
 * Domyslne sciezki docelowe plikow (jak SSMS): przy nadpisywaniu istniejacej bazy jej obecne
 * pliki, inaczej domyslne katalogi instancji i nazwa pliku z nazwa bazy docelowej.
 */
function defaultTargets(
  files: BackupFile[],
  sourceDb: string,
  targetDb: string,
  existing: BackupFile[],
  info: RestoreServerInfo
): string[] {
  const used = new Set<string>();
  const sep = info.separator;
  let dataIndex = 0;
  return files.map((f) => {
    const match =
      existing.find((x) => x.logical_name.toLowerCase() === f.logical_name.toLowerCase()) ??
      existing.filter((x) => x.file_type === f.file_type)[
        files.filter((y) => y.file_type === f.file_type).indexOf(f)
      ];
    if (match) {
      used.add(match.physical_name.toLowerCase());
      return match.physical_name;
    }

    const isLog = f.file_type === "L";
    const dir =
      (isLog ? info.default_log_dir : info.default_data_dir) ?? info.default_data_dir ?? dirName(f.physical_name);
    const original = baseName(f.physical_name);
    const ext = extension(original) || (isLog ? ".ldf" : dataIndex === 0 ? ".mdf" : ".ndf");
    let name = replaceInsensitive(original, sourceDb, targetDb);
    if (!name || !targetDb) {
      const suffix = isLog ? "_log" : dataIndex === 0 ? "" : `_${f.logical_name}`;
      name = `${targetDb || f.logical_name}${suffix}${ext}`;
    }
    if (!isLog) dataIndex++;

    let candidate = joinPath(dir, name, sep);
    for (let i = 2; used.has(candidate.toLowerCase()); i++) {
      const dot = name.lastIndexOf(".");
      candidate = joinPath(dir, dot > 0 ? `${name.slice(0, dot)}_${i}${name.slice(dot)}` : `${name}_${i}`, sep);
    }
    used.add(candidate.toLowerCase());
    return candidate;
  });
}

export const RestoreDatabaseDialog = memo(function RestoreDatabaseDialog({
  connectionId,
  workspaceId,
  serverLabel,
  initialDatabase,
  isProduction,
  onRestored,
  onOpenScript,
  onClose,
}: RestoreDatabaseDialogProps) {
  const [info, setInfo] = useState<RestoreServerInfo | null>(null);
  const [databases, setDatabases] = useState<string[]>([]);
  const [recentFiles, setRecentFiles] = useState(() => getRecentBackupFiles(workspaceId));
  const [browserOpen, setBrowserOpen] = useState(false);

  const [path, setPath] = useState("");
  const [sets, setSets] = useState<BackupSet[] | null>(null);
  const [position, setPosition] = useState<number | null>(null);
  const [files, setFiles] = useState<BackupFile[]>([]);
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);

  const [target, setTarget] = useState(initialDatabase ?? "");
  const [targetTouched, setTargetTouched] = useState(!!initialDatabase);
  /** Stan bazy docelowej wg serwera (DB_ID) dla nazwy `name` — lista baz z drzewa pomija
   * bazy systemowe i moze byc nieaktualna, wiec nie decyduje o nadpisaniu. */
  const [targetInfo, setTargetInfo] = useState<{ name: string; exists: boolean; files: BackupFile[] } | null>(null);
  const [targetCheckError, setTargetCheckError] = useState<string | null>(null);
  const [targets, setTargets] = useState<string[]>([]);
  const [targetsEdited, setTargetsEdited] = useState(false);

  const [replace, setReplace] = useState(false);
  // Domyslnie wylaczone (jak SSMS): ROLLBACK IMMEDIATE rozlacza wszystkich uzytkownikow bazy
  const [closeConnections, setCloseConnections] = useState(false);
  const [recovery, setRecovery] = useState(true);

  const [script, setScript] = useState("");
  const [showScript, setShowScript] = useState(false);

  const [running, setRunning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [progress, setProgress] = useState<{ percent: number; eta: number | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const restoreIdRef = useRef<string | null>(null);
  const readReqRef = useRef(0);
  /** Sciezka ostatnio odczytanego backupu — blur pola czyta ponownie tylko po zmianie. */
  const readPathRef = useRef("");

  useEffect(() => {
    restoreServerInfo(connectionId)
      .then(setInfo)
      .catch((e) => setError(formatError(normalizeError(e, "Failed to read server settings"))));
    getDatabases(connectionId)
      .then(setDatabases)
      .catch(() => {});
  }, [connectionId]);

  const selectedSet = sets?.find((s) => s.position === position) ?? null;
  const sourceDb = selectedSet?.database_name ?? "";
  const targetName = target.trim();
  const targetChecked = targetInfo?.name === targetName;
  const targetExists = targetChecked && targetInfo.exists;
  const existingFiles = useMemo(() => (targetExists ? targetInfo!.files : []), [targetExists, targetInfo]);
  const isSystemTarget = SYSTEM_DATABASES.has(targetName.toLowerCase());

  // Nadpisanie istniejacej bazy wymaga REPLACE (backend odmowi bez niego)
  useEffect(() => {
    if (targetChecked) setReplace(targetExists);
  }, [targetChecked, targetExists]);

  const readBackup = useCallback(
    async (p: string) => {
      const backupPath = p.trim();
      if (!backupPath) return;
      const req = ++readReqRef.current;
      readPathRef.current = backupPath;
      setReading(true);
      setReadError(null);
      setSets(null);
      setFiles([]);
      setPosition(null);
      setTargetsEdited(false);
      try {
        const headers = await restoreReadHeaders(connectionId, backupPath);
        if (req !== readReqRef.current) return;
        setSets(headers);
        const full = headers.filter((h) => h.backup_type === 1);
        const pick = full[full.length - 1];
        if (!pick) {
          setReadError("This file contains no full database backup. Only full backups can be restored for now.");
          return;
        }
        setPosition(pick.position);
        if (!targetTouched && pick.database_name) setTarget(pick.database_name);
        pushRecentBackupFile(workspaceId, backupPath);
        setRecentFiles(getRecentBackupFiles(workspaceId));
      } catch (e) {
        if (req === readReqRef.current) setReadError(formatError(normalizeError(e, "Failed to read backup")));
      } finally {
        if (req === readReqRef.current) setReading(false);
      }
    },
    [connectionId, workspaceId, targetTouched]
  );

  // Pliki wybranego zestawu
  useEffect(() => {
    if (position == null || !path.trim()) return;
    let stale = false;
    restoreReadFiles(connectionId, path.trim(), position)
      .then((f) => !stale && setFiles(f))
      .catch((e) => !stale && setReadError(formatError(normalizeError(e, "Failed to read backup file list"))));
    return () => {
      stale = true;
    };
    // path celowo pominiety: pliki czytamy po wybraniu zestawu, nie przy kazdym znaku
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionId, position]);

  // Czy baza docelowa istnieje + jej pliki (domyslne cele MOVE przy nadpisywaniu)
  useEffect(() => {
    if (!targetName) return;
    let stale = false;
    setTargetCheckError(null);
    const t = setTimeout(() => {
      restoreTargetInfo(connectionId, targetName)
        .then((r) => !stale && setTargetInfo({ name: targetName, ...r }))
        .catch((e) => !stale && setTargetCheckError(formatError(normalizeError(e, "Failed to check target database"))));
    }, 250);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [connectionId, targetName]);

  useEffect(() => {
    if (!info || targetsEdited) return;
    setTargets(defaultTargets(files, sourceDb, targetName, existingFiles, info));
  }, [files, sourceDb, targetName, existingFiles, info, targetsEdited]);

  const options: RestoreOptions | null = useMemo(() => {
    // Bez potwierdzonego stanu celu nie da sie uczciwie pokazac "nowa/nadpisywana"
    if (!path.trim() || position == null || !targetName || files.length === 0 || !targetChecked) return null;
    return {
      backup_path: path.trim(),
      position,
      database: targetName,
      files: files.map((f, i) => ({ logical_name: f.logical_name, physical_name: targets[i] ?? f.physical_name })),
      replace,
      close_connections: closeConnections,
      recovery,
    };
  }, [path, position, targetName, files, targets, replace, closeConnections, recovery, targetChecked]);

  useEffect(() => {
    if (!options) {
      setScript("");
      return;
    }
    let stale = false;
    buildRestoreScript(options).then((s) => !stale && setScript(s));
    return () => {
      stale = true;
    };
  }, [options]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !running && !browserOpen) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [running, browserOpen, onClose]);

  const run = async () => {
    if (!options || running) return;
    if (isSystemTarget || (targetExists && isProduction)) {
      const ok = await ask(
        isSystemTarget
          ? `"${targetName}" is a system database. Restore over it?`
          : `Overwrite database "${targetName}" on a production connection?`,
        { title: "Restore database", kind: "warning" }
      );
      if (!ok) return;
    }
    const restoreId = `restore-${crypto.randomUUID()}`;
    restoreIdRef.current = restoreId;
    setRunning(true);
    setCancelling(false);
    setError(null);
    setProgress({ percent: 0, eta: null });
    const unlisten = await listen<RestoreProgressEvent>("restore-progress", (ev) => {
      if (ev.payload.restore_id === restoreId) setProgress({ percent: ev.payload.percent, eta: ev.payload.eta_ms });
    });
    try {
      await restoreDatabase(connectionId, restoreId, options);
      setDone(true);
      setProgress({ percent: 100, eta: null });
      onRestored(targetName);
    } catch (e) {
      setError(formatError(normalizeError(e, "Restore failed")));
      setProgress(null);
    } finally {
      unlisten();
      restoreIdRef.current = null;
      setRunning(false);
    }
  };

  const stop = async () => {
    const id = restoreIdRef.current;
    if (!id) return;
    const ok = await ask(
      "Stop the restore? The target database will be left in the RESTORING state and must be restored again or dropped.",
      { title: "Stop restore", kind: "warning" }
    );
    if (!ok || restoreIdRef.current !== id) return;
    setCancelling(true);
    try {
      await cancelQuery(connectionId, id);
    } catch (e) {
      setCancelling(false);
      setError(formatError(normalizeError(e, "Failed to stop restore")));
    }
  };

  const fullSets = sets?.filter((s) => s.backup_type === 1) ?? [];
  const otherSets = (sets?.length ?? 0) - fullSets.length;
  const locked = running || done;
  const pct = progress ? Math.max(0, Math.min(100, progress.percent)) : 0;

  const input =
    "h-8 px-2.5 rounded-md bg-bg-app border border-border focus:border-accent outline-none text-[12px] text-text-primary disabled:opacity-60";

  const setInfoRow = (label: string, value: React.ReactNode) =>
    value ? (
      <div className="flex flex-col min-w-0">
        <span className="text-[10px] uppercase tracking-wider text-text-muted">{label}</span>
        <span className="text-[12px] text-text-primary truncate">{value}</span>
      </div>
    ) : null;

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
        aria-labelledby="restore-db-title"
        className="bg-bg-secondary border border-border rounded-xl shadow-2xl w-[min(780px,94vw)] max-h-[90vh] flex flex-col"
      >
        <div className="flex items-center gap-3 px-5 py-3.5 border-b border-border">
          <div className="w-8 h-8 rounded-lg bg-accent/15 text-accent flex items-center justify-center shrink-0">
            <DatabaseIcon size={17} />
          </div>
          <div className="min-w-0">
            <h2 id="restore-db-title" className="text-text-primary text-sm font-semibold leading-tight">
              Restore database
            </h2>
            <p className="text-[11px] text-text-muted truncate">
              {serverLabel}
              {info?.machine_name && ` · ${info.machine_name}`}
            </p>
          </div>
          <button onClick={onClose} disabled={running} className="tool-btn ml-auto" title="Close (Esc)">
            <CloseIcon size={14} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 flex flex-col gap-5">
          {/* Zrodlo */}
          <section className="flex flex-col gap-2">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">Source</div>
            <div className="flex gap-2">
              <input
                value={path}
                list="restore-recent-files"
                onChange={(e) => setPath(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") readBackup(path);
                }}
                onBlur={() => {
                  if (path.trim() && path.trim() !== readPathRef.current) readBackup(path);
                }}
                disabled={locked}
                placeholder="Path to .bak file on the server"
                spellCheck={false}
                className={`${input} flex-1 min-w-0 font-mono`}
              />
              <datalist id="restore-recent-files">
                {recentFiles.map((f) => (
                  <option key={f} value={f} />
                ))}
              </datalist>
              <button
                onClick={() => setBrowserOpen(true)}
                disabled={locked || !info}
                className="h-8 px-3 rounded-md text-xs font-medium border border-border text-text-primary hover:bg-text-primary/5 disabled:opacity-50 cursor-pointer flex items-center gap-1.5"
              >
                <FolderIcon size={14} className="text-warning" fill="currentColor" fillOpacity={0.22} />
                Browse…
              </button>
            </div>
            <p className="text-[11px] text-text-muted">
              The file is read by SQL Server, so the path must exist on the server host (or be a share its service
              account can read).
            </p>

            {reading && (
              <div className="flex items-center gap-2 text-[12px] text-text-muted py-2">
                <span className="w-3 h-3 border-[1.5px] border-accent border-t-transparent rounded-full animate-spin" />
                Reading backup header…
              </div>
            )}
            {readError && (
              <div className="flex gap-2 text-[11.5px] text-error bg-error/10 border border-error/30 rounded-md px-3 py-2 break-words whitespace-pre-wrap select-text">
                <AlertIcon size={14} className="shrink-0 mt-px" />
                {readError}
              </div>
            )}

            {fullSets.length > 0 && (
              <div className="flex flex-col gap-1.5">
                {fullSets.map((s) => {
                  const active = s.position === position;
                  return (
                    <label
                      key={s.position}
                      className={`flex gap-3 p-3 rounded-lg border ${fullSets.length > 1 ? "cursor-pointer" : ""}
                        ${active ? "border-accent/60 bg-accent/5" : "border-border hover:bg-text-primary/5"}`}
                    >
                      {fullSets.length > 1 && (
                        <input
                          type="radio"
                          name="backup-set"
                          checked={active}
                          onChange={() => {
                            setPosition(s.position);
                            setTargetsEdited(false);
                          }}
                          disabled={locked}
                          className="mt-1 accent-[var(--color-accent)]"
                        />
                      )}
                      <BackupFileIcon size={20} className="text-accent shrink-0 mt-0.5" />
                      <div className="flex-1 min-w-0 grid grid-cols-4 gap-x-4 gap-y-2">
                        {setInfoRow("Database", s.database_name)}
                        {setInfoRow("Backup date", s.finish_date ?? s.start_date)}
                        {setInfoRow(
                          "Size",
                          s.compressed_size && s.size && s.compressed_size < s.size
                            ? `${formatBytes(s.size)} (${formatBytes(s.compressed_size)} compressed)`
                            : formatBytes(s.size)
                        )}
                        {setInfoRow(
                          "Type",
                          <span className="flex items-center gap-1.5">
                            {BACKUP_TYPES[s.backup_type] ?? s.backup_type}
                            {s.is_copy_only && (
                              <span className="text-[10px] px-1.5 rounded bg-text-primary/10 text-text-secondary">
                                copy-only
                              </span>
                            )}
                          </span>
                        )}
                        {setInfoRow("Source server", s.server_name)}
                        {setInfoRow("SQL Server version", s.software_version)}
                        {setInfoRow("Recovery model", s.recovery_model)}
                        {setInfoRow("Position", fullSets.length > 1 || otherSets > 0 ? `#${s.position}` : null)}
                      </div>
                    </label>
                  );
                })}
                {otherSets > 0 && (
                  <p className="text-[11px] text-text-muted">
                    The file also contains {otherSets} differential/log backup{otherSets === 1 ? "" : "s"}, which are
                    not supported yet.
                  </p>
                )}
              </div>
            )}
          </section>

          {/* Cel */}
          {selectedSet && (
            <section className="flex flex-col gap-2">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">Destination</div>
              <div className="flex items-center gap-2">
                <input
                  value={target}
                  list="restore-databases"
                  onChange={(e) => {
                    setTarget(e.target.value);
                    setTargetTouched(true);
                  }}
                  disabled={locked}
                  placeholder="Database name"
                  spellCheck={false}
                  className={`${input} flex-1 min-w-0`}
                />
                <datalist id="restore-databases">
                  {databases.map((d) => (
                    <option key={d} value={d} />
                  ))}
                </datalist>
                {targetName &&
                  (!targetChecked ? (
                    targetCheckError ? (
                      <span className="h-6 px-2 rounded-md text-[11px] font-medium bg-error/15 text-error flex items-center gap-1 shrink-0">
                        <AlertIcon size={12} /> Can't check database
                      </span>
                    ) : (
                      <span className="h-6 px-2 rounded-md text-[11px] text-text-muted flex items-center gap-1.5 shrink-0">
                        <span className="w-2.5 h-2.5 border-[1.5px] border-text-muted border-t-transparent rounded-full animate-spin" />
                        Checking…
                      </span>
                    )
                  ) : isSystemTarget ? (
                    <span className="h-6 px-2 rounded-md text-[11px] font-medium bg-error/15 text-error flex items-center gap-1 shrink-0">
                      <AlertIcon size={12} /> System database
                    </span>
                  ) : targetExists ? (
                    <span className="h-6 px-2 rounded-md text-[11px] font-medium bg-warning/15 text-warning flex items-center gap-1 shrink-0">
                      <AlertIcon size={12} /> Overwrites existing database
                    </span>
                  ) : (
                    <span className="h-6 px-2 rounded-md text-[11px] font-medium bg-success/15 text-success flex items-center gap-1 shrink-0">
                      <CheckIcon size={12} /> New database
                    </span>
                  ))}
              </div>
              {targetCheckError && !targetChecked && (
                <p className="text-[11px] text-error break-words select-text">{targetCheckError}</p>
              )}

              {files.length > 0 && (
                <div className="rounded-lg border border-border overflow-hidden">
                  <div className="grid grid-cols-[minmax(0,180px)_78px_minmax(0,1fr)] gap-3 px-3 h-8 items-center bg-bg-app/40 border-b border-border text-[11px] text-text-muted">
                    <span>Logical name</span>
                    <span>Type</span>
                    <span className="flex items-center justify-between">
                      Restore as
                      {targetsEdited && (
                        <button
                          onClick={() => setTargetsEdited(false)}
                          disabled={locked}
                          className="text-accent hover:underline cursor-pointer"
                        >
                          Reset paths
                        </button>
                      )}
                    </span>
                  </div>
                  {files.map((f, i) => {
                    const t = FILE_TYPES[f.file_type] ?? FILE_TYPES.D;
                    return (
                      <div
                        key={f.logical_name}
                        className="grid grid-cols-[minmax(0,180px)_78px_minmax(0,1fr)] gap-3 px-3 py-1.5 items-center border-b border-border last:border-b-0"
                      >
                        <span className="flex flex-col min-w-0">
                          <span className="text-[12px] text-text-primary truncate" title={f.logical_name}>
                            {f.logical_name}
                          </span>
                          {f.size != null && (
                            <span className="text-[10.5px] text-text-muted">{formatBytes(f.size)}</span>
                          )}
                        </span>
                        <span>
                          <span className={`text-[10.5px] px-1.5 py-0.5 rounded font-medium ${t.cls}`}>{t.label}</span>
                        </span>
                        <input
                          value={targets[i] ?? ""}
                          onChange={(e) => {
                            const v = e.target.value;
                            setTargetsEdited(true);
                            setTargets((prev) => prev.map((p, j) => (j === i ? v : p)));
                          }}
                          disabled={locked}
                          title={`Original: ${f.physical_name}`}
                          spellCheck={false}
                          className={`${input} h-7 font-mono text-[11.5px] min-w-0`}
                        />
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {/* Opcje */}
          {selectedSet && (
            <section className="flex flex-col gap-2">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">Options</div>
              <div className="grid grid-cols-1 gap-1.5">
                {[
                  {
                    checked: replace,
                    set: setReplace,
                    label: "Overwrite the existing database",
                    hint: "WITH REPLACE. Required when the database already exists.",
                  },
                  {
                    checked: closeConnections,
                    set: setCloseConnections,
                    label: "Close existing connections",
                    hint: "SET SINGLE_USER WITH ROLLBACK IMMEDIATE before the restore. Open transactions are rolled back.",
                  },
                  {
                    checked: !recovery,
                    set: (v: boolean) => setRecovery(!v),
                    label: "Leave the database in the RESTORING state",
                    hint: "WITH NORECOVERY, to apply further backups later. The database is not usable until recovered.",
                  },
                ].map((o) => (
                  <label
                    key={o.label}
                    className="flex gap-2.5 px-3 py-2 rounded-lg border border-border hover:bg-text-primary/5 cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={o.checked}
                      onChange={(e) => o.set(e.target.checked)}
                      disabled={locked}
                      className="mt-0.5 accent-[var(--color-accent)]"
                    />
                    <span className="flex flex-col gap-0.5">
                      <span className="text-xs text-text-primary">{o.label}</span>
                      <span className="text-[11px] text-text-muted leading-snug">{o.hint}</span>
                    </span>
                  </label>
                ))}
              </div>
              {targetExists && !replace && (
                <p className="text-[11px] text-warning">
                  Without "Overwrite", SQL Server will refuse to restore over an existing database.
                </p>
              )}
            </section>
          )}

          {/* Skrypt */}
          {script && (
            <section className="flex flex-col gap-2">
              <button
                onClick={() => setShowScript((v) => !v)}
                className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-text-muted hover:text-text-primary cursor-pointer self-start"
              >
                <ChevronRightIcon size={12} className={`transition-transform ${showScript ? "rotate-90" : ""}`} />
                Script
              </button>
              {showScript && (
                <div className="relative rounded-lg border border-border bg-bg-app">
                  <pre className="text-[11.5px] font-mono text-text-secondary p-3 overflow-auto max-h-56 select-text whitespace-pre">
                    {script}
                  </pre>
                  <div className="absolute top-1.5 right-1.5 flex gap-1">
                    <button
                      onClick={() => navigator.clipboard.writeText(script)}
                      className="tool-btn h-6 px-2 text-[11px] bg-bg-secondary border border-border"
                    >
                      Copy
                    </button>
                    <button
                      onClick={() => onOpenScript(script)}
                      className="tool-btn h-6 px-2 text-[11px] bg-bg-secondary border border-border"
                    >
                      Open in editor
                    </button>
                  </div>
                </div>
              )}
            </section>
          )}

          {error && (
            <div className="flex gap-2 text-[11.5px] text-error bg-error/10 border border-error/30 rounded-md px-3 py-2 break-words whitespace-pre-wrap select-text max-h-48 overflow-auto">
              <AlertIcon size={14} className="shrink-0 mt-px" />
              <span>{error}</span>
            </div>
          )}
        </div>

        {/* Postep */}
        {(running || done) && progress && (
          <div className="px-5 py-3 border-t border-border flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-[11.5px]">
              <span className={done ? "text-success flex items-center gap-1.5" : "text-text-secondary"}>
                {done ? (
                  <>
                    <CheckIcon size={13} /> Database "{targetName}" restored
                  </>
                ) : cancelling ? (
                  "Stopping…"
                ) : pct > 0 ? (
                  `Restoring… ${pct.toFixed(0)}%`
                ) : (
                  "Preparing files…"
                )}
              </span>
              {!done && <span className="text-text-muted tabular-nums">{formatEta(progress.eta)}</span>}
            </div>
            <div className="h-1.5 rounded-full bg-text-primary/10 overflow-hidden">
              {pct > 0 || done ? (
                <div
                  className={`h-full rounded-full transition-[width] duration-700 ${done ? "bg-success" : "bg-accent"}`}
                  style={{ width: `${done ? 100 : pct}%` }}
                />
              ) : (
                <div className="h-full w-1/3 rounded-full bg-accent/70 restore-indeterminate" />
              )}
            </div>
          </div>
        )}

        <div className="px-5 py-3 border-t border-border flex items-center justify-end gap-2">
          {done ? (
            <button
              onClick={onClose}
              autoFocus
              className="h-8 px-4 rounded-md text-xs font-medium bg-accent text-on-accent hover:bg-accent-hover cursor-pointer"
            >
              Close
            </button>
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
                disabled={!options}
                className="h-8 px-4 rounded-md text-xs font-medium bg-accent text-on-accent hover:bg-accent-hover disabled:opacity-50 cursor-pointer"
              >
                Restore
              </button>
            </>
          )}
        </div>
      </div>

      {browserOpen && info && (
        <ServerFileBrowser
          connectionId={connectionId}
          info={info}
          initialPath={path}
          recentFiles={recentFiles}
          onSelect={(p) => {
            setBrowserOpen(false);
            setPath(p);
            readBackup(p);
          }}
          onClose={() => setBrowserOpen(false)}
        />
      )}
    </div>
  );
});
