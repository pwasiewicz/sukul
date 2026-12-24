// Lista sesji monitora: <table> z wirtualizacja wierszy (serwer potrafi miec tysiace sesji,
// a lista odswieza sie co kilka sekund). Okno wierszy przesuwane skokowo co STEP.

import { forwardRef, memo, useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ServerSession } from "../../../types/database";
import {
  type BlockingInfo,
  formatAge,
  formatCount,
  oneLine,
  sessionKey,
  type SortKey,
  type SortSpec,
} from "../../../utils/activity";
import { OriginBadge, STATE_DOT } from "./sessionBadges";

const ROW_H = 26;
const HEADER_H = 28;
const OVERSCAN = 10;
const STEP = 10;

/** Aktywna sesja trwajaca dluzej = ostrzezenie / alarm w kolumnie czasu. */
const SLOW_QUERY_MS = 30_000;
const VERY_SLOW_QUERY_MS = 5 * 60_000;
/** Bezczynna transakcja dluzej = ostrzezenie (trzyma blokady, blokuje VACUUM). */
const LONG_IDLE_TX_MS = 60_000;

export interface Column {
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

/** Udzial w lancuchu blokad jako prymitywy — `memo` wiersza nie psuje nowa mapa co odswiezenie. */
interface ChainProps {
  /** Ile sesji czeka (posrednio i bezposrednio); 0 = nikogo nie blokuje. */
  chainTotal: number;
  chainHead: boolean;
  /** Bezposrednio czekajace, po przecinku. */
  chainBlocks: string;
  chainDirect: number;
}

function chainProps(info: BlockingInfo | undefined): ChainProps {
  return info
    ? { chainTotal: info.blockedTotal, chainHead: info.head, chainBlocks: info.blocks.join(", "), chainDirect: info.blocks.length }
    : { chainTotal: 0, chainHead: false, chainBlocks: "", chainDirect: 0 };
}

function BlockingCell({ s, chain }: { s: ServerSession; chain: ChainProps }) {
  return (
    <span className="flex items-center gap-1 min-w-0">
      {chain.chainTotal > 0 && (
        <span
          className={`px-1 rounded text-[10px] font-semibold shrink-0 ${chain.chainHead ? "bg-error/20 text-error" : "bg-warning/20 text-warning"}`}
          title={`Blocks ${chain.chainTotal} session(s): ${chain.chainBlocks}${chain.chainTotal > chain.chainDirect ? " and others behind them" : ""}`}
        >
          ▲ {chain.chainTotal}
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
  selected,
  showResources,
  onSelect,
  onOpen,
  ...chain
}: ChainProps & {
  s: ServerSession;
  selected: boolean;
  showResources: boolean;
  onSelect: (s: ServerSession) => void;
  onOpen: (s: ServerSession) => void;
}) {
  const tint = selected
    ? "bg-accent/20"
    : chain.chainHead
      ? "bg-error/10 hover:bg-error/15"
      : s.blocked_by.length > 0
        ? "bg-warning/8 hover:bg-warning/12"
        : "hover:bg-text-primary/5";
  const muted = s.state === "background" || s.origin === "monitor";
  return (
    <tr
      onMouseDown={() => onSelect(s)}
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
        <BlockingCell s={s} chain={chain} />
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

export interface SessionTableHandle {
  /** Przewija tak, zeby sesja byla widoczna (takze poza wyrenderowanym oknem). */
  scrollToKey: (key: string) => void;
}

interface SessionTableProps {
  sessions: ServerSession[];
  blocking: Map<number, BlockingInfo>;
  selectedKey: string | null;
  sort: SortSpec;
  showResources: boolean;
  onSort: (col: Column) => void;
  onSelect: (s: ServerSession) => void;
  onOpen: (s: ServerSession) => void;
}

export const SessionTable = memo(
  forwardRef<SessionTableHandle, SessionTableProps>(function SessionTable(
    { sessions, blocking, selectedKey, sort, showResources, onSort, onSelect, onOpen },
    ref
  ) {
    const columns = useMemo(() => columnsFor(showResources), [showResources]);
    const minWidth = columns.reduce((sum, c) => sum + (c.width ?? 320), 0);
    const scrollRef = useRef<HTMLDivElement>(null);
    const sessionsRef = useRef(sessions);
    sessionsRef.current = sessions;
    const [range, setRange] = useState({ start: 0, end: 60 });

    const updateRange = useCallback(() => {
      const el = scrollRef.current;
      if (!el) return;
      const first = Math.floor(Math.max(0, el.scrollTop - HEADER_H) / ROW_H);
      const start = Math.max(0, Math.floor((first - OVERSCAN) / STEP) * STEP);
      const end = start + Math.ceil(el.clientHeight / ROW_H) + OVERSCAN * 2 + STEP;
      setRange((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
    }, []);

    useLayoutEffect(() => {
      updateRange();
      const el = scrollRef.current;
      if (!el) return;
      const observer = new ResizeObserver(updateRange);
      observer.observe(el);
      return () => observer.disconnect();
    }, [updateRange]);

    useImperativeHandle(
      ref,
      () => ({
        scrollToKey(key: string) {
          const el = scrollRef.current;
          const index = sessionsRef.current.findIndex((s) => sessionKey(s) === key);
          if (!el || index < 0) return;
          const top = HEADER_H + index * ROW_H;
          if (top < el.scrollTop + HEADER_H) el.scrollTop = index * ROW_H;
          else if (top + ROW_H > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW_H - el.clientHeight;
        },
      }),
      []
    );

    const start = Math.min(range.start, sessions.length);
    const end = Math.min(range.end, sessions.length);
    const colSpan = columns.length;

    return (
      <div ref={scrollRef} onScroll={updateRange} className="h-full overflow-auto">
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
            {start > 0 && (
              <tr aria-hidden style={{ height: start * ROW_H }}>
                <td colSpan={colSpan} />
              </tr>
            )}
            {sessions.slice(start, end).map((s) => {
              const key = sessionKey(s);
              return (
                <SessionRow
                  key={key}
                  s={s}
                  {...chainProps(blocking.get(s.id))}
                  selected={key === selectedKey}
                  showResources={showResources}
                  onSelect={onSelect}
                  onOpen={onOpen}
                />
              );
            })}
            {end < sessions.length && (
              <tr aria-hidden style={{ height: (sessions.length - end) * ROW_H }}>
                <td colSpan={colSpan} />
              </tr>
            )}
          </tbody>
        </table>
      </div>
    );
  })
);
