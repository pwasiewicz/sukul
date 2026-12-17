import type { ColumnMeta } from "../types/database";

/** Fragment wyniku: wybrane kolumny i wiersze (komorki w tej samej kolejnosci co kolumny). */
export interface ResultSlice {
  columns: ColumnMeta[];
  rows: unknown[][];
}

const toText = (v: unknown): string =>
  v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);

export function escapeCsvCell(value: unknown): string {
  const str = toText(value);
  if (str.includes(",") || str.includes('"') || str.includes("\n") || str.includes("\r")) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

/** TSV zgodny z Excelem/Sheets: pola z tabem, nowa linia albo cudzyslowem — w cudzyslowach. NULL = puste. */
function escapeTsvCell(value: unknown): string {
  const str = toText(value);
  return /[\t\n\r"]/.test(str) ? '"' + str.replace(/"/g, '""') + '"' : str;
}

export function toTsv({ columns, rows }: ResultSlice, withHeaders: boolean): string {
  const lines = rows.map((r) => r.map(escapeTsvCell).join("\t"));
  if (withHeaders) lines.unshift(columns.map((c) => escapeTsvCell(c.name)).join("\t"));
  return lines.join("\n");
}

export function toCsvRows(rows: unknown[][], from = 0, to = rows.length): string {
  let csv = "";
  for (let i = from; i < Math.min(to, rows.length); i++) csv += rows[i].map(escapeCsvCell).join(",") + "\r\n";
  return csv;
}

export function toCsv({ columns, rows }: ResultSlice): string {
  return columns.map((c) => escapeCsvCell(c.name)).join(",") + "\r\n" + toCsvRows(rows);
}

/** Unikalne klucze obiektu JSON dla powtarzajacych sie nazw kolumn (id, id → id, id_2). */
function uniqueKeys(columns: ColumnMeta[]): string[] {
  const used = new Map<string, number>();
  return columns.map((c) => {
    const n = (used.get(c.name) ?? 0) + 1;
    used.set(c.name, n);
    return n === 1 ? c.name : `${c.name}_${n}`;
  });
}

/** Klucze obiektow JSON dla kolumn (do eksportu porcjami). */
export const jsonKeys = (columns: ColumnMeta[]): string[] => uniqueKeys(columns);

/** Wiersze [from, to) w formacie identycznym z toJson (wciecie 2, elementy rozdzielone ",\n"). */
export function toJsonRows(rows: unknown[][], keys: string[], from: number, to: number): string {
  const out: string[] = [];
  for (let i = from; i < Math.min(to, rows.length); i++) {
    const r = rows[i];
    const obj = Object.fromEntries(keys.map((k, j) => [k, r[j] ?? null]));
    out.push("  " + JSON.stringify(obj, null, 2).replace(/\n/g, "\n  "));
  }
  return out.join(",\n");
}

export function toJson({ columns, rows }: ResultSlice): string {
  const keys = uniqueKeys(columns);
  const objects = rows.map((r) => Object.fromEntries(keys.map((k, i) => [k, r[i] ?? null])));
  return JSON.stringify(objects, null, 2);
}

export function toMarkdown({ columns, rows }: ResultSlice): string {
  const cell = (v: unknown) =>
    (v === null || v === undefined ? "NULL" : toText(v)).replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");
  const header = "| " + columns.map((c) => cell(c.name)).join(" | ") + " |";
  const sep = "| " + columns.map(() => "---").join(" | ") + " |";
  return [header, sep, ...rows.map((r) => "| " + r.map(cell).join(" | ") + " |")].join("\n");
}
