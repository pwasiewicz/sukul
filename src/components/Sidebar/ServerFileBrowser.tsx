import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DirListing, FsEntry, RestoreServerInfo } from "../../types/database";
import { restoreListDir } from "../../api/tauri";
import { formatError, normalizeError } from "../../utils/errors";
import {
  baseName,
  dirName,
  extension,
  formatBytes,
  joinPath,
  normalizePath,
  parentPath,
  pathSegments,
  samePath,
} from "../../utils/serverPath";
import {
  AlertIcon,
  ArchiveIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  BackupFileIcon,
  ChevronRightIcon,
  ClockIcon,
  CloseIcon,
  DatabaseIcon,
  FileIcon,
  FolderIcon,
  HardDriveIcon,
  ListIcon,
  RefreshIcon,
  SearchIcon,
  ServerIcon,
} from "../ui/Icons";

interface ServerFileBrowserProps {
  connectionId: string;
  info: RestoreServerInfo;
  /** Plik albo katalog, od ktorego zaczynamy (np. biezaca wartosc pola). */
  initialPath?: string;
  recentFiles: string[];
  onSelect: (path: string) => void;
  onClose: () => void;
}

type SortKey = "name" | "modified" | "size";

/** Stala wysokosc wiersza — lista jest wirtualizowana (katalog moze miec tysiace plikow). */
const ROW_H = 30;
const OVERSCAN = 8;
const FILTER_DEBOUNCE_MS = 120;
const ROW_GRID = "grid grid-cols-[minmax(0,1fr)_170px_86px] gap-3 items-center";

const BACKUP_EXTENSIONS = new Set([".bak", ".bck", ".backup"]);
const isBackup = (e: FsEntry) => !e.is_dir && BACKUP_EXTENSIONS.has(extension(e.name));

const dateFmt = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

/** "Today 10:22" / "Yesterday 10:22" / "17 Dec 2026, 10:22" (czas serwera). */
function formatModified(value: string | null): string {
  if (!value) return "";
  const d = new Date(value.replace(" ", "T"));
  if (Number.isNaN(d.getTime())) return value;
  const today = new Date();
  const startOfDay = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOfDay(today) - startOfDay(d)) / 86_400_000);
  const time = timeFmt.format(d);
  if (days === 0) return `Today ${time}`;
  if (days === 1) return `Yesterday ${time}`;
  return `${dateFmt.format(d)}, ${time}`;
}

interface FileRowProps {
  entry: FsEntry;
  index: number;
  isSelected: boolean;
}

/** Wiersz listy; zdarzenia przez delegacje na kontenerze (`data-i`), wiec memo dziala. */
const FileRow = memo(function FileRow({ entry: e, index, isSelected }: FileRowProps) {
  const backup = isBackup(e);
  return (
    <div
      data-i={index}
      style={{ height: ROW_H }}
      className={`${ROW_GRID} px-2.5 rounded-md cursor-default select-none
        ${isSelected ? "bg-accent/15 ring-1 ring-inset ring-accent/40" : "hover:bg-text-primary/5"}`}
    >
      <span className="flex items-center gap-2.5 min-w-0">
        {e.is_dir ? (
          <FolderIcon size={16} className="shrink-0 text-warning" fill="currentColor" fillOpacity={0.22} />
        ) : backup ? (
          <BackupFileIcon size={16} className="shrink-0 text-accent" />
        ) : (
          <FileIcon size={16} className="shrink-0 text-text-muted" />
        )}
        <span
          className={`truncate text-[12.5px] ${
            backup ? "text-text-primary font-medium" : e.is_dir ? "text-text-primary" : "text-text-secondary"
          }`}
          title={e.name}
        >
          {e.name}
        </span>
      </span>
      <span className="text-[11.5px] text-text-muted tabular-nums truncate">{formatModified(e.modified)}</span>
      <span className="text-[11.5px] text-text-muted tabular-nums text-right">{e.is_dir ? "" : formatBytes(e.size)}</span>
    </div>
  );
});

interface Place {
  key: string;
  label: string;
  path: string;
  hint?: string;
  icon: React.ReactNode;
}

export const ServerFileBrowser = memo(function ServerFileBrowser({
  connectionId,
  info,
  initialPath,
  recentFiles,
  onSelect,
  onClose,
}: ServerFileBrowserProps) {
  const sep = info.separator;

  const startDir = useMemo(() => {
    const p = initialPath?.trim();
    if (p) return normalizePath(BACKUP_EXTENSIONS.has(extension(p)) ? dirName(p) : p, sep);
    const recent = recentFiles[0] ? dirName(recentFiles[0]) : null;
    return normalizePath(recent || info.default_backup_dir || info.roots[0]?.path || sep, sep);
  }, [initialPath, recentFiles, info, sep]);

  const [dir, setDir] = useState(startDir);
  const [back, setBack] = useState<string[]>([]);
  const [forward, setForward] = useState<string[]>([]);
  const [listing, setListing] = useState<DirListing | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(() =>
    initialPath && BACKUP_EXTENSIONS.has(extension(initialPath)) ? baseName(initialPath) : null
  );
  const [filePath, setFilePath] = useState(initialPath?.trim() ?? "");
  const [filterInput, setFilterInput] = useState("");
  const [filter, setFilter] = useState("");
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(400);
  const [showAll, setShowAll] = useState(false);
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "name", dir: 1 });
  const [editingPath, setEditingPath] = useState(false);
  const [pathDraft, setPathDraft] = useState("");

  const requestRef = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const crumbsRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);

  const load = useCallback(
    async (path: string, allFiles: boolean) => {
      const req = ++requestRef.current;
      setLoading(true);
      setError(null);
      try {
        const result = await restoreListDir(connectionId, path, allFiles);
        if (req !== requestRef.current) return;
        setListing(result);
      } catch (e) {
        if (req !== requestRef.current) return;
        setListing(null);
        setError(formatError(normalizeError(e, "Failed to read folder")));
      } finally {
        if (req === requestRef.current) setLoading(false);
      }
    },
    [connectionId]
  );

  // "Show all files" filtruje na serwerze — przelaczenie = nowe zapytanie
  useEffect(() => {
    load(dir, showAll);
  }, [dir, showAll, load]);

  const reload = useCallback(() => load(dir, showAll), [load, dir, showAll]);

  // Filtr z opoznieniem: przy tysiacach wpisow kazdy znak nie sortuje listy od nowa
  useEffect(() => {
    const t = setTimeout(() => setFilter(filterInput), FILTER_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [filterInput]);

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewH(el.clientHeight));
    ro.observe(el);
    setViewH(el.clientHeight);
    return () => ro.disconnect();
  }, []);

  // Najglebszy segment sciezki zawsze widoczny
  useLayoutEffect(() => {
    const el = crumbsRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [dir, editingPath]);

  const navigate = useCallback(
    (path: string, mode: "push" | "back" | "forward" = "push") => {
      const target = normalizePath(path, sep);
      if (!target || samePath(target, dir, sep)) {
        if (target) load(target, showAll);
        return;
      }
      if (mode === "push") {
        setBack((b) => [...b, dir]);
        setForward([]);
      } else if (mode === "back") {
        setForward((f) => [dir, ...f]);
        setBack((b) => b.slice(0, -1));
      } else {
        setBack((b) => [...b, dir]);
        setForward((f) => f.slice(1));
      }
      setDir(target);
      setSelected(null);
      setFilterInput("");
      setFilter("");
      if (listRef.current) listRef.current.scrollTop = 0;
      setScrollTop(0);
    },
    [dir, sep, load, showAll]
  );

  const goBack = () => back.length && navigate(back[back.length - 1], "back");
  const goForward = () => forward.length && navigate(forward[0], "forward");
  const up = parentPath(dir, sep);
  const goUp = () => up && navigate(up);

  const entries = useMemo(() => {
    const all = listing?.entries ?? [];
    const q = filter.trim().toLowerCase();
    const visible = q ? all.filter((e) => e.name.toLowerCase().includes(q)) : all.slice();
    const cmp = (a: FsEntry, b: FsEntry) => {
      if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
      let r = 0;
      if (sort.key === "size") r = (a.size ?? 0) - (b.size ?? 0);
      else if (sort.key === "modified") r = (a.modified ?? "").localeCompare(b.modified ?? "");
      if (r === 0) r = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
      return r * sort.dir;
    };
    return visible.sort(cmp);
  }, [listing, filter, sort]);

  const counts = useMemo(() => {
    const all = listing?.entries ?? [];
    return {
      dirs: listing?.dir_count ?? 0,
      backups: all.filter(isBackup).length,
      hiddenFiles: listing?.hidden_files ?? 0,
    };
  }, [listing]);

  const selectEntry = useCallback(
    (entry: FsEntry) => {
      setSelected(entry.name);
      if (!entry.is_dir) setFilePath(joinPath(dir, entry.name, sep));
    },
    [dir, sep]
  );

  const activate = useCallback(
    (entry: FsEntry) => {
      if (entry.is_dir) navigate(joinPath(dir, entry.name, sep));
      else onSelect(joinPath(dir, entry.name, sep));
    },
    [dir, sep, navigate, onSelect]
  );

  const selectedEntry = entries.find((e) => e.name === selected) ?? null;

  const confirm = () => {
    if (selectedEntry?.is_dir) return activate(selectedEntry);
    const p = filePath.trim();
    if (p) onSelect(p);
  };

  const selectedIndex = selected == null ? -1 : entries.findIndex((x) => x.name === selected);

  // Zaznaczony wiersz zawsze w polu widzenia (wiersz moze nie byc wyrenderowany — liczymy z indeksu)
  useEffect(() => {
    const el = listRef.current;
    if (!el || selectedIndex < 0) return;
    const top = selectedIndex * ROW_H;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + ROW_H > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW_H - el.clientHeight;
  }, [selectedIndex]);

  const startRow = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  const endRow = Math.min(entries.length, Math.ceil((scrollTop + viewH) / ROW_H) + OVERSCAN);

  const rowFromEvent = (e: React.MouseEvent) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-i]");
    return el ? entries[Number(el.dataset.i)] : undefined;
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (editingPath) setEditingPath(false);
        else onClose();
        e.preventDefault();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "l") {
        e.preventDefault();
        setPathDraft(dir);
        setEditingPath(true);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        filterRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, editingPath, dir]);

  const onListKey = (e: React.KeyboardEvent) => {
    const idx = selectedIndex;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (e.altKey && e.key === "ArrowUp") return goUp();
      const next = Math.max(0, Math.min(entries.length - 1, idx + (e.key === "ArrowDown" ? 1 : -1)));
      if (entries[next]) selectEntry(entries[next]);
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      const target = e.key === "Home" ? entries[0] : entries[entries.length - 1];
      if (target) selectEntry(target);
    } else if (e.key === "Enter" && selectedEntry) {
      e.preventDefault();
      activate(selectedEntry);
    } else if (e.key === "Backspace") {
      e.preventDefault();
      goUp();
    } else if (e.altKey && e.key === "ArrowLeft") {
      e.preventDefault();
      goBack();
    } else if (e.altKey && e.key === "ArrowRight") {
      e.preventDefault();
      goForward();
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Type-ahead: pierwszy wpis zaczynajacy sie od litery (kolejne wcisniecia - nastepny)
      const ch = e.key.toLowerCase();
      const order = [...entries.slice(idx + 1), ...entries.slice(0, idx + 1)];
      const hit = order.find((x) => x.name.toLowerCase().startsWith(ch));
      if (hit) selectEntry(hit);
    }
  };

  const places = useMemo(() => {
    const out: Place[] = [];
    const add = (key: string, label: string, path: string | null, icon: React.ReactNode) => {
      if (!path || out.some((p) => samePath(p.path, path, sep))) return;
      out.push({ key, label, path, icon, hint: path });
    };
    add("backup", "Backups", info.default_backup_dir, <ArchiveIcon size={15} />);
    add("data", "Data files", info.default_data_dir, <DatabaseIcon size={15} />);
    add("log", "Log files", info.default_log_dir, <ListIcon size={15} />);
    return out;
  }, [info, sep]);

  const recentDirs = useMemo(() => {
    const out: string[] = [];
    for (const f of recentFiles) {
      const d = dirName(f);
      if (d && !out.some((x) => samePath(x, d, sep))) out.push(d);
      if (out.length >= 5) break;
    }
    return out;
  }, [recentFiles, sep]);

  const toggleSort = (key: SortKey) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: key === "name" ? 1 : -1 }));

  const sidebarItem = (key: string, active: boolean, icon: React.ReactNode, label: string, sub: string | undefined, path: string) => (
    <button
      key={key}
      onClick={() => navigate(path)}
      title={path}
      className={`w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-left cursor-pointer transition-colors
        ${active ? "bg-accent/15 text-text-primary" : "text-text-secondary hover:bg-text-primary/5 hover:text-text-primary"}`}
    >
      <span className={`shrink-0 ${active ? "text-accent" : "text-text-muted"}`}>{icon}</span>
      <span className="flex flex-col min-w-0">
        <span className="text-[12px] truncate">{label}</span>
        {sub && <span className="text-[10.5px] text-text-muted truncate">{sub}</span>}
      </span>
    </button>
  );

  const sectionTitle = (text: string) => (
    <div className="px-2.5 pt-3 pb-1 text-[10px] font-semibold uppercase tracking-wider text-text-muted">{text}</div>
  );

  const sortHeader = (key: SortKey, label: string, align = "text-left") => (
    <button
      onClick={() => toggleSort(key)}
      className={`flex items-center gap-1 ${align === "text-right" ? "justify-end" : ""} hover:text-text-primary cursor-pointer`}
    >
      {label}
      {sort.key === key && (
        <ChevronRightIcon size={11} className={`transition-transform ${sort.dir === 1 ? "-rotate-90" : "rotate-90"}`} />
      )}
    </button>
  );

  const segments = pathSegments(dir, sep);

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 backdrop-blur-[1px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="fs-browser-title"
        className="bg-bg-secondary border border-border rounded-xl shadow-2xl w-[min(900px,94vw)] h-[min(620px,88vh)] flex flex-col overflow-hidden"
      >
        {/* Naglowek */}
        <div className="flex items-center gap-3 px-4 py-3 border-b border-border">
          <div className="w-8 h-8 rounded-lg bg-accent/15 text-accent flex items-center justify-center shrink-0">
            <BackupFileIcon size={17} />
          </div>
          <div className="flex flex-col min-w-0">
            <h2 id="fs-browser-title" className="text-text-primary text-sm font-semibold leading-tight">
              Select backup file
            </h2>
            <span className="text-[11px] text-text-muted flex items-center gap-1 truncate">
              <ServerIcon size={11} className="shrink-0" />
              Files on the SQL Server host
              {info.machine_name && <span className="text-text-secondary font-medium">{info.machine_name}</span>}
              — not on this computer
            </span>
          </div>
          <button onClick={onClose} className="tool-btn ml-auto" title="Close (Esc)">
            <CloseIcon size={14} />
          </button>
        </div>

        {/* Pasek nawigacji */}
        <div className="flex items-center gap-1.5 px-3 py-2 border-b border-border">
          <button onClick={goBack} disabled={!back.length} className="tool-btn" title="Back (Alt+Left)">
            <ArrowLeftIcon size={15} />
          </button>
          <button onClick={goForward} disabled={!forward.length} className="tool-btn" title="Forward (Alt+Right)">
            <ArrowRightIcon size={15} />
          </button>
          <button onClick={goUp} disabled={!up} className="tool-btn" title="Up (Backspace)">
            <ArrowUpIcon size={15} />
          </button>

          {editingPath ? (
            <input
              autoFocus
              value={pathDraft}
              onChange={(e) => setPathDraft(e.target.value)}
              onBlur={() => setEditingPath(false)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  const v = pathDraft.trim();
                  setEditingPath(false);
                  if (!v) return;
                  // Wklejona sciezka do pliku .bak: otwieramy katalog i zaznaczamy plik
                  if (BACKUP_EXTENSIONS.has(extension(v))) {
                    navigate(dirName(v) || v);
                    setSelected(baseName(v));
                    setFilePath(v);
                  } else navigate(v);
                }
                e.stopPropagation();
              }}
              spellCheck={false}
              className="flex-1 min-w-0 h-8 px-2.5 rounded-md bg-bg-app border border-accent outline-none text-[12px] font-mono text-text-primary"
            />
          ) : (
            <div
              ref={crumbsRef}
              onClick={(e) => {
                if (e.target === e.currentTarget) {
                  setPathDraft(dir);
                  setEditingPath(true);
                }
              }}
              title="Click to type a path (Ctrl+L)"
              className="flex-1 min-w-0 h-8 px-1 rounded-md bg-bg-app border border-border hover:border-text-muted/50 flex items-center overflow-x-auto overflow-y-hidden cursor-text [scrollbar-width:none]"
            >
              {segments.map((s, i) => (
                <span key={s.path} className="flex items-center shrink-0">
                  {i > 0 && <ChevronRightIcon size={12} className="text-text-muted mx-0.5" />}
                  <button
                    onClick={() => navigate(s.path)}
                    className={`px-1.5 h-6 rounded text-[12px] cursor-pointer whitespace-nowrap
                      ${i === segments.length - 1 ? "text-text-primary font-medium" : "text-text-secondary hover:text-text-primary"}
                      hover:bg-text-primary/8`}
                  >
                    {i === 0 && s.label.endsWith(":") ? (
                      <span className="flex items-center gap-1.5">
                        <HardDriveIcon size={13} className="text-text-muted" />
                        {s.label}
                      </span>
                    ) : (
                      s.label
                    )}
                  </button>
                </span>
              ))}
            </div>
          )}

          <button onClick={reload} className="tool-btn" title="Refresh">
            <RefreshIcon size={14} className={loading ? "animate-spin" : ""} />
          </button>

          <div className="flex items-center gap-1.5 h-8 w-48 px-2 rounded-md bg-bg-app border border-border focus-within:border-accent">
            <SearchIcon size={13} className="text-text-muted shrink-0" />
            <input
              ref={filterRef}
              value={filterInput}
              onChange={(e) => setFilterInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  if (entries[0]) selectEntry(entries[0]);
                  listRef.current?.focus();
                } else if (e.key === "Escape" && filterInput) {
                  e.stopPropagation();
                  setFilterInput("");
                  setFilter("");
                }
              }}
              placeholder="Filter (Ctrl+F)"
              spellCheck={false}
              className="flex-1 min-w-0 bg-transparent outline-none text-[12px] text-text-primary placeholder:text-text-muted"
            />
          </div>
        </div>

        <div className="flex flex-1 min-h-0">
          {/* Panel boczny */}
          <div className="w-[196px] shrink-0 border-r border-border overflow-y-auto px-1.5 pb-2 bg-bg-app/30">
            {places.length > 0 && (
              <>
                {sectionTitle("Server folders")}
                {places.map((p) => sidebarItem(p.key, samePath(p.path, dir, sep), p.icon, p.label, p.hint, p.path))}
              </>
            )}
            {info.roots.length > 0 && (
              <>
                {sectionTitle(sep === "/" ? "File system" : "Drives")}
                {info.roots.map((r) =>
                  sidebarItem(
                    r.path,
                    samePath(r.path, dir, sep),
                    <HardDriveIcon size={15} />,
                    r.path === "/" ? "/ (root)" : r.path.replace(/\\$/, ""),
                    r.free_mb != null ? `${formatBytes(r.free_mb * 1024 * 1024)} free` : undefined,
                    r.path
                  )
                )}
              </>
            )}
            {recentDirs.length > 0 && (
              <>
                {sectionTitle("Recent")}
                {recentDirs.map((d) =>
                  sidebarItem(`recent-${d}`, samePath(d, dir, sep), <ClockIcon size={15} />, baseName(d) || d, d, d)
                )}
              </>
            )}
          </div>

          {/* Lista plikow */}
          <div className="flex-1 min-w-0 flex flex-col">
            <div className={`${ROW_GRID} px-4 h-8 border-b border-border text-[11px] text-text-muted select-none shrink-0`}>
              {sortHeader("name", "Name")}
              {listing?.detailed ? sortHeader("modified", "Modified") : <span />}
              {listing?.detailed ? (
                <span className="flex justify-end">{sortHeader("size", "Size", "text-right")}</span>
              ) : (
                <span />
              )}
            </div>

            <div
              ref={listRef}
              tabIndex={0}
              onKeyDown={onListKey}
              onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
              onClick={(e) => {
                const entry = rowFromEvent(e);
                if (entry) selectEntry(entry);
              }}
              onDoubleClick={(e) => {
                const entry = rowFromEvent(e);
                if (entry) activate(entry);
              }}
              className="flex-1 overflow-y-auto px-1.5 outline-none"
            >
              {loading && !listing ? (
                <div className="flex flex-col gap-1 p-1">
                  {Array.from({ length: 9 }, (_, i) => (
                    <div key={i} className="flex items-center gap-3 h-[30px] px-2.5 animate-pulse">
                      <div className="w-4 h-4 rounded bg-text-primary/10" />
                      <div className="h-2.5 rounded bg-text-primary/10" style={{ width: `${30 + ((i * 37) % 45)}%` }} />
                    </div>
                  ))}
                </div>
              ) : error ? (
                <div className="h-full flex flex-col items-center justify-center gap-3 px-10 text-center">
                  <div className="w-11 h-11 rounded-full bg-error/10 text-error flex items-center justify-center">
                    <AlertIcon size={20} />
                  </div>
                  <div className="text-[13px] text-text-primary font-medium">Can't open this folder</div>
                  <div className="text-[11px] text-error/90 font-mono bg-error/5 border border-error/20 rounded-md px-3 py-2 max-w-[520px] break-words select-text">
                    {error}
                  </div>
                  <div className="text-[11px] text-text-muted max-w-[440px] leading-relaxed">
                    The folder may not exist on the server, or your login can't list files there (needs VIEW SERVER
                    STATE or sysadmin). You can still type the full path to the backup file below.
                  </div>
                  <div className="flex gap-2">
                    <button onClick={reload} className="tool-btn h-7 px-3 text-xs border border-border">
                      Retry
                    </button>
                    {up && (
                      <button onClick={goUp} className="tool-btn h-7 px-3 text-xs border border-border">
                        Go up
                      </button>
                    )}
                  </div>
                </div>
              ) : entries.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center gap-2 text-center px-8">
                  <FolderIcon size={34} className="text-text-muted/60" fill="currentColor" fillOpacity={0.08} />
                  <div className="text-[13px] text-text-secondary">
                    {filter ? `Nothing matches "${filter}"` : "No backup files in this folder"}
                  </div>
                  {!showAll && counts.hiddenFiles > 0 && !filter && (
                    <button onClick={() => setShowAll(true)} className="text-[12px] text-accent hover:underline cursor-pointer">
                      Show {counts.hiddenFiles} other file{counts.hiddenFiles === 1 ? "" : "s"}
                    </button>
                  )}
                </div>
              ) : (
                <div
                  className={`relative transition-opacity ${loading ? "opacity-50" : ""}`}
                  style={{ height: entries.length * ROW_H }}
                >
                  <div className="absolute inset-x-0" style={{ top: startRow * ROW_H }}>
                    {entries.slice(startRow, endRow).map((e, i) => (
                      <FileRow
                        key={(e.is_dir ? "d:" : "f:") + e.name}
                        entry={e}
                        index={startRow + i}
                        isSelected={startRow + i === selectedIndex}
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Pasek statusu listy */}
            <div className="flex items-center gap-3 px-4 h-8 border-t border-border text-[11px] text-text-muted shrink-0">
              {listing && (
                <span>
                  {counts.dirs} folder{counts.dirs === 1 ? "" : "s"} · {counts.backups} backup file
                  {counts.backups === 1 ? "" : "s"}
                  {listing.details_unavailable === "subfolders" &&
                    counts.backups > 0 &&
                    " · sizes and dates are shown in folders without subfolders"}
                  {listing.details_unavailable === "permissions" &&
                    " · sizes and dates unavailable (needs VIEW SERVER STATE)"}
                  {listing.truncated && " · list truncated"}
                </span>
              )}
              <label className="ml-auto flex items-center gap-1.5 cursor-pointer hover:text-text-secondary">
                <input
                  type="checkbox"
                  checked={showAll}
                  onChange={(e) => setShowAll(e.target.checked)}
                  className="accent-[var(--color-accent)]"
                />
                Show all files
              </label>
            </div>
          </div>
        </div>

        {/* Stopka: wybrana sciezka */}
        <div className="flex items-center gap-3 px-4 py-3 border-t border-border bg-bg-app/30">
          <span className="text-[11px] text-text-muted shrink-0">File</span>
          <input
            value={filePath}
            onChange={(e) => setFilePath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && filePath.trim()) onSelect(filePath.trim());
            }}
            placeholder={sep === "/" ? "/var/opt/mssql/backup/db.bak" : "D:\\Backup\\db.bak  or  \\\\server\\share\\db.bak"}
            spellCheck={false}
            className="flex-1 min-w-0 h-8 px-2.5 rounded-md bg-bg-app border border-border focus:border-accent outline-none text-[12px] font-mono text-text-primary placeholder:text-text-muted/60"
          />
          <button onClick={onClose} className="tool-btn h-8 px-3.5 text-xs">
            Cancel
          </button>
          <button
            onClick={confirm}
            disabled={!selectedEntry?.is_dir && !filePath.trim()}
            className="h-8 px-4 rounded-md text-xs font-medium bg-accent text-on-accent hover:bg-accent-hover disabled:opacity-50 cursor-pointer"
          >
            {selectedEntry?.is_dir ? "Open folder" : "Select"}
          </button>
        </div>
      </div>
    </div>
  );
});
