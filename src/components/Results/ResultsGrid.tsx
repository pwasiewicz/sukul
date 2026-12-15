import { memo, useState, useEffect, useCallback, useRef, useMemo } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import Editor from "@monaco-editor/react";
import type * as monacoNs from "monaco-editor";
import type { QueryResult } from "../../types/database";
import { writeFile } from "../../api/tauri";
import { useTauriCommand } from "../../hooks/useTauriCommand";
import { useTheme } from "../../hooks/useTheme";
import { registerCustomThemes } from "../../themes/monacoThemes";

interface ResultsGridProps {
  result: QueryResult | null;
  isLoading: boolean;
  onCancel?: () => void;
  isCancelling?: boolean;
}

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const str = typeof value === "object" ? JSON.stringify(value) : String(value);
  if (str.includes(",") || str.includes('"') || str.includes("\n") || str.includes("\r")) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

function generateCsvChunk(result: QueryResult, startRow: number, chunkSize: number): string {
  const endRow = Math.min(startRow + chunkSize, result.rows.length);
  let csv = "";
  for (let i = startRow; i < endRow; i++) {
    csv += result.rows[i].map(escapeCsvCell).join(",") + "\r\n";
  }
  return csv;
}

interface ContentViewerState {
  content: string;
  language: "json" | "xml";
  colName: string;
}

function detectContentLanguage(cell: unknown): "json" | "xml" | null {
  if (cell === null) return null;
  if (typeof cell === "object") return "json";
  if (typeof cell !== "string") return null;
  const trimmed = cell.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      JSON.parse(trimmed);
      return "json";
    } catch { /* not valid JSON */ }
  }
  if (trimmed.startsWith("<") && trimmed.includes(">")) return "xml";
  return null;
}

function formatContent(cell: unknown, lang: "json" | "xml"): string {
  if (lang === "json") {
    const parsed = typeof cell === "object" ? cell : JSON.parse(String(cell));
    return JSON.stringify(parsed, null, 2);
  }
  return String(cell);
}

const ROW_HEIGHT = 25;
const OVERSCAN = 20;
/** startIndex zmienia sie skokowo co SCROLL_STEP wierszy — re-render co ~10 wierszy scrolla, nie co piksel */
const SCROLL_STEP = 10;
const DEFAULT_COL_WIDTH = 150;
const ROW_NUM_WIDTH = 60;
const MIN_COL_WIDTH = 40;

function cellText(cell: unknown): string {
  return cell === null ? "NULL" : typeof cell === "object" ? JSON.stringify(cell) : String(cell);
}

const CELL_CLASS =
  "px-2 py-1 border-r border-border/40 whitespace-nowrap overflow-hidden text-ellipsis text-text-primary font-mono text-xs cursor-default";

/** Wiersz memo: przy scrollu montuja sie tylko nowe wiersze, reszta to cache hit (tablica wiersza ma stala tozsamosc).
 *  Zdarzenia komorek obsluguje delegacja na <tbody> (data-r / data-c) — zero closure per komorka. */
const GridRow = memo(function GridRow({ row, rowIdx }: { row: unknown[]; rowIdx: number }) {
  return (
    <tr data-r={rowIdx} className="hover:bg-accent/10 border-b border-border/40">
      <td className="px-2 py-1 border-r border-border/40 text-text-muted text-[11px] text-right tabular-nums">{rowIdx + 1}</td>
      {row.map((cell, colIdx) => (
        <td key={colIdx} data-c={colIdx} className={CELL_CLASS}>
          {cell === null ? <span className="text-text-muted italic">NULL</span> : cellText(cell)}
        </td>
      ))}
    </tr>
  );
});

export const ResultsGrid = memo(function ResultsGrid({
  result,
  isLoading,
  onCancel,
  isCancelling = false,
}: ResultsGridProps) {
  const { runSilent } = useTauriCommand();
  const { monacoTheme } = useTheme();
  const [contentViewer, setContentViewer] = useState<ContentViewerState | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; cellValue?: unknown } | null>(null);
  const [exportProgress, setExportProgress] = useState<{ current: number; total: number } | null>(null);
  const [startIndex, setStartIndex] = useState(0);
  const [columnWidths, setColumnWidths] = useState<number[]>([]);
  const [cellPeek, setCellPeek] = useState<{ x: number; y: number; text: string; colName: string } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const colgroupRef = useRef<HTMLTableColElement>(null);
  const rafRef = useRef<number | null>(null);
  const clickTimerRef = useRef<number | null>(null);
  const columnWidthsRef = useRef<number[]>([]);
  columnWidthsRef.current = columnWidths;

  const handleBeforeMount = useCallback((monaco: typeof monacoNs) => {
    registerCustomThemes(monaco);
  }, []);

  // Close content viewer on Escape
  useEffect(() => {
    if (!contentViewer) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setContentViewer(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [contentViewer]);

  // Reset scroll position and column widths when result changes
  useEffect(() => {
    setStartIndex(0);
    setCellPeek(null);
    setContentViewer(null);
    if (containerRef.current) {
      containerRef.current.scrollTop = 0;
    }
    if (result) {
      const widths = result.columns.map(() => DEFAULT_COL_WIDTH);
      setColumnWidths(widths);
      columnWidthsRef.current = widths;
    }
  }, [result]);

  const totalTableWidth = useMemo(
    () => ROW_NUM_WIDTH + columnWidths.reduce((sum, w) => sum + w, 0),
    [columnWidths]
  );

  const handleCellClick = useCallback((td: HTMLTableCellElement, cell: unknown, colName: string) => {
    if (clickTimerRef.current) {
      clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }

    // For JSON/XML cells, always open viewer (even if not truncated)
    const lang = detectContentLanguage(cell);
    if (lang) {
      clickTimerRef.current = window.setTimeout(() => {
        clickTimerRef.current = null;
        setContentViewer({ content: formatContent(cell, lang), language: lang, colName });
      }, 200);
      return;
    }

    if (td.scrollWidth <= td.clientWidth) {
      setCellPeek(null);
      return;
    }

    clickTimerRef.current = window.setTimeout(() => {
      clickTimerRef.current = null;
      const rect = td.getBoundingClientRect();
      const text = cell === null ? "NULL" : typeof cell === "object" ? JSON.stringify(cell, null, 2) : String(cell);
      setCellPeek({ x: rect.left, y: rect.bottom + 4, text, colName });
    }, 200);
  }, []);

  const handleCellDoubleClick = useCallback((cell: unknown) => {
    if (clickTimerRef.current) {
      clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
    setCellPeek(null);
    setContentViewer(null);
    navigator.clipboard.writeText(cellText(cell));
  }, []);

  const handleColumnResizeStart = useCallback((e: React.MouseEvent, colIndex: number) => {
    e.preventDefault();
    e.stopPropagation();

    const startX = e.clientX;
    const startWidth = columnWidthsRef.current[colIndex] ?? DEFAULT_COL_WIDTH;

    const style = document.createElement("style");
    style.id = "col-resize-cursor";
    style.textContent = "* { cursor: col-resize !important; user-select: none !important; }";
    document.head.appendChild(style);

    const onMouseMove = (ev: MouseEvent) => {
      const delta = ev.clientX - startX;
      const newWidth = Math.max(MIN_COL_WIDTH, startWidth + delta);
      // Direct DOM update — no React re-render during drag
      const cols = colgroupRef.current?.children;
      if (cols && cols[colIndex + 1]) {
        (cols[colIndex + 1] as HTMLElement).style.width = newWidth + "px";
      }
      columnWidthsRef.current = [...columnWidthsRef.current];
      columnWidthsRef.current[colIndex] = newWidth;
      // Update table width directly
      const table = colgroupRef.current?.parentElement;
      if (table) {
        const total = ROW_NUM_WIDTH + columnWidthsRef.current.reduce((s, w) => s + w, 0);
        table.style.width = total + "px";
      }
    };

    const onMouseUp = () => {
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
      document.getElementById("col-resize-cursor")?.remove();
      // Sync final widths to React state
      setColumnWidths([...columnWidthsRef.current]);
    };

    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
  }, []);

  const handleScroll = useCallback(() => {
    setCellPeek(null);
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const container = containerRef.current;
      if (!container) return;
      const raw = Math.max(0, Math.floor(container.scrollTop / ROW_HEIGHT) - OVERSCAN);
      const newStart = raw - (raw % SCROLL_STEP);
      setStartIndex((prev) => (prev !== newStart ? newStart : prev));
    });
  }, []);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [contextMenu]);

  useEffect(() => {
    if (!cellPeek) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setCellPeek(null); };
    const onClick = (e: MouseEvent) => {
      const peek = document.getElementById("cell-peek-popup");
      if (peek && !peek.contains(e.target as Node)) setCellPeek(null);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onClick);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onClick);
    };
  }, [cellPeek]);

  const cellFromEvent = (e: React.MouseEvent): { td: HTMLTableCellElement; cell: unknown; colIdx: number } | null => {
    if (!result) return null;
    const td = (e.target as HTMLElement).closest<HTMLTableCellElement>("td[data-c]");
    const tr = td?.parentElement as HTMLTableRowElement | undefined;
    if (!td || !tr?.dataset.r) return null;
    const colIdx = Number(td.dataset.c);
    const row = result.rows[Number(tr.dataset.r)];
    if (!row) return null;
    return { td, cell: row[colIdx], colIdx };
  };

  const onBodyClick = (e: React.MouseEvent) => {
    const hit = cellFromEvent(e);
    if (hit && result) handleCellClick(hit.td, hit.cell, result.columns[hit.colIdx].name);
  };
  const onBodyDoubleClick = (e: React.MouseEvent) => {
    const hit = cellFromEvent(e);
    if (hit) handleCellDoubleClick(hit.cell);
  };
  const onBodyContextMenu = (e: React.MouseEvent) => {
    const hit = cellFromEvent(e);
    if (hit) handleCellContextMenu(e, hit.cell);
  };

  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      if (!result) return;
      e.preventDefault();
      setContextMenu({ x: e.clientX, y: e.clientY });
    },
    [result]
  );

  const handleCellContextMenu = useCallback(
    (e: React.MouseEvent, cell: unknown) => {
      if (!result) return;
      e.preventDefault();
      e.stopPropagation();
      setContextMenu({ x: e.clientX, y: e.clientY, cellValue: cell });
    },
    [result]
  );

  const exportToCsv = useCallback(
    async (e: React.MouseEvent) => {
      e.stopPropagation();
      setContextMenu(null);
      if (!result) return;

      const filePath = await save({
        defaultPath: "export.csv",
        filters: [{ name: "CSV", extensions: ["csv"] }],
      });
      if (!filePath) return;

      const needsProgress = result.rows.length > 50 || result.columns.length > 30;
      const header = result.columns.map((c) => escapeCsvCell(c.name)).join(",") + "\r\n";
      const CHUNK_SIZE = 500;

      if (!needsProgress) {
        const csv = header + generateCsvChunk(result, 0, result.rows.length);
        await runSilent(
          "writeFile",
          () => writeFile(filePath, csv)
        );
        return;
      }

      setExportProgress({ current: 0, total: result.rows.length });
      const chunks: string[] = [header];

      const processChunks = (): Promise<void> => {
        return new Promise((resolve) => {
          let offset = 0;
          const next = () => {
            if (offset >= result.rows.length) {
              resolve();
              return;
            }
            chunks.push(generateCsvChunk(result, offset, CHUNK_SIZE));
            offset += CHUNK_SIZE;
            setExportProgress({ current: Math.min(offset, result.rows.length), total: result.rows.length });
            setTimeout(next, 0);
          };
          next();
        });
      };

      await processChunks();
      await runSilent(
        "writeFile",
        () => writeFile(filePath, chunks.join(""))
      );
      setExportProgress(null);
    },
    [result, runSilent]
  );

  if (isLoading) {
    return (
      <div className="h-full flex flex-col items-center justify-center bg-bg-tertiary gap-3">
        <div className="w-6 h-6 border-2 border-accent border-t-transparent rounded-full animate-spin" />
        <span className="text-text-secondary text-sm">Executing query…</span>
        {onCancel && (
          <button
            onClick={onCancel}
            disabled={isCancelling}
            className="px-3 py-1 text-xs bg-error/15 text-error border border-error/30 rounded-md hover:bg-error/25 transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {isCancelling ? "Cancelling..." : "Cancel"}
          </button>
        )}
      </div>
    );
  }

  if (!result) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-2 bg-bg-tertiary select-none">
        <span className="text-text-muted text-sm">Execute a query to see results</span>
        <span className="text-text-muted/70 text-xs">Ctrl+Enter · F5</span>
      </div>
    );
  }

  if (result.columns.length === 0) {
    return (
      <div className="h-full flex items-start bg-bg-tertiary p-4">
        <span className="text-success text-sm font-mono">
          {result.row_count > 0
            ? `${result.row_count} row${result.row_count !== 1 ? "s" : ""} affected`
            : "0 rows returned"}
        </span>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col bg-bg-tertiary relative">
      {/* Export progress overlay */}
      {exportProgress && (
        <div className="absolute inset-0 z-30 bg-bg-tertiary/80 flex items-center justify-center">
          <div className="flex flex-col items-center gap-2">
            <span className="text-text-primary text-sm">
              Exporting... {exportProgress.current}/{exportProgress.total} rows
            </span>
            <div className="w-48 h-1.5 bg-border rounded-full overflow-hidden">
              <div
                className="h-full bg-accent transition-all duration-100"
                style={{ width: `${(exportProgress.current / exportProgress.total) * 100}%` }}
              />
            </div>
          </div>
        </div>
      )}

      {/* Status bar */}
      <div className="h-7 flex items-center px-3 border-b border-border text-[11.5px] text-text-secondary bg-bg-secondary shrink-0 select-none">
        <span className="text-text-primary font-medium">{result.row_count.toLocaleString()} row{result.row_count !== 1 ? "s" : ""}</span>
        {result.truncated && (
          <span
            className="ml-2 text-warning"
            title="Result truncated to the row limit. Change it in Settings or add LIMIT/TOP to the query."
          >
            (limit reached — more rows available)
          </span>
        )}
        <span className="mx-2 text-text-muted">·</span>
        <span>{result.execution_time_ms}ms</span>
        <span className="mx-2 text-text-muted">·</span>
        <span>{result.columns.length} column{result.columns.length !== 1 ? "s" : ""}</span>
      </div>

      {/* Scrollable table with virtual scrolling */}
      <div ref={containerRef} className="flex-1 overflow-auto" onContextMenu={handleContextMenu} onScroll={handleScroll}>
        {(() => {
          const totalRows = result.rows.length;
          const containerHeight = containerRef.current?.clientHeight ?? 600;
          const visibleCount = Math.ceil(containerHeight / ROW_HEIGHT) + 2 * OVERSCAN + SCROLL_STEP;
          const endIndex = Math.min(startIndex + visibleCount, totalRows);
          const colCount = result.columns.length + 1;
          const visibleRows: React.ReactNode[] = [];
          for (let r = startIndex; r < endIndex; r++) {
            visibleRows.push(<GridRow key={r} row={result.rows[r]} rowIdx={r} />);
          }

          return (
            <table className="border-collapse text-sm" style={{ tableLayout: "fixed", width: totalTableWidth }}>
              <colgroup ref={colgroupRef}>
                <col style={{ width: ROW_NUM_WIDTH }} />
                {columnWidths.map((w, i) => (
                  <col key={i} style={{ width: w }} />
                ))}
              </colgroup>
              <thead className="sticky top-0 z-10">
                <tr>
                  <th className="bg-bg-secondary border-b border-r border-border px-2 py-1 text-right text-text-muted font-medium text-[11px] whitespace-nowrap">
                    #
                  </th>
                  {result.columns.map((col, colIdx) => (
                    <th
                      key={colIdx}
                      className="bg-bg-secondary border-b border-r border-border px-2 py-1 text-left text-text-primary font-semibold text-xs whitespace-nowrap relative group"
                    >
                      <div className="flex flex-col overflow-hidden text-ellipsis">
                        <span>{col.name}</span>
                        <span className="text-text-muted text-[10px] font-normal">{col.data_type}</span>
                      </div>
                      {/* Resize handle */}
                      <div
                        onMouseDown={(e) => handleColumnResizeStart(e, colIdx)}
                        className="absolute top-0 right-0 w-[5px] h-full cursor-col-resize hover:bg-accent/50 active:bg-accent"
                      />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody onClick={onBodyClick} onDoubleClick={onBodyDoubleClick} onContextMenu={onBodyContextMenu}>
                {startIndex > 0 && (
                  <tr style={{ height: startIndex * ROW_HEIGHT }}>
                    <td colSpan={colCount} />
                  </tr>
                )}
                {visibleRows}
                {endIndex < totalRows && (
                  <tr style={{ height: (totalRows - endIndex) * ROW_HEIGHT }}>
                    <td colSpan={colCount} />
                  </tr>
                )}
              </tbody>
            </table>
          );
        })()}
      </div>

      {/* Cell peek popup */}
      {cellPeek && (
        <div
          id="cell-peek-popup"
          className="popover fixed z-50 flex flex-col p-0!"
          style={{
            left: Math.min(cellPeek.x, window.innerWidth - 420),
            top: Math.min(cellPeek.y, window.innerHeight - 340),
            width: 400,
            maxHeight: 320,
          }}
        >
          <div className="flex items-center justify-between px-2 py-1 border-b border-border">
            <span className="text-[10px] text-text-muted truncate">{cellPeek.colName}</span>
            <button
              onClick={() => setCellPeek(null)}
              className="text-text-muted hover:text-text-primary text-xs px-1 cursor-pointer"
            >
              ✕
            </button>
          </div>
          <textarea
            readOnly
            value={cellPeek.text}
            className="flex-1 bg-bg-tertiary text-text-primary font-mono text-xs p-2 resize-none outline-none border-none"
            onFocus={(e) => e.currentTarget.select()}
          />
        </div>
      )}

      {/* JSON/XML Content Viewer */}
      {contentViewer && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px] flex items-center justify-center"
          onClick={(e) => { if (e.target === e.currentTarget) setContentViewer(null); }}
        >
          <div className="bg-bg-secondary border border-border rounded-xl shadow-2xl flex flex-col overflow-hidden" style={{ width: 700, height: 500 }}>
            <div className="flex items-center justify-between px-4 py-2 border-b border-border shrink-0">
              <div className="flex items-center gap-2">
                <span className="text-xs font-medium text-text-primary">{contentViewer.language.toUpperCase()}</span>
                <span className="text-xs text-text-muted truncate max-w-[400px]">{contentViewer.colName}</span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => {
                    navigator.clipboard.writeText(contentViewer.content);
                  }}
                  className="text-text-muted hover:text-text-primary text-xs px-2 py-0.5 rounded hover:bg-bg-elevated cursor-pointer"
                >
                  Copy
                </button>
                <button
                  onClick={() => setContentViewer(null)}
                  className="text-text-muted hover:text-text-primary text-sm px-1 cursor-pointer"
                >
                  ✕
                </button>
              </div>
            </div>
            <div className="flex-1 overflow-hidden">
              <Editor
                defaultValue={contentViewer.content}
                language={contentViewer.language}
                theme={monacoTheme}
                beforeMount={handleBeforeMount}
                options={{
                  readOnly: true,
                  minimap: { enabled: false },
                  fontSize: 13,
                  folding: true,
                  automaticLayout: true,
                  scrollBeyondLastLine: false,
                  lineNumbers: "on",
                  renderWhitespace: "selection",
                  wordWrap: "on",
                }}
              />
            </div>
          </div>
        </div>
      )}

      {/* Context menu */}
      {contextMenu && (
        <div
          className="popover fixed z-50 min-w-[210px]"
          style={{ left: contextMenu.x, top: contextMenu.y }}
        >
          {contextMenu.cellValue !== undefined && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                setContextMenu(null);
                navigator.clipboard.writeText(cellText(contextMenu.cellValue));
              }}
              className="menu-item"
            >
              Copy cell
            </button>
          )}
          <button
            onClick={(e) => {
              e.stopPropagation();
              setContextMenu(null);
              if (!result) return;
              const header = result.columns.map((c) => c.name).join("\t");
              const rows = result.rows.map((row) =>
                row.map(cellText).join("\t")
              ).join("\n");
              navigator.clipboard.writeText(header + "\n" + rows);
            }}
            className="menu-item"
          >
            Copy with Headers
          </button>
          <button
            onClick={exportToCsv}
            className="menu-item"
          >
            Export to CSV
          </button>
        </div>
      )}
    </div>
  );
});
