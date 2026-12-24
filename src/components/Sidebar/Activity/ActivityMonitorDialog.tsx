import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import type { ActivitySnapshot, DatabaseEngine, EndSessionMode, ServerSession, SessionQuery } from "../../../types/database";
import { endServerSession, sessionQuery } from "../../../api/tauri";
import { formatError, normalizeError } from "../../../utils/errors";
import {
  type ActivityPrefs,
  type ActivityScope,
  analyzeBlocking,
  type BlockingInfo,
  countByScope,
  filterSessions,
  formatAge,
  loadActivityPrefs,
  REFRESH_INTERVALS,
  saveActivityPrefs,
  SESSION_ENDED,
  sessionKey,
  sessionQueryScript,
  type SortSpec,
  sortSessions,
} from "../../../utils/activity";
import { emitTabSessionsEnded } from "../../../utils/sessionEvents";
import { useToast } from "../../ToastHost";
import { ActivityIcon, AlertIcon, CloseIcon, RefreshIcon, SearchIcon } from "../../ui/Icons";
import { EngineBadge, engineName } from "../../ui/EngineBadge";
import { STATE_DOT } from "./sessionBadges";
import { type Column, SessionTable, type SessionTableHandle } from "./SessionTable";
import { SessionDetails } from "./SessionDetails";
import { useActivitySnapshot } from "./useActivitySnapshot";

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

const SCOPES: { scope: ActivityScope; label: string }[] = [
  { scope: "all", label: "All" },
  { scope: "active", label: "Active" },
  { scope: "transaction", label: "In transaction" },
  { scope: "blocking", label: "Blocking" },
];

/** Pelny tekst zapytania sesji pobrany na zadanie. */
interface FullQuery extends SessionQuery {
  key: string;
}

/** Pobrany pelny tekst nadal dotyczy tego, co pokazuje migawka (aktywna sesja zmienia zapytania). */
function fullFor(full: FullQuery | null, s: ServerSession): FullQuery | null {
  if (!full || full.key !== sessionKey(s)) return null;
  return (full.text ?? "").startsWith(s.query ?? "") ? full : null;
}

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
  const [scope, setScope] = useState<ActivityScope>("all");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<SortSpec>({ key: "priority", desc: false });
  /** Wybrana sesja w ostatnio widzianej postaci — po jej zakonczeniu szczegoly zostaja z adnotacja. */
  const [selected, setSelected] = useState<ServerSession | null>(null);
  const [ending, setEnding] = useState<EndSessionMode | null>(null);
  const [full, setFull] = useState<FullQuery | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);
  const fullRef = useRef(full);
  fullRef.current = full;
  const tableRef = useRef<SessionTableHandle>(null);
  const aliveRef = useRef(true);
  useEffect(
    () => () => {
      aliveRef.current = false;
    },
    []
  );

  // Nowa migawka: wybrana sesja w aktualnej postaci (zakonczona zostaje w ostatniej)
  const onSnapshot = useCallback((snap: ActivitySnapshot) => {
    setSelected((prev) => {
      if (!prev) return prev;
      const key = sessionKey(prev);
      return snap.sessions.find((s) => sessionKey(s) === key) ?? prev;
    });
  }, []);
  const { snapshot, updatedAt, error, loading, refresh } = useActivitySnapshot(connectionId, prefs.intervalMs, onSnapshot);

  const changePrefs = useCallback((patch: Partial<ActivityPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      saveActivityPrefs(next);
      return next;
    });
  }, []);

  const sessions = useMemo(() => snapshot?.sessions ?? [], [snapshot]);
  const liveKeys = useMemo(() => new Set(sessions.map(sessionKey)), [sessions]);
  const blocking = useMemo(() => analyzeBlocking(sessions), [sessions]);
  const counts = useMemo(() => countByScope(sessions, prefs.showSystem, blocking), [sessions, prefs.showSystem, blocking]);
  const visible = useMemo(
    () => sortSessions(filterSessions(sessions, { scope, text: search, showSystem: prefs.showSystem }, blocking), sort, blocking),
    [sessions, scope, search, prefs.showSystem, blocking, sort]
  );
  const showResources = useMemo(() => sessions.some((s) => s.cpu_ms != null), [sessions]);
  const selectedKey = selected ? sessionKey(selected) : null;

  // Najwiekszy lancuch blokad — baner nad lista
  const worstHead = useMemo(() => {
    let best: { s: ServerSession; info: BlockingInfo } | null = null;
    for (const s of sessions) {
      const info = blocking.get(s.id);
      if (info?.head && (!best || info.blockedTotal > best.info.blockedTotal)) best = { s, info };
    }
    return best;
  }, [sessions, blocking]);

  const selectSession = useCallback((s: ServerSession) => setSelected(s), []);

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
      setSelected(target);
      requestAnimationFrame(() => tableRef.current?.scrollToKey(key));
    },
    [sessions, visible, showToast, changePrefs]
  );

  /**
   * Pelny tekst zapytania (migawka niesie poczatek). Nie rzuca: sesja zakonczona albo blad =
   * tekst z migawki oznaczony jako niepelny.
   */
  const loadFullQuery = useCallback(
    async (s: ServerSession): Promise<SessionQuery> => {
      if (!s.query_truncated) return { text: s.query, truncated: false };
      const cached = fullFor(fullRef.current, s);
      if (cached) return cached;
      setLoadingFull(true);
      try {
        const q = await sessionQuery(connectionId, s);
        // Aktywna sesja mogla w miedzyczasie zaczac inne zapytanie — wtedy to nowe, pelne
        const result = q.text ? q : { text: s.query, truncated: true };
        if (aliveRef.current) setFull({ key: sessionKey(s), ...result });
        return result;
      } catch (e) {
        const err = normalizeError(e, "Failed to read the session's query");
        if (err.code !== SESSION_ENDED) showToast(formatError(err), "error", 4000);
        return { text: s.query, truncated: true };
      } finally {
        if (aliveRef.current) setLoadingFull(false);
      }
    },
    [connectionId, showToast]
  );

  const openInEditor = useCallback(
    async (s: ServerSession) => {
      if (!s.query) return;
      const q = await loadFullQuery(s);
      const script = sessionQueryScript(s, {
        text: q.text ?? s.query,
        truncated: q.truncated,
        production: isProduction,
        capturedAt: new Date(),
      });
      if (aliveRef.current) onOpenScript(script, workspaceId, s.database ?? undefined);
    },
    [loadFullQuery, onOpenScript, workspaceId, isProduction]
  );
  const openFromRow = useCallback((s: ServerSession) => void openInEditor(s), [openInEditor]);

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
      if (s.origin === "app")
        lines.push("This is one of this app's own connections (tree and autocomplete metadata); a load in progress may fail.");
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
        const outcome = await endServerSession(connectionId, s, mode);
        emitTabSessionsEnded({ connectionId, tabs: outcome.tabs });
        showToast(mode === "terminate" ? `Session ${s.id} killed` : `Query of session ${s.id} cancelled`, "success", 2500);
      } catch (e) {
        const err = normalizeError(e, "Failed to end the session");
        if (err.code === SESSION_ENDED) showToast(`Session ${s.id} had already ended`, "info", 2500);
        else showToast(formatError(err), "error", 5000);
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

  // Klawiatura: Esc czysci filtr (w polu filtra) albo zamyka, F5 odswieza, strzalki zmieniaja wybrana sesje
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const selectedKeyRef = useRef(selectedKey);
  selectedKeyRef.current = selectedKey;
  const searchRef = useRef(search);
  searchRef.current = search;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (e.key === "Escape") {
        if (target?.dataset.activitySearch !== undefined && searchRef.current) {
          setSearch("");
          return;
        }
        if (ending === null) onClose();
        return;
      }
      if (e.key === "F5") {
        e.preventDefault();
        void refresh();
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      if (target?.closest("input, select, textarea")) return;
      const list = visibleRef.current;
      if (list.length === 0) return;
      e.preventDefault();
      const idx = list.findIndex((s) => sessionKey(s) === selectedKeyRef.current);
      const next = e.key === "ArrowDown" ? Math.min(idx + 1, list.length - 1) : Math.max(idx - 1, 0);
      const s = list[idx < 0 ? 0 : next];
      setSelected(s);
      tableRef.current?.scrollToKey(sessionKey(s));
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
              data-activity-search=""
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

        <div className="flex-1 min-h-0">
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
              ref={tableRef}
              sessions={visible}
              blocking={blocking}
              selectedKey={selectedKey}
              sort={sort}
              showResources={showResources}
              onSort={onSort}
              onSelect={selectSession}
              onOpen={openFromRow}
            />
          )}
        </div>

        <div className="h-[36%] min-h-[170px] border-t border-border shrink-0 bg-bg-primary/40">
          {selected ? (
            <SessionDetails
              session={selected}
              ended={snapshot !== null && !liveKeys.has(sessionKey(selected))}
              info={blocking.get(selected.id)}
              canCancelQuery={snapshot?.can_cancel_query ?? false}
              ending={ending}
              fullQuery={fullFor(full, selected)}
              loadingFull={loadingFull}
              onLoadFull={loadFullQuery}
              onSelectId={selectId}
              onOpen={openFromRow}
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
