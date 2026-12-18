import { memo, useMemo, useState } from "react";
import type { QueryMessage, DbError, DatabaseEngine } from "../../types/database";
import { formatError } from "../../utils/errors";

interface MessagesPanelProps {
  messages: QueryMessage[] | null;
  totalExecutionTimeMs: number;
  error: DbError | null;
  /** Zapytanie zakonczone (sa wyniki) — bez wynikow i bledu nie ma czego pokazac */
  completed: boolean;
  engine?: DatabaseEngine;
  isLoading: boolean;
  onCancel?: () => void;
  isCancelling?: boolean;
  /** Dwuklik na komunikacie z linia edytora */
  onGoToLine?: (line: number) => void;
}

/** Skrypt z PRINT w petli potrafi dac dziesiatki tysiecy komunikatow — DOM dostaje je porcjami. */
const INITIAL_VISIBLE = 2000;
const MORE_STEP = 10000;

const EMPTY: QueryMessage[] = [];

const KIND_CLASS: Record<QueryMessage["kind"], string> = {
  info: "text-text-primary",
  warning: "text-warning",
  error: "text-error",
  rows: "text-text-secondary",
};

export const MessagesPanel = memo(function MessagesPanel({
  messages,
  totalExecutionTimeMs,
  error,
  completed,
  engine,
  isLoading,
  onCancel,
  isCancelling = false,
  onGoToLine,
}: MessagesPanelProps) {
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE);
  // Nowe uruchomienie = nowa tablica komunikatow → od poczatku z limitem
  const [seen, setSeen] = useState(messages);
  if (seen !== messages) {
    setSeen(messages);
    setVisibleCount(INITIAL_VISIBLE);
  }

  const list = messages ?? EMPTY;
  // Blad bez komunikatu (zerwane polaczenie, blad przed wyslaniem) — pokazany osobno na koncu
  const errorShown = useMemo(() => list.some((m) => m.kind === "error"), [list]);

  if (isLoading) {
    return (
      <div className="h-full flex flex-col items-center justify-center bg-bg-tertiary gap-3">
        <span className="text-text-muted text-sm animate-pulse">Executing query...</span>
        {onCancel && (
          <button
            onClick={onCancel}
            disabled={isCancelling}
            className="px-3 py-1 text-xs bg-error/20 text-error border border-error/30 rounded hover:bg-error/30 transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {isCancelling ? "Cancelling..." : "Cancel"}
          </button>
        )}
      </div>
    );
  }

  if (!completed && !error && list.length === 0) {
    return (
      <div className="h-full flex items-center justify-center bg-bg-tertiary">
        <span className="text-text-muted text-sm">No messages</span>
      </div>
    );
  }

  // SSMS: naglowek "Msg ..., Line N" w osobnej linii; NOTICE/Warning jako "NOTICE: tekst"
  const prefixOnOwnLine = engine === "mssql";
  const visible = list.length > visibleCount ? list.slice(0, visibleCount) : list;

  return (
    <div className="h-full overflow-auto bg-bg-tertiary px-4 py-3 font-mono text-[12.5px] leading-relaxed select-text">
      {visible.map((m, i) => {
        const goTo = m.editorLine != null && onGoToLine ? m.editorLine : null;
        return (
          <div
            key={i}
            className={`whitespace-pre-wrap break-words ${KIND_CLASS[m.kind]} ${m.kind === "error" || m.kind === "warning" ? "my-1" : ""} ${goTo != null ? "cursor-pointer hover:bg-text-primary/5 rounded-sm" : ""}`}
            title={goTo != null ? `Double-click to go to line ${goTo}` : undefined}
            onDoubleClick={goTo != null ? () => onGoToLine?.(goTo) : undefined}
          >
            {m.prefix && (prefixOnOwnLine ? <div>{m.prefix}</div> : <span className="font-semibold">{m.prefix}: </span>)}
            {m.text}
          </div>
        );
      })}

      {list.length > visible.length && (
        <button
          className="my-2 px-2 py-0.5 text-xs rounded border border-border text-text-secondary hover:text-text-primary hover:bg-text-primary/5 cursor-pointer font-sans"
          onClick={() => setVisibleCount((n) => n + MORE_STEP)}
        >
          Show more ({(list.length - visible.length).toLocaleString()} hidden)
        </button>
      )}

      {error && !errorShown && <div className="whitespace-pre-wrap text-error my-1">{formatError(error)}</div>}

      {list.length === 0 && !error && <div className="text-text-primary">Commands completed successfully.</div>}

      {completed && <div className="mt-3 text-text-muted">Total execution time: {totalExecutionTimeMs} ms</div>}
    </div>
  );
});
