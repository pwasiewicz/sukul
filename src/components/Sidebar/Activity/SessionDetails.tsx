// Szczegoly wybranej sesji: tekst zapytania (pelny dociagany na zadanie), atrybuty, Cancel/Kill.

import { memo, useState } from "react";
import type { EndSessionMode, ServerSession, SessionQuery } from "../../../types/database";
import { type BlockingInfo, formatAge, formatCount, LIST_QUERY_CHARS } from "../../../utils/activity";
import { OriginBadge, STATE_DOT } from "./sessionBadges";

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

interface SessionDetailsProps {
  session: ServerSession;
  ended: boolean;
  info: BlockingInfo | undefined;
  canCancelQuery: boolean;
  ending: EndSessionMode | null;
  /** Pelny tekst tej sesji, jesli juz pobrany (i wciaz pasuje do migawki). */
  fullQuery: SessionQuery | null;
  loadingFull: boolean;
  onLoadFull: (s: ServerSession) => Promise<SessionQuery>;
  onSelectId: (id: number) => void;
  onOpen: (s: ServerSession) => void;
  onEnd: (s: ServerSession, mode: EndSessionMode) => void;
}

export const SessionDetails = memo(function SessionDetails({
  session: s,
  ended,
  info,
  canCancelQuery,
  ending,
  fullQuery,
  loadingFull,
  onLoadFull,
  onSelectId,
  onOpen,
  onEnd,
}: SessionDetailsProps) {
  const own = s.origin === "monitor";
  const [copied, setCopied] = useState(false);
  const text = fullQuery?.text ?? s.query;
  const partial = fullQuery ? fullQuery.truncated : s.query_truncated;

  const copy = async () => {
    if (!s.query) return;
    const full = await onLoadFull(s);
    await navigator.clipboard.writeText(full.text ?? s.query);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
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
            <button onClick={() => void copy()} disabled={!s.query || loadingFull} className="tool-btn h-7 px-2.5 text-[11.5px]">
              {copied ? "Copied" : "Copy query"}
            </button>
            <button
              onClick={() => onOpen(s)}
              disabled={!s.query || loadingFull}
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
        {partial && (
          <div className="flex items-center gap-2 px-4 py-1 text-[11px] text-text-muted border-b border-border shrink-0">
            {fullQuery ? (
              <span>The server returned only part of this query.</span>
            ) : (
              <>
                <span>Showing the first {LIST_QUERY_CHARS.toLocaleString("en-US")} characters.</span>
                <button
                  onClick={() => void onLoadFull(s)}
                  disabled={loadingFull || ended}
                  className="text-accent hover:underline cursor-pointer disabled:opacity-50 disabled:cursor-default"
                >
                  {loadingFull ? "Loading…" : "Load full query"}
                </button>
              </>
            )}
          </div>
        )}
        {text ? (
          <pre className="flex-1 min-h-0 overflow-auto m-0 px-4 py-3 font-mono text-[12px] leading-[1.55] text-text-primary whitespace-pre-wrap break-words select-text">
            {text}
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
