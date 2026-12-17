import { memo, useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo, lazy, Suspense } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import type { DatabaseEngine, QueryResult } from "../../types/database";
import { exportXlsx, generateInsertSql, writeFileRaw } from "../../api/tauri";
import { useToast } from "../ToastHost";
import { formatError, normalizeError } from "../../utils/errors";
import { escapeCsvCell, jsonKeys, toCsv, toCsvRows, toJson, toJsonRows, toMarkdown, toTsv, type ResultSlice } from "../../utils/resultFormat";
import { needsScaling, scaledScrollTopFor, scaledWindow } from "../../utils/virtualScroll";
import { useTauriCommand } from "../../hooks/useTauriCommand";

// Monaco tylko dla podgladu JSON/XML — osobny chunk
const ReadOnlyCodeViewer = lazy(() => import("./ReadOnlyCodeViewer"));

interface ResultsGridProps {
  result: QueryResult | null;
  engine?: DatabaseEngine;
  /** Tabela z `SELECT ... FROM t` — nazwa w Copy as INSERT (inaczej placeholder) */
  sourceTable?: string | null;
  isLoading: boolean;
  onCancel?: () => void;
  isCancelling?: boolean;
}

type CopyFormat = "tsv" | "tsv-headers" | "csv" | "json" | "markdown" | "insert" | "columns";

/** Strzalki/PageUp/PageDown: [wiersze, kolumny]. Z Ctrl — skok do krawedzi. */
const MOVES: Record<string, [number, number]> = {
  ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
  PageUp: [-20, 0], PageDown: [20, 0],
};

const clamp = (v: number, max: number) => Math.max(0, Math.min(max, v));

/** Zaznaczenie prostokatne: kotwica (pierwsze klikniecie) + aktywna komorka. */
interface GridSelection {
  ar: number;
  ac: number;
  fr: number;
  fc: number;
}

function selectionRect(sel: GridSelection) {
  return {
    r0: Math.min(sel.ar, sel.fr),
    r1: Math.max(sel.ar, sel.fr),
    c0: Math.min(sel.ac, sel.fc),
    c1: Math.max(sel.ac, sel.fc),
  };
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
/** Wirtualizacja kolumn: zapas kolumn poza widokiem i skok okna (re-render co COL_STEP kolumn) */
const COL_OVERSCAN = 3;
const COL_STEP = 4;
/** Komorka pokazuje najwyzej tyle znakow — pelna wartosc w podgladzie/kopiowaniu (z result.rows) */
const DISPLAY_MAX = 500;
/** Eksport porcjami (UI nie zamarza, pasek postepu) */
const EXPORT_CHUNK = 2000;

function cellText(cell: unknown): string {
  return cell === null ? "NULL" : typeof cell === "object" ? JSON.stringify(cell) : String(cell);
}

/** Tekst do wyswietlenia: bardzo dlugie wartosci obciete (DOM i layout nie mierza megabajtow tekstu). */
function displayText(cell: unknown): string {
  const text = cellText(cell);
  return text.length > DISPLAY_MAX ? text.slice(0, DISPLAY_MAX) + "…" : text;
}

const CELL_CLASS =
  "px-2 py-1 border-r border-border/40 whitespace-nowrap overflow-hidden text-ellipsis text-text-primary font-mono text-xs cursor-default";
const CELL_CLASS_SELECTED = CELL_CLASS + " bg-accent/25";
const HEADER_HEIGHT = 38;

/** Wiersz memo: przy scrollu montuja sie tylko nowe wiersze, reszta to cache hit (tablica wiersza ma stala tozsamosc).
 *  Zaznaczenie przekazywane jako prymitywy (selFrom/selTo = -1 poza zaznaczeniem) — wiersze poza nim sie nie renderuja.
 *  Zdarzenia komorek obsluguje delegacja na <tbody> (data-r / data-c) — zero closure per komorka. */
const GridRow = memo(function GridRow({
  row,
  rowIdx,
  selFrom,
  selTo,
  colStart,
  colEnd,
}: {
  row: unknown[];
  rowIdx: number;
  selFrom: number;
  selTo: number;
  /** Renderowane kolumny [colStart, colEnd) — reszta to komorki-odstepy */
  colStart: number;
  colEnd: number;
}) {
  const cells: React.ReactNode[] = [];
  for (let colIdx = colStart; colIdx < colEnd; colIdx++) {
    const cell = row[colIdx];
    cells.push(
      <td
        key={colIdx}
        data-c={colIdx}
        className={colIdx >= selFrom && colIdx <= selTo ? CELL_CLASS_SELECTED : CELL_CLASS}
      >
        {cell === null ? <span className="text-text-muted italic">NULL</span> : displayText(cell)}
      </td>
    );
  }
  return (
    <tr data-r={rowIdx} className="hover:bg-accent/10 border-b border-border/40">
      <td
        data-rn=""
        className={`px-2 py-1 border-r border-border/40 text-[11px] text-right tabular-nums cursor-pointer ${selFrom >= 0 ? "bg-accent/15 text-text-primary" : "text-text-muted"}`}
      >
        {rowIdx + 1}
      </td>
      {colStart > 0 && <td />}
      {cells}
      {colEnd < row.length && <td />}
    </tr>
  );
});

/** Naglowek memo: przy przeciaganiu zaznaczenia po wierszach nie przerysowuje wszystkich <th>. */
const GridHeader = memo(function GridHeader({
  columns,
  colStart,
  colEnd,
  selC0,
  selC1,
  onHeaderMouseDown,
  onHeaderMouseEnter,
  onResizeStart,
}: {
  columns: QueryResult["columns"];
  colStart: number;
  colEnd: number;
  /** Zaznaczone kolumny (-1 = brak zaznaczenia) */
  selC0: number;
  selC1: number;
  onHeaderMouseDown: (e: React.MouseEvent, colIdx: number) => void;
  onHeaderMouseEnter: (colIdx: number) => void;
  onResizeStart: (e: React.MouseEvent, colIdx: number) => void;
}) {
  const ths: React.ReactNode[] = [];
  for (let colIdx = colStart; colIdx < colEnd; colIdx++) {
    const col = columns[colIdx];
    ths.push(
      <th
        key={colIdx}
        className={`border-b border-r border-border px-2 py-1 text-left text-text-primary font-semibold text-xs whitespace-nowrap relative group cursor-pointer
          ${colIdx >= selC0 && colIdx <= selC1 ? "bg-bg-elevated" : "bg-bg-secondary"}`}
        onMouseDown={(e) => onHeaderMouseDown(e, colIdx)}
        onMouseEnter={() => onHeaderMouseEnter(colIdx)}
        title={`${col.name} — click to select column`}
      >
        <div className="flex flex-col overflow-hidden text-ellipsis">
          <span>{col.name}</span>
          <span className="text-text-muted text-[10px] font-normal">{col.data_type}</span>
        </div>
        {/* Resize handle */}
        <div
          onMouseDown={(e) => onResizeStart(e, colIdx)}
          className="absolute top-0 right-0 w-[5px] h-full cursor-col-resize hover:bg-accent/50 active:bg-accent"
        />
      </th>
    );
  }
  return (
    <thead className="sticky top-0 z-10">
      <tr>
        <th className="bg-bg-secondary border-b border-r border-border px-2 py-1 text-right text-text-muted font-medium text-[11px] whitespace-nowrap">
          #
        </th>
        {colStart > 0 && <th className="bg-bg-secondary border-b border-border" />}
        {ths}
        {colEnd < columns.length && <th className="bg-bg-secondary border-b border-border" />}
      </tr>
    </thead>
  );
});

export const ResultsGrid = memo(function ResultsGrid({
  result,
  engine,
  sourceTable,
  isLoading,
  onCancel,
  isCancelling = false,
}: ResultsGridProps) {
  const { runSilent } = useTauriCommand();
  const { showToast } = useToast();
  const [selection, setSelection] = useState<GridSelection | null>(null);
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  /** Przeciaganie zaznaczenia: "cell" | "row" (numery wierszy) | "col" (naglowki) */
  const dragRef = useRef<"cell" | "row" | "col" | null>(null);
  const [contentViewer, setContentViewer] = useState<ContentViewerState | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; cellValue?: unknown } | null>(null);
  const [exportProgress, setExportProgress] = useState<{ current: number; total: number } | null>(null);
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [startIndex, setStartIndex] = useState(0);
  /** Dokladny scrollTop — tylko dla wyniku wyzszego niz limit wysokosci elementu (scroll skalowany) */
  const [scaledTop, setScaledTop] = useState(0);
  const [colRange, setColRange] = useState<{ start: number; end: number }>({ start: 0, end: 0 });
  const [viewport, setViewport] = useState<{ w: number; h: number }>({ w: 1200, h: 600 });
  const [columnWidths, setColumnWidths] = useState<number[]>([]);
  const [cellPeek, setCellPeek] = useState<{ x: number; y: number; text: string; colName: string } | null>(null);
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

  // --- Dane zaznaczenia i kopiowanie ---

  /** Zaznaczony prostokat; bez zaznaczenia — caly wynik. */
  const getSlice = useCallback((): ResultSlice | null => {
    if (!result) return null;
    const sel = selectionRef.current;
    if (!sel) return { columns: result.columns, rows: result.rows };
    const { r0, r1, c0, c1 } = selectionRect(sel);
    const full = c0 === 0 && c1 === result.columns.length - 1;
    const rows = result.rows.slice(r0, r1 + 1);
    return {
      columns: result.columns.slice(c0, c1 + 1),
      rows: full ? rows : rows.map((r) => r.slice(c0, c1 + 1)),
    };
  }, [result]);

  const copyText = useCallback(async (text: string, what: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showToast(`Copied ${what}`, "success", 1500);
    } catch {
      showToast("Clipboard write failed", "error");
    }
  }, [showToast]);

  const copyAs = useCallback(async (format: CopyFormat) => {
    const slice = getSlice();
    if (!slice) return;
    const n = slice.rows.length;
    const what = `${n.toLocaleString()} row${n !== 1 ? "s" : ""}`;
    switch (format) {
      case "tsv": return copyText(toTsv(slice, false), what);
      case "tsv-headers": return copyText(toTsv(slice, true), `${what} with headers`);
      case "csv": return copyText(toCsv(slice), `${what} as CSV`);
      case "json": return copyText(toJson(slice), `${what} as JSON`);
      case "markdown": return copyText(toMarkdown(slice), `${what} as Markdown`);
      case "columns": return copyText(slice.columns.map((c) => c.name).join(", "), "column names");
      case "insert": {
        if (!engine) return;
        try {
          const sql = await runSilent("generateInsertSql", () =>
            generateInsertSql(engine, sourceTable || "table_name", slice.columns, slice.rows)
          );
          return copyText(sql, `${what} as INSERT`);
        } catch (err) {
          showToast(`Failed to generate INSERT: ${formatError(normalizeError(err))}`, "error", 3500);
        }
      }
    }
  }, [getSlice, copyText, engine, sourceTable, runSilent, showToast]);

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
      if (result.rows.length > 0) setSelection({ ar: 0, ac: 0, fr: lastRow, fc: lastCol });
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

  // --- Eksport do pliku (caly wynik) ---

  /** Tresc budowana porcjami (UI nie zamarza, postep), zapis surowymi bajtami — bez JSON-a w IPC. */
  const exportChunked = useCallback(
    async (filePath: string, total: number, head: string, chunk: (from: number, to: number) => string, tail: string) => {
      const showProgress = total > EXPORT_CHUNK;
      if (showProgress) setExportProgress({ current: 0, total });
      try {
        const enc = new TextEncoder();
        const parts: Uint8Array[] = [enc.encode(head)];
        for (let from = 0; from < total; from += EXPORT_CHUNK) {
          const to = Math.min(total, from + EXPORT_CHUNK);
          parts.push(enc.encode(chunk(from, to)));
          if (showProgress) {
            setExportProgress({ current: to, total });
            await new Promise((r) => setTimeout(r, 0));
          }
        }
        parts.push(enc.encode(tail));
        const bytes = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
        let pos = 0;
        for (const p of parts) {
          bytes.set(p, pos);
          pos += p.length;
        }
        await runSilent("writeFile", () => writeFileRaw(filePath, bytes));
        return true;
      } catch (err) {
        showToast(`Export failed: ${formatError(normalizeError(err))}`, "error", 3500);
        return false;
      } finally {
        if (showProgress) setExportProgress(null);
      }
    },
    [runSilent, showToast]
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

      const header = result.columns.map((c) => escapeCsvCell(c.name)).join(",") + "\r\n";
      if (await exportChunked(filePath, result.rows.length, header, (from, to) => toCsvRows(result.rows, from, to), "")) {
        showToast("Exported to CSV", "success");
      }
    },
    [result, exportChunked, showToast]
  );

  const exportToJson = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    setContextMenu(null);
    if (!result) return;
    const filePath = await save({ defaultPath: "export.json", filters: [{ name: "JSON", extensions: ["json"] }] });
    if (!filePath) return;
    const keys = jsonKeys(result.columns);
    const empty = result.rows.length === 0;
    // Wynik identyczny z JSON.stringify(obiekty, null, 2)
    const ok = await exportChunked(
      filePath,
      result.rows.length,
      empty ? "[]" : "[\n",
      (from, to) => (from > 0 ? ",\n" : "") + toJsonRows(result.rows, keys, from, to),
      empty ? "" : "\n]"
    );
    if (ok) showToast("Exported to JSON", "success");
  }, [result, exportChunked, showToast]);

  const exportToXlsx = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    setContextMenu(null);
    if (!result) return;
    const filePath = await save({ defaultPath: "export.xlsx", filters: [{ name: "Excel", extensions: ["xlsx"] }] });
    if (!filePath) return;
    setBusyMessage("Exporting Excel…");
    try {
      await runSilent("exportXlsx", () => exportXlsx(filePath, result.columns, result.rows));
      showToast("Exported to Excel", "success");
    } catch (err) {
      showToast(`Export failed: ${formatError(normalizeError(err))}`, "error", 3500);
    } finally {
      setBusyMessage(null);
    }
  }, [result, runSilent, showToast]);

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

      {busyMessage && (
        <div className="absolute inset-0 z-30 bg-bg-tertiary/80 flex items-center justify-center gap-2">
          <div className="w-4 h-4 border-2 border-accent border-t-transparent rounded-full animate-spin" />
          <span className="text-text-primary text-sm">{busyMessage}</span>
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
              <Suspense fallback={null}>
                <ReadOnlyCodeViewer content={contentViewer.content} language={contentViewer.language} />
              </Suspense>
            </div>
          </div>
        </div>
      )}

      {/* Context menu */}
      {contextMenu && (() => {
        const slice = selection ? selectionRect(selection) : null;
        const scope = slice
          ? `${(slice.r1 - slice.r0 + 1).toLocaleString()} row${slice.r1 !== slice.r0 ? "s" : ""} × ${slice.c1 - slice.c0 + 1} col${slice.c1 !== slice.c0 ? "s" : ""}`
          : `all ${result.rows.length.toLocaleString()} rows`;
        const item = (label: string, action: () => void, shortcut?: string, disabled?: boolean) => (
          <button
            disabled={disabled}
            onClick={(e) => {
              e.stopPropagation();
              setContextMenu(null);
              action();
            }}
            className="menu-item disabled:opacity-40 disabled:pointer-events-none"
          >
            <span>{label}</span>
            {shortcut && <span className="menu-shortcut">{shortcut}</span>}
          </button>
        );
        return (
          <div
            className="popover fixed z-50 min-w-[240px]"
            style={{ left: Math.min(contextMenu.x, window.innerWidth - 260), top: Math.min(contextMenu.y, window.innerHeight - 440) }}
          >
            {contextMenu.cellValue !== undefined && item("Copy cell", () => void copyText(cellText(contextMenu.cellValue), "cell"))}
            <div className="px-2.5 pt-1 pb-0.5 text-[10.5px] text-text-muted select-none">Copy {scope}</div>
            {item("Copy", () => void copyAs("tsv"), "Ctrl+C")}
            {item("Copy with headers", () => void copyAs("tsv-headers"), "Ctrl+Shift+C")}
            {item("Copy as CSV", () => void copyAs("csv"))}
            {item("Copy as JSON", () => void copyAs("json"))}
            {item("Copy as Markdown", () => void copyAs("markdown"))}
            {item(
              `Copy as INSERT${sourceTable ? ` (${sourceTable.length > 24 ? sourceTable.slice(0, 23) + "…" : sourceTable})` : ""}`,
              () => void copyAs("insert"),
              undefined,
              !engine
            )}
            {item("Copy column names", () => void copyAs("columns"))}
            <div className="menu-separator" />
            <button onClick={exportToCsv} className="menu-item">Export all to CSV…</button>
            <button onClick={exportToJson} className="menu-item">Export all to JSON…</button>
            <button onClick={exportToXlsx} className="menu-item">Export all to Excel (.xlsx)…</button>
            <div className="menu-separator" />
            {item("Select all", () => result.rows.length > 0 && setSelection({ ar: 0, ac: 0, fr: lastRow, fc: lastCol }), "Ctrl+A")}
          </div>
        );
      })()}
    </div>
  );
});
