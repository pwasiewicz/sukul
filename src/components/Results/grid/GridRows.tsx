// Wiersz i naglowek siatki (memo).

import { memo } from "react";
import { displayText } from "./gridModel";
import type { QueryResult } from "../../../types/database";

const CELL_CLASS =
  "px-2 py-1 border-r border-border/40 whitespace-nowrap overflow-hidden text-ellipsis text-text-primary font-mono text-xs cursor-default";
const CELL_CLASS_SELECTED = CELL_CLASS + " bg-accent/25";

/** Wiersz memo: przy scrollu montuja sie tylko nowe wiersze, reszta to cache hit (tablica wiersza ma stala tozsamosc).
 *  Zaznaczenie przekazywane jako prymitywy (selFrom/selTo = -1 poza zaznaczeniem) — wiersze poza nim sie nie renderuja.
 *  Zdarzenia komorek obsluguje delegacja na <tbody> (data-r / data-c) — zero closure per komorka. */
export const GridRow = memo(function GridRow({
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
export const GridHeader = memo(function GridHeader({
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
