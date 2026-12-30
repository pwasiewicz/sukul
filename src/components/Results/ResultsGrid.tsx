import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { GridContextMenu } from "./grid/GridContextMenu";
import { BusyOverlay, CellPeekPopup, ContentViewer, ExportProgress } from "./grid/GridOverlays";
import { GridHeader, GridRow } from "./grid/GridRows";
import {
  type CellPeek,
  cellText,
  clamp,
  COL_OVERSCAN,
  COL_STEP,
  type ContentViewerState,
  DEFAULT_COL_WIDTH,
  detectContentLanguage,
  formatContent,
  type GridMenuState,
  type GridSelection,
  HEADER_HEIGHT,
  MIN_COL_WIDTH,
  MOVES,
  OVERSCAN,
  ROW_HEIGHT,
  ROW_NUM_WIDTH,
  SCROLL_STEP,
  selectionRect,
} from "./grid/gridModel";
import { useGridCopy } from "./grid/useGridCopy";
import { useGridExport } from "./grid/useGridExport";
import type { DatabaseEngine, QueryResult } from "../../types/database";
import { needsScaling, scaledScrollTopFor, scaledWindow } from "../../utils/virtualScroll";

interface ResultsGridProps {
  result: QueryResult | null;
  engine?: DatabaseEngine;
  /** Tabela z `SELECT ... FROM t` — nazwa w Copy as INSERT (inaczej placeholder) */
  sourceTable?: string | null;
}

export const ResultsGrid = memo(function ResultsGrid({
  result,
  engine,
  sourceTable,
}: ResultsGridProps) {
  const [selection, setSelection] = useState<GridSelection | null>(null);
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  /** Przeciaganie zaznaczenia: "cell" | "row" (numery wierszy) | "col" (naglowki) */
  const dragRef = useRef<"cell" | "row" | "col" | null>(null);
  const [contentViewer, setContentViewer] = useState<ContentViewerState | null>(null);
  const [contextMenu, setContextMenu] = useState<GridMenuState | null>(null);
  const [startIndex, setStartIndex] = useState(0);
  /** Dokladny scrollTop — tylko dla wyniku wyzszego niz limit wysokosci elementu (scroll skalowany) */
  const [scaledTop, setScaledTop] = useState(0);
  const [colRange, setColRange] = useState<{ start: number; end: number }>({ start: 0, end: 0 });
  const [viewport, setViewport] = useState<{ w: number; h: number }>({ w: 1200, h: 600 });
  const [columnWidths, setColumnWidths] = useState<number[]>([]);
  const [cellPeek, setCellPeek] = useState<CellPeek | null>(null);
  const cellPeekRef = useRef(cellPeek);
  cellPeekRef.current = cellPeek;
  const resultRef = useRef(result);
  resultRef.current = result;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null);
  const setContainer = useCallback((el: HTMLDivElement | null) => {
    containerRef.current = el;
    setContainerEl(el);
  }, []);
  const colgroupRef = useRef<HTMLTableColElement>(null);
  const rafRef = useRef<number | null>(null);
  const clickTimerRef = useRef<number | null>(null);
  const columnWidthsRef = useRef<number[]>([]);
  columnWidthsRef.current = columnWidths;

  const closeContentViewer = useCallback(() => setContentViewer(null), []);
  const closeCellPeek = useCallback(() => setCellPeek(null), []);

  // Reset scroll position and column widths when result changes
  useEffect(() => {
    setStartIndex(0);
    setScaledTop(0);
    setCellPeek(null);
    setContentViewer(null);
    setSelection(null);
    if (containerRef.current) {
      containerRef.current.scrollTop = 0;
      containerRef.current.scrollLeft = 0;
    }
    if (result) {
      const widths = result.columns.map(() => DEFAULT_COL_WIDTH);
      setColumnWidths(widths);
      columnWidthsRef.current = widths;
    }
  }, [result]);

  /** colOffsets[i] = lewa krawedz kolumny i (bez kolumny numerow), colOffsets[n] = suma szerokosci */
  const nCols = result?.columns.length ?? 0;
  const colOffsets = useMemo(() => {
    // Szerokosci moga byc jeszcze z poprzedniego wyniku (reset w efekcie) — brakujace = domyslne
    const offs = [0];
    for (let i = 0; i < nCols; i++) offs.push(offs[i] + (columnWidths[i] ?? DEFAULT_COL_WIDTH));
    return offs;
  }, [columnWidths, nCols]);
  const colOffsetsRef = useRef(colOffsets);
  colOffsetsRef.current = colOffsets;
  const totalTableWidth = ROW_NUM_WIDTH + colOffsets[colOffsets.length - 1];

  // Rozmiar widoku (reaguje na zmiane wysokosci panelu, nie tylko na scroll)
  useEffect(() => {
    if (!containerEl) return;
    const ro = new ResizeObserver(() => {
      setViewport((prev) =>
        prev.w === containerEl.clientWidth && prev.h === containerEl.clientHeight
          ? prev
          : { w: containerEl.clientWidth, h: containerEl.clientHeight }
      );
    });
    ro.observe(containerEl);
    return () => ro.disconnect();
  }, [containerEl]);

  /** Widoczne kolumny wg scrollLeft — okno skokowo co COL_STEP kolumn. */
  const updateColRange = useCallback(() => {
    const el = containerRef.current;
    const offs = colOffsetsRef.current;
    const n = offs.length - 1;
    if (n <= 0) {
      setColRange((prev) => (prev.start === 0 && prev.end === 0 ? prev : { start: 0, end: 0 }));
      return;
    }
    const left = (el?.scrollLeft ?? 0) - ROW_NUM_WIDTH;
    const right = left + (el?.clientWidth ?? 1200);
    let first = 0;
    while (first < n - 1 && offs[first + 1] <= left) first++;
    let last = first;
    while (last < n - 1 && offs[last + 1] < right) last++;
    const start = Math.floor(Math.max(0, first - COL_OVERSCAN) / COL_STEP) * COL_STEP;
    const end = Math.min(n, Math.ceil((last + 1 + COL_OVERSCAN) / COL_STEP) * COL_STEP);
    setColRange((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  }, []);

  // Layout effect: bez klatki z pustym naglowkiem po zmianie wyniku
  useLayoutEffect(() => {
    updateColRange();
  }, [updateColRange, colOffsets, viewport.w, containerEl]);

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
      const col = colgroupRef.current?.querySelector<HTMLElement>(`col[data-c="${colIndex}"]`);
      if (col) col.style.width = newWidth + "px";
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
    if (cellPeekRef.current) setCellPeek(null);
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const container = containerRef.current;
      if (!container) return;
      const total = resultRef.current?.rows.length ?? 0;
      if (needsScaling(total, ROW_HEIGHT)) {
        setScaledTop(container.scrollTop);
      } else {
        const raw = Math.max(0, Math.floor(container.scrollTop / ROW_HEIGHT) - OVERSCAN);
        const newStart = raw - (raw % SCROLL_STEP);
        setStartIndex((prev) => (prev !== newStart ? newStart : prev));
      }
      updateColRange();
    });
  }, [updateColRange]);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [contextMenu]);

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

  /** Pozycja w siatce pod kursorem: komorka, numer wiersza (c = -1) albo nic. */
  const gridPosFromEvent = (e: React.MouseEvent): { r: number; c: number } | null => {
    const td = (e.target as HTMLElement).closest<HTMLTableCellElement>("td[data-c], td[data-rn]");
    const tr = td?.parentElement as HTMLTableRowElement | undefined;
    if (!td || !tr?.dataset.r) return null;
    return { r: Number(tr.dataset.r), c: td.dataset.c !== undefined ? Number(td.dataset.c) : -1 };
  };

  const lastCol = result ? result.columns.length - 1 : 0;
  const lastRow = result ? result.rows.length - 1 : 0;

  // --- Zaznaczenie myszka ---

  useEffect(() => {
    const onUp = () => { dragRef.current = null; };
    window.addEventListener("mouseup", onUp);
    return () => window.removeEventListener("mouseup", onUp);
  }, []);

  const onBodyMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const pos = gridPosFromEvent(e);
    if (!pos) return;
    containerRef.current?.focus({ preventScroll: true });
    const prev = selectionRef.current;
    if (pos.c === -1) {
      dragRef.current = "row";
      setSelection(e.shiftKey && prev
        ? { ar: prev.ar, ac: 0, fr: pos.r, fc: lastCol }
        : { ar: pos.r, ac: 0, fr: pos.r, fc: lastCol });
    } else {
      dragRef.current = "cell";
      setSelection(e.shiftKey && prev
        ? { ...prev, fr: pos.r, fc: pos.c }
        : { ar: pos.r, ac: pos.c, fr: pos.r, fc: pos.c });
    }
    if (e.shiftKey) e.preventDefault(); // bez zaznaczania tekstu
  };

  const onBodyMouseOver = (e: React.MouseEvent) => {
    if (!dragRef.current || dragRef.current === "col") return;
    const pos = gridPosFromEvent(e);
    if (!pos) return;
    const mode = dragRef.current;
    setSelection((prev) => {
      if (!prev) return prev;
      const fc = mode === "row" ? lastCol : pos.c === -1 ? prev.fc : pos.c;
      return prev.fr === pos.r && prev.fc === fc ? prev : { ...prev, fr: pos.r, fc };
    });
  };

  const onHeaderMouseDown = useCallback((e: React.MouseEvent, colIdx: number) => {
    const res = resultRef.current;
    if (e.button !== 0 || !res || res.rows.length === 0) return;
    containerRef.current?.focus({ preventScroll: true });
    dragRef.current = "col";
    const prev = selectionRef.current;
    const lastR = res.rows.length - 1;
    setSelection(e.shiftKey && prev
      ? { ar: 0, ac: prev.ac, fr: lastR, fc: colIdx }
      : { ar: 0, ac: colIdx, fr: lastR, fc: colIdx });
  }, []);

  const onHeaderMouseEnter = useCallback((colIdx: number) => {
    if (dragRef.current !== "col") return;
    setSelection((prev) => (prev && prev.fc !== colIdx ? { ...prev, fc: colIdx } : prev));
  }, []);

  const onBodyClick = (e: React.MouseEvent) => {
    if (e.shiftKey) return;
    const sel = selectionRef.current;
    if (sel && (sel.ar !== sel.fr || sel.ac !== sel.fc)) return; // przeciagniecie — bez podgladu
    const hit = cellFromEvent(e);
    if (hit && result) handleCellClick(hit.td, hit.cell, result.columns[hit.colIdx].name);
  };
  const onBodyDoubleClick = (e: React.MouseEvent) => {
    const hit = cellFromEvent(e);
    if (hit) handleCellDoubleClick(hit.cell);
  };
  const onBodyContextMenu = (e: React.MouseEvent) => {
    const hit = cellFromEvent(e);
    const pos = gridPosFromEvent(e);
    if (pos && pos.c >= 0) {
      // PPM poza zaznaczeniem — zaznacz te komorke (jak w arkuszu)
      const sel = selectionRef.current;
      const rect = sel ? selectionRect(sel) : null;
      if (!rect || pos.r < rect.r0 || pos.r > rect.r1 || pos.c < rect.c0 || pos.c > rect.c1) {
        setSelection({ ar: pos.r, ac: pos.c, fr: pos.r, fc: pos.c });
      }
    }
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

  const { copyText, copyAs } = useGridCopy({ result, engine, sourceTable, selectionRef });

  // --- Klawiatura: Ctrl+C, Ctrl+Shift+C, Ctrl+A, strzalki, Esc ---

  const scrollCellIntoView = useCallback((r: number, c: number) => {
    const el = containerRef.current;
    if (!el) return;
    const viewH = el.clientHeight - HEADER_HEIGHT;
    const total = resultRef.current?.rows.length ?? 0;
    if (needsScaling(total, ROW_HEIGHT)) {
      // Scroll skalowany: pozycja wiersza liczona przez skale
      const first = scaledWindow(el.scrollTop, el.clientHeight, total, ROW_HEIGHT, 0).start;
      const visible = Math.max(1, Math.floor(viewH / ROW_HEIGHT));
      if (r < first) el.scrollTop = scaledScrollTopFor(r, el.clientHeight, total, ROW_HEIGHT);
      else if (r >= first + visible) el.scrollTop = scaledScrollTopFor(r - visible + 1, el.clientHeight, total, ROW_HEIGHT);
    } else {
      const top = r * ROW_HEIGHT;
      const viewTop = el.scrollTop;
      if (top < viewTop) el.scrollTop = top;
      else if (top + ROW_HEIGHT > viewTop + viewH) el.scrollTop = top + ROW_HEIGHT - viewH;
    }
    const widths = columnWidthsRef.current;
    let left = ROW_NUM_WIDTH;
    for (let i = 0; i < c; i++) left += widths[i] ?? DEFAULT_COL_WIDTH;
    const w = widths[c] ?? DEFAULT_COL_WIDTH;
    if (left - ROW_NUM_WIDTH < el.scrollLeft) el.scrollLeft = left - ROW_NUM_WIDTH;
    else if (left + w > el.scrollLeft + el.clientWidth) el.scrollLeft = left + w - el.clientWidth;
  }, []);

  const selectAll = () => {
    if (result && result.rows.length > 0) setSelection({ ar: 0, ac: 0, fr: lastRow, fc: lastCol });
  };

  const onGridKeyDown = (e: React.KeyboardEvent) => {
    if (!result || result.columns.length === 0) return;
    const ctrl = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (ctrl && key === "c") {
      e.preventDefault();
      if (selectionRef.current) void copyAs(e.shiftKey ? "tsv-headers" : "tsv");
      return;
    }
    if (ctrl && key === "a") {
      e.preventDefault();
      selectAll();
      return;
    }
    if (e.key === "Escape") { setSelection(null); return; }

    const mv = MOVES[e.key];
    const sel = selectionRef.current;
    if (!mv || !sel || result.rows.length === 0) return;
    e.preventDefault();
    const [dr, dc] = ctrl ? [Math.sign(mv[0]) * Infinity || 0, Math.sign(mv[1]) * Infinity || 0] : mv;
    const fr = clamp(sel.fr + dr, lastRow);
    const fc = clamp(sel.fc + dc, lastCol);
    setSelection(e.shiftKey ? { ...sel, fr, fc } : { ar: fr, ac: fc, fr, fc });
    scrollCellIntoView(fr, fc);
  };

  const closeContextMenu = useCallback(() => setContextMenu(null), []);
  const { exportProgress, busyMessage, exportToCsv, exportToJson, exportToXlsx } = useGridExport(result, closeContextMenu);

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
      {exportProgress && <ExportProgress {...exportProgress} />}
      {busyMessage && <BusyOverlay message={busyMessage} />}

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
        {selection && (() => {
          const { r0, r1, c0, c1 } = selectionRect(selection);
          const rows = r1 - r0 + 1;
          const cols = c1 - c0 + 1;
          return (
            <span className="ml-auto text-text-muted" title="Ctrl+C copy · Ctrl+Shift+C with headers · right-click for more formats">
              {rows === 1 && cols === 1
                ? `R${r0 + 1} · ${result.columns[c0]?.name}`
                : `${rows.toLocaleString()} × ${cols} selected`}
            </span>
          );
        })()}
      </div>

      {/* Scrollable table with virtual scrolling (wiersze i kolumny) */}
      <div
        ref={setContainer}
        tabIndex={0}
        className="flex-1 overflow-auto outline-none"
        onContextMenu={handleContextMenu}
        onScroll={handleScroll}
        onKeyDown={onGridKeyDown}
      >
        {(() => {
          const totalRows = result.rows.length;
          const nCols = result.columns.length;
          let rowStart: number;
          let rowEnd: number;
          let topSpacer: number;
          let bottomSpacer: number;
          if (needsScaling(totalRows, ROW_HEIGHT)) {
            // Ponad limit wysokosci elementu — scroll skalowany, okno liczone co klatke
            const w = scaledWindow(scaledTop, viewport.h, totalRows, ROW_HEIGHT, OVERSCAN);
            rowStart = w.start;
            rowEnd = w.end;
            topSpacer = w.top;
            bottomSpacer = w.bottom;
          } else {
            const visibleCount = Math.ceil(viewport.h / ROW_HEIGHT) + 2 * OVERSCAN + SCROLL_STEP;
            rowStart = Math.min(startIndex, totalRows);
            rowEnd = Math.min(rowStart + visibleCount, totalRows);
            topSpacer = rowStart * ROW_HEIGHT;
            bottomSpacer = (totalRows - rowEnd) * ROW_HEIGHT;
          }
          const colStart = Math.min(colRange.start, nCols);
          const colEnd = Math.min(Math.max(colRange.end, colStart), nCols);
          const colCount = 1 + (colStart > 0 ? 1 : 0) + (colEnd - colStart) + (colEnd < nCols ? 1 : 0);
          const rect = selection ? selectionRect(selection) : null;
          const visibleRows: React.ReactNode[] = [];
          for (let r = rowStart; r < rowEnd; r++) {
            const inSel = !!rect && r >= rect.r0 && r <= rect.r1;
            visibleRows.push(
              <GridRow
                key={r}
                row={result.rows[r]}
                rowIdx={r}
                selFrom={inSel ? rect!.c0 : -1}
                selTo={inSel ? rect!.c1 : -1}
                colStart={colStart}
                colEnd={colEnd}
              />
            );
          }
          const widths = colOffsets;
          const cols: React.ReactNode[] = [];
          for (let i = colStart; i < colEnd; i++) {
            cols.push(<col key={i} data-c={i} style={{ width: columnWidths[i] ?? DEFAULT_COL_WIDTH }} />);
          }

          return (
            <table className="border-collapse text-sm select-none" style={{ tableLayout: "fixed", width: totalTableWidth }}>
              <colgroup ref={colgroupRef}>
                <col style={{ width: ROW_NUM_WIDTH }} />
                {colStart > 0 && <col style={{ width: widths[colStart] }} />}
                {cols}
                {colEnd < nCols && <col style={{ width: widths[nCols] - widths[colEnd] }} />}
              </colgroup>
              <GridHeader
                columns={result.columns}
                colStart={colStart}
                colEnd={colEnd}
                selC0={rect ? rect.c0 : -1}
                selC1={rect ? rect.c1 : -1}
                onHeaderMouseDown={onHeaderMouseDown}
                onHeaderMouseEnter={onHeaderMouseEnter}
                onResizeStart={handleColumnResizeStart}
              />
              <tbody
                onMouseDown={onBodyMouseDown}
                onMouseOver={onBodyMouseOver}
                onClick={onBodyClick}
                onDoubleClick={onBodyDoubleClick}
                onContextMenu={onBodyContextMenu}
              >
                {topSpacer > 0 && (
                  <tr style={{ height: topSpacer }}>
                    <td colSpan={colCount} />
                  </tr>
                )}
                {visibleRows}
                {bottomSpacer > 0 && (
                  <tr style={{ height: bottomSpacer }}>
                    <td colSpan={colCount} />
                  </tr>
                )}
              </tbody>
            </table>
          );
        })()}
      </div>

      {cellPeek && <CellPeekPopup peek={cellPeek} onClose={closeCellPeek} />}
      {contentViewer && <ContentViewer viewer={contentViewer} onClose={closeContentViewer} />}
      {contextMenu && (
        <GridContextMenu
          menu={contextMenu}
          result={result}
          selection={selection}
          sourceTable={sourceTable}
          canInsert={!!engine}
          onClose={closeContextMenu}
          onCopyText={copyText}
          onCopyAs={copyAs}
          onSelectAll={selectAll}
          onExportCsv={exportToCsv}
          onExportJson={exportToJson}
          onExportXlsx={exportToXlsx}
        />
      )}
    </div>
  );
});
