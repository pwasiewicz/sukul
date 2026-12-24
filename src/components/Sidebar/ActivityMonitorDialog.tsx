import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import type {
  ActivitySnapshot,
  DatabaseEngine,
  EndSessionMode,
  ServerSession,
  SessionState,
} from "../../types/database";
import { endServerSession, serverActivity } from "../../api/tauri";
import { formatError, normalizeError } from "../../utils/errors";
import {
  type ActivityPrefs,
  type ActivityScope,
  analyzeBlocking,
  type BlockingInfo,
  countByScope,
  filterSessions,
  formatAge,
  formatCount,
  loadActivityPrefs,
  oneLine,
  REFRESH_INTERVALS,
  saveActivityPrefs,
  sessionKey,
  type SortKey,
  type SortSpec,
  sortSessions,
} from "../../utils/activity";
import { useToast } from "../ToastHost";
import { ActivityIcon, AlertIcon, CloseIcon, RefreshIcon, SearchIcon } from "../ui/Icons";
import { EngineBadge, engineName } from "../ui/EngineBadge";

interface ActivityMonitorDialogProps {
  connectionId: string;
  workspaceId: string;
  engine: DatabaseEngine | undefined;
  serverLabel: string;
  isProduction: boolean;
  /** Zapytanie sesji w nowej karcie edytora. */
  onOpenScript: (sql: string, workspaceId: string, database?: string) => void;
  onClose: () => void;
}

/** Aktywna sesja trwajaca dluzej = ostrzezenie / alarm w kolumnie czasu. */
const SLOW_QUERY_MS = 30_000;
const VERY_SLOW_QUERY_MS = 5 * 60_000;
/** Bezczynna transakcja dluzej = ostrzezenie (trzyma blokady, blokuje VACUUM). */
const LONG_IDLE_TX_MS = 60_000;

const SCOPES: { scope: ActivityScope; label: string }[] = [
  { scope: "all", label: "All" },
  { scope: "active", label: "Active" },
  { scope: "transaction", label: "In transaction" },
  { scope: "blocking", label: "Blocking" },
];

const STATE_DOT: Record<SessionState, string> = {
  active: "bg-success",
  idle: "bg-text-muted/50",
  idle_in_transaction: "bg-warning",
  aborted_transaction: "bg-error",
  background: "border border-text-muted/70",
  other: "bg-text-muted/30",
};

interface Column {
  key: SortKey;
  label: string;
  width?: number;
  /** Liczby: pierwsze klikniecie sortuje malejaco. */
  numeric?: boolean;
  title?: string;
}

function columnsFor(showResources: boolean): Column[] {
  return [
    { key: "id", label: "ID", width: 92, numeric: true },
    { key: "state", label: "State", width: 150 },
    { key: "state_ms", label: "Time", width: 78, numeric: true, title: "Running query: its duration. Idle: time since the last query." },
    { key: "transaction_ms", label: "Transaction", width: 88, numeric: true, title: "Age of the open transaction" },
    { key: "blocked_by", label: "Blocking", width: 110, numeric: true, title: "Waits for / blocks other sessions" },
    { key: "user", label: "User", width: 110 },
    { key: "database", label: "Database", width: 120 },
    { key: "application", label: "Application", width: 150 },
    { key: "client", label: "Client", width: 140 },
    { key: "wait", label: "Wait", width: 170 },
    ...(showResources
      ? [
          { key: "cpu_ms" as const, label: "CPU", width: 70, numeric: true, title: "CPU time of the session (ms)" },
          { key: "reads" as const, label: "Reads", width: 74, numeric: true, title: "Logical reads (pages)" },
        ]
      : []),
    { key: "query", label: "Query" },
  ];
}

function timeClass(s: ServerSession): string {
  if (s.state !== "active" || s.state_ms == null) return "text-text-secondary";
  if (s.state_ms >= VERY_SLOW_QUERY_MS) return "text-error font-medium";
  if (s.state_ms >= SLOW_QUERY_MS) return "text-warning";
  return "text-text-secondary";
}

function txClass(s: ServerSession): string {
  if (s.transaction_ms == null) return "text-text-secondary";
  const idle = s.state === "idle_in_transaction" || s.state === "aborted_transaction";
  return idle && s.transaction_ms >= LONG_IDLE_TX_MS ? "text-warning" : "text-text-secondary";
}

function OriginBadge({ origin }: { origin: ServerSession["origin"] }) {
  if (origin === "other") return null;
  return origin === "tab" ? (
    <span className="px-1 rounded text-[9.5px] font-semibold uppercase tracking-wide bg-accent/20 text-accent" title="A session of one of your editor tabs">
      tab
    </span>
  ) : (
    <span className="px-1 rounded text-[9.5px] font-semibold uppercase tracking-wide bg-text-muted/20 text-text-muted" title="The monitor's own connection">
      monitor
    </span>
  );
}

function BlockingCell({ s, info }: { s: ServerSession; info: BlockingInfo | undefined }) {
  return (
    <span className="flex items-center gap-1 min-w-0">
      {info && (
        <span
          className={`px-1 rounded text-[10px] font-semibold shrink-0 ${info.head ? "bg-error/20 text-error" : "bg-warning/20 text-warning"}`}
          title={`Blocks ${info.blockedTotal} session(s): ${info.blocks.join(", ")}${info.blockedTotal > info.blocks.length ? " and others behind them" : ""}`}
        >
          ▲ {info.blockedTotal}
        </span>
      )}
      {s.blocked_by.length > 0 && (
        <span className="text-warning truncate" title={`Waits for session ${s.blocked_by.join(", ")}`}>
          ← {s.blocked_by.join(", ")}
        </span>
      )}
    </span>
  );
}

const SessionRow = memo(function SessionRow({
  s,
  info,
  selected,
  showResources,
  onSelect,
  onOpen,
}: {
  s: ServerSession;
  info: BlockingInfo | undefined;
  selected: boolean;
  showResources: boolean;
  onSelect: (key: string) => void;
  onOpen: (s: ServerSession) => void;
}) {
  const key = sessionKey(s);
  const tint = selected
    ? "bg-accent/20"
    : info?.head
      ? "bg-error/10 hover:bg-error/15"
      : s.blocked_by.length > 0
        ? "bg-warning/8 hover:bg-warning/12"
        : "hover:bg-text-primary/5";
  const muted = s.state === "background" || s.origin === "monitor";
  return (
    <tr
      data-key={key}
      onMouseDown={() => onSelect(key)}
      onDoubleClick={() => onOpen(s)}
      className={`h-[26px] cursor-default ${tint} ${muted ? "text-text-muted" : "text-text-primary"}`}
    >
      <td className="pl-3 pr-2 truncate tabular-nums">
        <span className="flex items-center gap-1.5">
          <span className={`w-2 h-2 rounded-full shrink-0 ${STATE_DOT[s.state]}`} />
          <span>{s.id}</span>
          <OriginBadge origin={s.origin} />
        </span>
      </td>
      <td className="px-2 truncate" title={s.state_label}>
        {s.state_label}
      </td>
      <td className={`px-2 truncate tabular-nums text-right ${timeClass(s)}`}>{formatAge(s.state_ms)}</td>
      <td className={`px-2 truncate tabular-nums text-right ${txClass(s)}`}>{formatAge(s.transaction_ms)}</td>
      <td className="px-2">
        <BlockingCell s={s} info={info} />
      </td>
      <td className="px-2 truncate" title={s.user ?? ""}>
        {s.user}
      </td>
      <td className="px-2 truncate" title={s.database ?? ""}>
        {s.database}
      </td>
      <td className="px-2 truncate" title={s.application ?? ""}>
        {s.application}
      </td>
      <td className="px-2 truncate text-text-secondary" title={s.client ?? ""}>
        {s.client}
      </td>
      <td className={`px-2 truncate ${s.blocked_by.length > 0 ? "text-warning" : "text-text-secondary"}`} title={s.wait ?? ""}>
        {s.wait}
      </td>
      {showResources && (
        <>
          <td className="px-2 truncate tabular-nums text-right text-text-secondary">{formatCount(s.cpu_ms)}</td>
          <td className="px-2 truncate tabular-nums text-right text-text-secondary">{formatCount(s.reads)}</td>
        </>
      )}
      <td className="px-2 pr-3 truncate font-mono text-[11px] text-text-secondary">{oneLine(s.query)}</td>
    </tr>
  );
});

const SessionTable = memo(function SessionTable({
  sessions,
  blocking,
  selectedKey,
  sort,
  showResources,
  onSort,
  onSelect,
  onOpen,
}: {
  sessions: ServerSession[];
  blocking: Map<number, BlockingInfo>;
  selectedKey: string | null;
  sort: SortSpec;
  showResources: boolean;
  onSort: (col: Column) => void;
  onSelect: (key: string) => void;
  onOpen: (s: ServerSession) => void;
}) {
  const columns = useMemo(() => columnsFor(showResources), [showResources]);
  const minWidth = columns.reduce((sum, c) => sum + (c.width ?? 320), 0);
  return (
    <table className="table-fixed w-full border-separate border-spacing-0 text-[11.5px]" style={{ minWidth }}>
      <colgroup>
        {columns.map((c) => (
          <col key={c.key} style={c.width ? { width: c.width } : undefined} />
        ))}
      </colgroup>
      <thead className="sticky top-0 z-[1] bg-bg-secondary">
        <tr className="h-7">
          {columns.map((c, i) => {
            const active = sort.key === c.key;
            return (
              <th
                key={c.key}
                onClick={() => onSort(c)}
                title={c.title}
                className={`${i === 0 ? "pl-3" : "px-2"} text-left font-medium text-text-muted border-b border-border cursor-pointer select-none hover:text-text-primary truncate ${c.numeric && c.key !== "id" ? "text-right" : ""}`}
              >
                {c.label}
                {active && <span className="text-accent ml-0.5">{sort.desc ? "↓" : "↑"}</span>}
              </th>
            );
          })}
        </tr>
      </thead>
      <tbody>
        {sessions.map((s) => {
          const key = sessionKey(s);
          return (
            <SessionRow
              key={key}
              s={s}
              info={blocking.get(s.id)}
              selected={key === selectedKey}
              showResources={showResources}
              onSelect={onSelect}
              onOpen={onOpen}
            />
          );
        })}
      </tbody>
    </table>
  );
});

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  if (children === null || children === undefined || children === "") return null;
  return (
    <>
      <dt className="text-text-muted">{label}</dt>
      <dd className="text-text-primary min-w-0 break-words select-text">{children}</dd>
    </>
  );
}

function SessionLink({ id, onSelectId }: { id: number; onSelectId: (id: number) => void }) {
  return (
    <button onClick={() => onSelectId(id)} className="text-accent hover:underline cursor-pointer tabular-nums">
      {id}
    </button>
  );
}

const SessionDetails = memo(function SessionDetails({
  session,
  ended,
  info,
  canCancelQuery,
  ending,
  onSelectId,
  onOpen,
  onEnd,
}: {
  session: ServerSession;
  ended: boolean;
  info: BlockingInfo | undefined;
  canCancelQuery: boolean;
  ending: EndSessionMode | null;
  onSelectId: (id: number) => void;
  onOpen: (s: ServerSession) => void;
  onEnd: (s: ServerSession, mode: EndSessionMode) => void;
}) {
  const s = session;
  const own = s.origin === "monitor";
  const [copied, setCopied] = useState(false);
  const copy = () => {
    if (!s.query) return;
    navigator.clipboard.writeText(s.query).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });
  };
  return (
    <div className="h-full flex min-h-0">
      <div className="flex-1 min-w-0 flex flex-col">
        <div className="flex items-center gap-2 px-4 h-10 border-b border-border shrink-0">
          <span className={`w-2 h-2 rounded-full shrink-0 ${STATE_DOT[s.state]}`} />
          <span className="text-[12.5px] font-semibold text-text-primary tabular-nums">Session {s.id}</span>
          <span className="text-[11.5px] text-text-muted truncate">{s.state_label}</span>
          <OriginBadge origin={s.origin} />
          {ended && <span className="text-[11px] text-error">· no longer on the server</span>}
          <div className="ml-auto flex items-center gap-1.5 shrink-0">
            <button onClick={copy} disabled={!s.query} className="tool-btn h-7 px-2.5 text-[11.5px]">
              {copied ? "Copied" : "Copy query"}
            </button>
            <button
              onClick={() => onOpen(s)}
              disabled={!s.query}
              className="tool-btn h-7 px-2.5 text-[11.5px]"
              title="Open the query in a new editor tab (double-click a row)"
            >
              Open in editor
            </button>
            {canCancelQuery && (
              <button
                onClick={() => onEnd(s, "cancel_query")}
                disabled={ended || own || ending !== null || s.state !== "active"}
                className="h-7 px-2.5 rounded-md text-[11.5px] font-medium border border-warning/50 text-warning hover:bg-warning/10 disabled:opacity-40 cursor-pointer disabled:cursor-default"
                title="Cancel the running statement; the session stays connected"
              >
                {ending === "cancel_query" ? "Cancelling…" : "Cancel query"}
              </button>
            )}
            <button
              onClick={() => onEnd(s, "terminate")}
              disabled={ended || own || ending !== null}
              className="h-7 px-2.5 rounded-md text-[11.5px] font-medium border border-error/50 text-error hover:bg-error/10 disabled:opacity-40 cursor-pointer disabled:cursor-default"
              title={own ? "This is the monitor's own connection" : "Close the session; its open transaction is rolled back"}
            >
              {ending === "terminate" ? "Killing…" : "Kill session"}
            </button>
          </div>
        </div>
        {s.query ? (
          <pre className="flex-1 min-h-0 overflow-auto m-0 px-4 py-3 font-mono text-[12px] leading-[1.55] text-text-primary whitespace-pre-wrap break-words select-text">
            {s.query}
          </pre>
        ) : (
          <div className="flex-1 flex items-center justify-center text-[12px] text-text-muted">No query text</div>
        )}
      </div>
      <dl className="w-[290px] shrink-0 border-l border-border overflow-y-auto px-4 py-3 grid grid-cols-[92px_1fr] gap-x-3 gap-y-1.5 content-start text-[11.5px]">
        <Detail label="User">{s.user}</Detail>
        <Detail label="Database">{s.database}</Detail>
        <Detail label="Application">{s.application}</Detail>
        <Detail label="Client">{s.client}</Detail>
        <Detail label={s.state === "active" ? "Running for" : "In state for"}>{formatAge(s.state_ms)}</Detail>
        <Detail label="Transaction">{s.transaction_ms != null ? `open for ${formatAge(s.transaction_ms)}` : null}</Detail>
        <Detail label="Connected">{s.connected_ms != null ? `${formatAge(s.connected_ms)} ago` : null}</Detail>
        <Detail label="Wait">{s.wait}</Detail>
        <Detail label="Waits for">
          {s.blocked_by.length > 0 ? (
            <span className="flex flex-wrap gap-x-1.5">
              {s.blocked_by.map((id) => (
                <SessionLink key={id} id={id} onSelectId={onSelectId} />
              ))}
            </span>
          ) : null}
        </Detail>
        <Detail label="Blocks">
          {info ? (
            <span className="flex flex-wrap gap-x-1.5 items-baseline">
              {info.blocks.map((id) => (
                <SessionLink key={id} id={id} onSelectId={onSelectId} />
              ))}
              {info.blockedTotal > info.blocks.length && (
                <span className="text-text-muted">+{info.blockedTotal - info.blocks.length} further</span>
              )}
            </span>
          ) : null}
        </Detail>
        <Detail label="CPU">{s.cpu_ms != null ? `${formatCount(s.cpu_ms)} ms` : null}</Detail>
        <Detail label="Reads">{formatCount(s.reads)}</Detail>
        <Detail label="Writes">{formatCount(s.writes)}</Detail>
      </dl>
    </div>
  );
});

export const ActivityMonitorDialog = memo(function ActivityMonitorDialog({
  connectionId,
  workspaceId,
  engine,
  serverLabel,
  isProduction,
  onOpenScript,
  onClose,
}: ActivityMonitorDialogProps) {
  const { showToast } = useToast();
  const [prefs, setPrefs] = useState<ActivityPrefs>(loadActivityPrefs);
  const [snapshot, setSnapshot] = useState<ActivitySnapshot | null>(null);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [scope, setScope] = useState<ActivityScope>("all");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<SortSpec>({ key: "priority", desc: false });
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [ending, setEnding] = useState<EndSessionMode | null>(null);
  /** Ostatnio widziana wybrana sesja — po jej zakonczeniu szczegoly zostaja z adnotacja. */
  const lastSelectedRef = useRef<ServerSession | null>(null);
  const inFlightRef = useRef(false);
  const aliveRef = useRef(true);
  const tableRef = useRef<HTMLDivElement>(null);

  useEffect(
    () => () => {
      aliveRef.current = false;
    },
    []
  );

  const refresh = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setLoading(true);
    try {
      const snap = await serverActivity(connectionId);
      if (!aliveRef.current) return;
      setSnapshot(snap);
      setUpdatedAt(new Date());
      setError(null);
    } catch (e) {
      if (aliveRef.current) setError(formatError(normalizeError(e, "Failed to read server activity")));
    } finally {
      inFlightRef.current = false;
      if (aliveRef.current) setLoading(false);
    }
  }, [connectionId]);

  // Pierwszy odczyt, potem co `intervalMs` po zakonczeniu poprzedniego (bez nakladania sie)
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!prefs.intervalMs) return;
    let stopped = false;
    let timer = 0;
    const schedule = () => {
      timer = window.setTimeout(async () => {
        await refresh();
        if (!stopped) schedule();
      }, prefs.intervalMs);
    };
    schedule();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [prefs.intervalMs, refresh]);

  const changePrefs = useCallback((patch: Partial<ActivityPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      saveActivityPrefs(next);
      return next;
    });
  }, []);

  const sessions = useMemo(() => snapshot?.sessions ?? [], [snapshot]);
  const blocking = useMemo(() => analyzeBlocking(sessions), [sessions]);
  const counts = useMemo(() => countByScope(sessions, prefs.showSystem, blocking), [sessions, prefs.showSystem, blocking]);
  const visible = useMemo(
    () => sortSessions(filterSessions(sessions, { scope, text: search, showSystem: prefs.showSystem }, blocking), sort, blocking),
    [sessions, scope, search, prefs.showSystem, blocking, sort]
  );
  const showResources = useMemo(() => sessions.some((s) => s.cpu_ms != null), [sessions]);

  const current = selectedKey ? sessions.find((s) => sessionKey(s) === selectedKey) ?? null : null;
  if (current) lastSelectedRef.current = current;
  const shown = current ?? (selectedKey && lastSelectedRef.current && sessionKey(lastSelectedRef.current) === selectedKey ? lastSelectedRef.current : null);

  // Najwiekszy lancuch blokad — baner nad lista
  const worstHead = useMemo(() => {
    let best: { s: ServerSession; info: BlockingInfo } | null = null;
    for (const s of sessions) {
      const info = blocking.get(s.id);
      if (info?.head && (!best || info.blockedTotal > best.info.blockedTotal)) best = { s, info };
    }
    return best;
  }, [sessions, blocking]);

  const selectKey = useCallback((key: string) => setSelectedKey(key), []);

  const scrollToKey = (key: string) =>
    requestAnimationFrame(() =>
      tableRef.current?.querySelector(`tr[data-key="${CSS.escape(key)}"]`)?.scrollIntoView({ block: "nearest" })
    );

  const selectId = useCallback(
    (id: number) => {
      const target = sessions.find((s) => s.id === id);
      if (!target) {
        showToast(`Session ${id} is not visible (no permission or it has ended)`, "info", 2500);
        return;
      }
      const key = sessionKey(target);
      // Widoczna w filtrze? Inaczej pokaz wszystkie
      if (!visible.some((s) => sessionKey(s) === key)) {
        setScope("all");
        setSearch("");
        if (target.state === "background") changePrefs({ showSystem: true });
      }
      setSelectedKey(key);
      scrollToKey(key);
    },
    [sessions, visible, showToast, changePrefs]
  );

  const openInEditor = useCallback(
    (s: ServerSession) => {
      if (!s.query) return;
      onOpenScript(s.query, workspaceId, s.database ?? undefined);
    },
    [onOpenScript, workspaceId]
  );

  const endSession = useCallback(
    async (s: ServerSession, mode: EndSessionMode) => {
      const who = [s.user, s.database, s.application].filter(Boolean).join(" · ");
      const lines = [
        `Session ${s.id}${who ? ` — ${who}` : ""}`,
        mode === "terminate"
          ? "The connection is closed and its open transaction is rolled back."
          : "The running statement is cancelled; the session stays connected.",
      ];
      if (s.origin === "tab") lines.push("This is a session of one of your own editor tabs.");
      if (isProduction) lines.unshift("This is a PRODUCTION connection.");
      const ok = await ask(lines.join("\n\n"), {
        title: mode === "terminate" ? `Kill session ${s.id}?` : `Cancel the query of session ${s.id}?`,
        kind: "warning",
        okLabel: mode === "terminate" ? "Kill session" : "Cancel query",
        cancelLabel: "Keep running",
      });
      if (!ok || !aliveRef.current) return;
      setEnding(mode);
      try {
        await endServerSession(connectionId, s, mode);
        showToast(mode === "terminate" ? `Session ${s.id} killed` : `Query of session ${s.id} cancelled`, "success", 2500);
      } catch (e) {
        showToast(formatError(normalizeError(e, "Failed to end the session")), "error", 5000);
      } finally {
        if (aliveRef.current) setEnding(null);
      }
      // Stan po operacji (KILL przy duzym ROLLBACK trwa — sesja moze jeszcze byc widoczna)
      void refresh();
    },
    [connectionId, isProduction, refresh, showToast]
  );

  const onSort = useCallback((col: Column) => {
    setSort((prev) => (prev.key === col.key ? { key: col.key, desc: !prev.desc } : { key: col.key, desc: !!col.numeric }));
  }, []);

  // Klawiatura: Esc zamyka, F5 odswieza, strzalki zmieniaja wybrana sesje
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const selectedRef = useRef(selectedKey);
  selectedRef.current = selectedKey;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (ending === null) onClose();
        return;
      }
      if (e.key === "F5") {
        e.preventDefault();
        void refresh();
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      if ((e.target as HTMLElement | null)?.closest("input, select, textarea")) return;
      const list = visibleRef.current;
      if (list.length === 0) return;
      e.preventDefault();
      const idx = list.findIndex((s) => sessionKey(s) === selectedRef.current);
      const next = e.key === "ArrowDown" ? Math.min(idx + 1, list.length - 1) : Math.max(idx - 1, 0);
      const key = sessionKey(list[idx < 0 ? 0 : next]);
      setSelectedKey(key);
      scrollToKey(key);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ending, onClose, refresh]);

  const input =
    "h-7 px-2 rounded-md bg-bg-app border border-border focus:border-accent outline-none text-[12px] text-text-primary";

  return (
    <div
      className="fixed inset-0 z-[55] flex items-center justify-center bg-black/50 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && ending === null) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="activity-title"
        className="bg-bg-secondary border border-border rounded-xl shadow-2xl w-[min(1440px,96vw)] h-[min(900px,92vh)] flex flex-col overflow-hidden"
      >
        <div className="flex items-center gap-3 px-5 py-3 border-b border-border shrink-0">
          <div className="w-8 h-8 rounded-lg bg-accent/15 text-accent flex items-center justify-center shrink-0">
            <ActivityIcon size={17} />
          </div>
          <div className="min-w-0">
            <h2 id="activity-title" className="text-text-primary text-sm font-semibold leading-tight">
              Activity monitor
            </h2>
            <p className="text-[11px] text-text-muted truncate flex items-center gap-1.5">
              <EngineBadge engine={engine} size={12} />
              <span className="text-text-secondary">{serverLabel}</span>
              <span>· {engineName(engine)}</span>
              {isProduction && <span className="text-error font-medium">· production</span>}
            </p>
          </div>
          <div className="ml-auto flex items-center gap-2 shrink-0">
            <span className="text-[11px] text-text-muted tabular-nums" title={error ?? undefined}>
              {error ? (
                <span className="text-error">Refresh failed</span>
              ) : updatedAt ? (
                `Updated ${updatedAt.toLocaleTimeString()}`
              ) : (
                "Loading…"
              )}
            </span>
            <select
              value={prefs.intervalMs}
              onChange={(e) => changePrefs({ intervalMs: Number(e.target.value) })}
              className={input}
              title="Auto refresh"
            >
              {REFRESH_INTERVALS.map((ms) => (
                <option key={ms} value={ms}>
                  {ms === 0 ? "Auto refresh off" : `Every ${ms / 1000} s`}
                </option>
              ))}
            </select>
            <button onClick={() => void refresh()} disabled={loading} className="tool-btn" title="Refresh now (F5)">
              <RefreshIcon size={14} className={loading ? "animate-spin" : undefined} />
            </button>
            <button onClick={onClose} disabled={ending !== null} className="tool-btn" title="Close (Esc)">
              <CloseIcon size={14} />
            </button>
          </div>
        </div>

        <div className="flex items-center gap-1.5 px-5 py-2 border-b border-border shrink-0">
          {SCOPES.map(({ scope: sc, label }) => {
            const alarm = sc === "blocking" && counts.blocking > 0;
            return (
              <button
                key={sc}
                data-active={scope === sc}
                onClick={() => setScope(sc)}
                className={`tool-btn h-7 px-2.5 text-[11.5px] ${alarm && scope !== sc ? "text-error!" : ""}`}
              >
                {label}
                <span
                  className={`min-w-[18px] px-1 rounded-full text-[10px] tabular-nums ${alarm ? "bg-error/20 text-error" : "bg-text-primary/10"}`}
                >
                  {counts[sc]}
                </span>
              </button>
            );
          })}
          <div className="relative ml-3 w-72">
            <SearchIcon size={13} className="absolute left-2 top-1/2 -translate-y-1/2 text-text-muted pointer-events-none" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter: user, database, application, query…"
              spellCheck={false}
              className={`${input} w-full pl-7`}
            />
          </div>
          <label className="ml-auto flex items-center gap-1.5 text-[11.5px] text-text-secondary cursor-pointer select-none">
            <input
              type="checkbox"
              checked={prefs.showSystem}
              onChange={(e) => changePrefs({ showSystem: e.target.checked })}
              className="accent-accent"
            />
            System sessions
          </label>
        </div>

        {(snapshot?.notes.length ?? 0) > 0 && (
          <div className="px-5 py-1.5 text-[11px] text-warning bg-warning/8 border-b border-border shrink-0">
            {snapshot!.notes.join(" ")}
          </div>
        )}
        {error && (
          <div className="flex gap-2 px-5 py-1.5 text-[11.5px] text-error bg-error/10 border-b border-border shrink-0 select-text">
            <AlertIcon size={13} className="shrink-0 mt-px" />
            <span className="truncate" title={error}>
              {snapshot ? `Showing the last good snapshot. ${error}` : error}
            </span>
          </div>
        )}
        {worstHead && (
          <button
            onClick={() => selectId(worstHead.s.id)}
            className="flex items-center gap-2 px-5 py-1.5 text-[11.5px] text-left bg-error/10 border-b border-border text-error hover:bg-error/15 cursor-pointer shrink-0"
          >
            <AlertIcon size={13} className="shrink-0" />
            <span className="truncate">
              Session <b className="tabular-nums">{worstHead.s.id}</b>
              {worstHead.s.user ? ` (${worstHead.s.user}${worstHead.s.application ? `, ${worstHead.s.application}` : ""})` : ""}{" "}
              is blocking {worstHead.info.blockedTotal} session{worstHead.info.blockedTotal === 1 ? "" : "s"}
              {worstHead.s.state !== "active" ? ` while ${worstHead.s.state_label}` : ""}
              {worstHead.s.transaction_ms != null ? ` · transaction open for ${formatAge(worstHead.s.transaction_ms)}` : ""}
            </span>
          </button>
        )}

        <div ref={tableRef} className="flex-1 min-h-0 overflow-auto">
          {snapshot === null ? (
            <div className="h-full flex items-center justify-center text-[12px] text-text-muted">
              {error ? "No data" : "Reading sessions…"}
            </div>
          ) : visible.length === 0 ? (
            <div className="h-full flex items-center justify-center text-[12px] text-text-muted">
              {scope === "blocking" && !search ? "No blocking — nothing waits for a lock" : "No sessions match"}
            </div>
          ) : (
            <SessionTable
              sessions={visible}
              blocking={blocking}
              selectedKey={selectedKey}
              sort={sort}
              showResources={showResources}
              onSort={onSort}
              onSelect={selectKey}
              onOpen={openInEditor}
            />
          )}
        </div>

        <div className="h-[36%] min-h-[170px] border-t border-border shrink-0 bg-bg-primary/40">
          {shown ? (
            <SessionDetails
              session={shown}
              ended={!current}
              info={blocking.get(shown.id)}
              canCancelQuery={snapshot?.can_cancel_query ?? false}
              ending={ending}
              onSelectId={selectId}
              onOpen={openInEditor}
              onEnd={endSession}
            />
          ) : (
            <div className="h-full flex items-center justify-center text-[12px] text-text-muted">
              Select a session to see its query and details
            </div>
          )}
        </div>

        <div className="flex items-center gap-4 px-5 h-8 border-t border-border text-[11px] text-text-muted shrink-0">
          <span>
            {visible.length === sessions.length ? `${sessions.length} sessions` : `${visible.length} of ${sessions.length} sessions`}
          </span>
          <span className="flex items-center gap-1.5">
            <span className={`w-2 h-2 rounded-full ${STATE_DOT.active}`} /> active
          </span>
          <span className="flex items-center gap-1.5">
            <span className={`w-2 h-2 rounded-full ${STATE_DOT.idle_in_transaction}`} /> idle in transaction
          </span>
          <span className="flex items-center gap-1.5">
            <span className={`w-2 h-2 rounded-full ${STATE_DOT.idle}`} /> idle
          </span>
          <span className="ml-auto">Double-click a row to open its query · ↑↓ select · F5 refresh</span>
        </div>
      </div>
    </div>
  );
});
