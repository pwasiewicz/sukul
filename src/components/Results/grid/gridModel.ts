// Siatka wynikow bez Reacta: wymiary, zaznaczenie, tekst komorek.



export const ROW_HEIGHT = 25;
export const OVERSCAN = 20;
/** startIndex zmienia sie skokowo co SCROLL_STEP wierszy — re-render co ~10 wierszy scrolla, nie co piksel */
export const SCROLL_STEP = 10;
export const DEFAULT_COL_WIDTH = 150;
export const ROW_NUM_WIDTH = 60;
export const MIN_COL_WIDTH = 40;
/** Wirtualizacja kolumn: zapas kolumn poza widokiem i skok okna (re-render co COL_STEP kolumn) */
export const COL_OVERSCAN = 3;
export const COL_STEP = 4;
export const HEADER_HEIGHT = 38;

/** Strzalki/PageUp/PageDown: [wiersze, kolumny]. Z Ctrl — skok do krawedzi. */
export const MOVES: Record<string, [number, number]> = {
  ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
  PageUp: [-20, 0], PageDown: [20, 0],
};

export type CopyFormat = "tsv" | "tsv-headers" | "csv" | "json" | "markdown" | "insert" | "columns";

export const clamp = (v: number, max: number) => Math.max(0, Math.min(max, v));

/** Zaznaczenie prostokatne: kotwica (pierwsze klikniecie) + aktywna komorka. */
export interface GridSelection {
  ar: number;
  ac: number;
  fr: number;
  fc: number;
}

export function selectionRect(sel: GridSelection) {
  return {
    r0: Math.min(sel.ar, sel.fr),
    r1: Math.max(sel.ar, sel.fr),
    c0: Math.min(sel.ac, sel.fc),
    c1: Math.max(sel.ac, sel.fc),
  };
}

export interface ContentViewerState {
  content: string;
  language: "json" | "xml";
  colName: string;
}

export function detectContentLanguage(cell: unknown): "json" | "xml" | null {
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

export function formatContent(cell: unknown, lang: "json" | "xml"): string {
  if (lang === "json") {
    const parsed = typeof cell === "object" ? cell : JSON.parse(String(cell));
    return JSON.stringify(parsed, null, 2);
  }
  return String(cell);
}

/** Komorka pokazuje najwyzej tyle znakow — pelna wartosc w podgladzie/kopiowaniu (z result.rows) */
const DISPLAY_MAX = 500;

export function cellText(cell: unknown): string {
  return cell === null ? "NULL" : typeof cell === "object" ? JSON.stringify(cell) : String(cell);
}

/** Tekst do wyswietlenia: bardzo dlugie wartosci obciete (DOM i layout nie mierza megabajtow tekstu). */
export function displayText(cell: unknown): string {
  const text = cellText(cell);
  return text.length > DISPLAY_MAX ? text.slice(0, DISPLAY_MAX) + "…" : text;
}

/** Dymek z pelna wartoscia komorki (pozycja na ekranie). */
export interface CellPeek {
  x: number;
  y: number;
  text: string;
  colName: string;
}

export interface GridMenuState {
  x: number;
  y: number;
  /** Komorka pod kursorem (brak = menu poza komorka) */
  cellValue?: unknown;
}
