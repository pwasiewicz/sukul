import { useRef, useState, useCallback, useEffect, memo, forwardRef, useImperativeHandle } from "react";
import type { MultiQueryResult, DbError, DatabaseEngine } from "../../types/database";
import { EngineBadge } from "../ui/EngineBadge";
import type { SqlEditorHandle } from "./SqlEditor";
import { normalizeError } from "../../utils/errors";
import { executeQuery } from "../../api/tauri";
import { isQueryRunning } from "../../utils/queryProgress";
import { useTauriCommand } from "../../hooks/useTauriCommand";
import { needsScaling, scaledWindow } from "../../utils/virtualScroll";

const LINE_HEIGHT = 20;
const OVERSCAN = 40;
/** Okno przesuwa sie skokowo co tyle linii (re-render co STEP linii, nie co piksel) */
const SCROLL_STEP = 20;
const LINE_NUM_WIDTH = 65;

const Line = memo(function Line({ num, digits, text }: { num: number; digits: number; text: string }) {
  return (
    <div className="flex" style={{ height: LINE_HEIGHT }}>
      <span
        className="text-text-muted text-right pr-4 select-none shrink-0 text-xs leading-[20px]"
        style={{ width: LINE_NUM_WIDTH, minWidth: LINE_NUM_WIDTH }}
      >
        {String(num).padStart(digits)}
      </span>
      <span className="text-text-primary whitespace-pre text-sm leading-[20px] font-mono">{text}</span>
    </div>
  );
});

interface PlainTextEditorProps {
  queryId: string;
  value: string;
  connectionId: string | null;
  connectionName: string;
  onQueryResult: (tabId: string, result: MultiQueryResult | null) => void;
  onQueryError: (tabId: string, error: DbError | null) => void;
  onExecutingChange: (tabId: string, executing: boolean) => void;
  onRequestConnect: () => void;
  engine?: DatabaseEngine;
}

export const PlainTextEditor = memo(forwardRef<SqlEditorHandle, PlainTextEditorProps>(
  function PlainTextEditor(
    { queryId, value, connectionId, connectionName, onQueryResult, onQueryError, onExecutingChange, onRequestConnect, engine },
    ref,
  ) {
    const { runSilent } = useTauriCommand();
    const contentRef = useRef(value);
    const lineOffsetsRef = useRef<number[]>([0]);
    const [totalLines, setTotalLines] = useState(1);
    /** Pozycja scrolla: dokladna (lista skalowana) albo zaokraglona do SCROLL_STEP linii */
    const [scrollTop, setScrollTop] = useState(0);
    const [containerHeight, setContainerHeight] = useState(0);
    const [isIndexing, setIsIndexing] = useState(false);
    const containerRef = useRef<HTMLDivElement>(null);
    const rafRef = useRef(0);

    const executeRef = useRef<() => void>(() => {});

    useImperativeHandle(ref, () => ({
      getContent: () => contentRef.current,
      execute: () => executeRef.current(),
    }));

    // Compute line offsets via indexOf (native C++, fast even for 200MB)
    useEffect(() => {
      contentRef.current = value;
      setIsIndexing(true);

      // Defer to next frame so spinner can render
      requestAnimationFrame(() => {
        const offsets: number[] = [0];
        let pos = 0;
        while (true) {
          const next = value.indexOf("\n", pos);
          if (next === -1) break;
          offsets.push(next + 1);
          pos = next + 1;
        }
        lineOffsetsRef.current = offsets;
        setTotalLines(offsets.length);
        setScrollTop(0);
        setIsIndexing(false);
        if (containerRef.current) containerRef.current.scrollTop = 0;
      });
    }, [value]);

    // Measure container height
    useEffect(() => {
      const el = containerRef.current;
      if (!el) return;
      const ro = new ResizeObserver((entries) => {
        setContainerHeight(entries[0].contentRect.height);
      });
      ro.observe(el);
      return () => ro.disconnect();
    }, []);

    // Extract a single line from the content string (zero-copy except the substring)
    const getLine = useCallback((idx: number): string => {
      const offsets = lineOffsetsRef.current;
      const content = contentRef.current;
      if (idx < 0 || idx >= offsets.length) return "";
      const start = offsets[idx];
      const end = idx + 1 < offsets.length ? offsets[idx + 1] - 1 : content.length;
      return content.substring(start, Math.max(start, end));
    }, []);

    // Scroll handler (rAF throttled)
    const handleScroll = useCallback(() => {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => {
        const el = containerRef.current;
        if (!el) return;
        const top = el.scrollTop;
        const stepPx = LINE_HEIGHT * SCROLL_STEP;
        setScrollTop(needsScaling(lineOffsetsRef.current.length, LINE_HEIGHT) ? top : Math.floor(top / stepPx) * stepPx);
      });
    }, []);

    // Execute query — uses window.getSelection() for selected text
    const handleExecute = useCallback(async () => {
      if (!connectionId) {
        onRequestConnect();
        return;
      }

      const selected = window.getSelection()?.toString()?.trim();
      const queryText = selected || contentRef.current.trim();
      if (!queryText) return;

      const tabId = queryId;
      if (isQueryRunning(tabId)) return;
      onExecutingChange(tabId, true);
      onQueryError(tabId, null);
      onQueryResult(tabId, null);

      try {
        const result = await runSilent(
          "executeQuery",
          () => executeQuery(connectionId, tabId, queryText, null)
        );
        onQueryResult(tabId, result);
      } catch (e) {
        onQueryError(tabId, normalizeError(e, "Query failed"));
      } finally {
        onExecutingChange(tabId, false);
      }
    }, [connectionId, queryId, onQueryResult, onQueryError, onExecutingChange, onRequestConnect, runSilent]);

    executeRef.current = handleExecute;

    const handleKeyDown = useCallback(
      (e: React.KeyboardEvent) => {
        if (e.key === "F5" || (e.ctrlKey && e.key === "Enter")) {
          e.preventDefault();
          handleExecute();
        }
      },
      [handleExecute],
    );

    // Virtual scroll math. Powyzej limitu wysokosci elementu (~1,6 mln linii) — scroll skalowany.
    let safeStart: number;
    let safeEnd: number;
    let topSpacer: number;
    let bottomSpacer: number;
    if (needsScaling(totalLines, LINE_HEIGHT)) {
      const w = scaledWindow(scrollTop, containerHeight, totalLines, LINE_HEIGHT, OVERSCAN);
      safeStart = w.start;
      safeEnd = w.end;
      topSpacer = w.top;
      bottomSpacer = w.bottom;
    } else {
      const startIndex = Math.floor(scrollTop / LINE_HEIGHT);
      const visibleCount = Math.ceil(containerHeight / LINE_HEIGHT);
      safeStart = Math.max(0, startIndex - OVERSCAN);
      safeEnd = Math.min(totalLines, startIndex + visibleCount + OVERSCAN + SCROLL_STEP);
      topSpacer = safeStart * LINE_HEIGHT;
      bottomSpacer = Math.max(0, (totalLines - safeEnd) * LINE_HEIGHT);
    }

    const lineNumDigits = String(totalLines).length;
    const sizeMB = (contentRef.current.length / (1024 * 1024)).toFixed(1);

    return (
      <div className="h-full flex flex-col bg-bg-primary" onKeyDown={handleKeyDown}>
        <div className="h-9 flex items-center px-3 border-b border-border shrink-0 gap-1.5 text-xs select-none">
          <EngineBadge engine={engine} size={16} dimmed={!connectionId} />
          <span className={connectionId ? "text-text-primary font-medium" : "text-text-muted"}>
            {connectionName}
          </span>
          {!connectionId && (
            <span className="px-1.5 py-0.5 rounded bg-warning/15 text-warning text-[10px] font-medium">
              disconnected
            </span>
          )}
          <span className="ml-auto flex items-center gap-3 text-text-muted">
            <span className="px-1.5 py-0.5 rounded bg-warning/15 text-warning text-[10px] font-medium">
              read-only · {sizeMB} MB · {totalLines.toLocaleString()} lines
            </span>
            <span>
              <kbd className="font-sans text-text-secondary">Ctrl+Enter</kbd> run
              <span className="mx-1.5 opacity-50">·</span>
              selection runs partially
            </span>
          </span>
        </div>

        {isIndexing ? (
          <div className="flex-1 flex items-center justify-center">
            <div className="flex flex-col items-center gap-2">
              <div className="w-6 h-6 border-2 border-accent border-t-transparent rounded-full animate-spin" />
              <span className="text-text-secondary text-xs">Indexing lines...</span>
            </div>
          </div>
        ) : (
          <div
            ref={containerRef}
            onScroll={handleScroll}
            className="flex-1 overflow-auto bg-bg-primary select-text"
            tabIndex={0}
          >
            <div style={{ height: topSpacer }} />
            {Array.from({ length: safeEnd - safeStart }, (_, i) => {
              const lineIdx = safeStart + i;
              return <Line key={lineIdx} num={lineIdx + 1} digits={lineNumDigits} text={getLine(lineIdx)} />;
            })}
            <div style={{ height: bottomSpacer }} />
          </div>
        )}
      </div>
    );
  },
));
