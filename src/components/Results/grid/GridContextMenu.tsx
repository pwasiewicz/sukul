import {
  cellText,
  type CopyFormat,
  type GridMenuState,
  type GridSelection,
  selectionRect,
} from "./gridModel";
import type { QueryResult } from "../../../types/database";

interface GridContextMenuProps {
  menu: GridMenuState;
  result: QueryResult;
  selection: GridSelection | null;
  sourceTable: string | null | undefined;
  /** Copy as INSERT wymaga znanego silnika */
  canInsert: boolean;
  onClose: () => void;
  onCopyText: (text: string, what: string) => Promise<void>;
  onCopyAs: (format: CopyFormat) => Promise<void>;
  onSelectAll: () => void;
  onExportCsv: (e: React.MouseEvent) => void;
  onExportJson: (e: React.MouseEvent) => void;
  onExportXlsx: (e: React.MouseEvent) => void;
}

/** Menu PPM siatki: kopiowanie zaznaczenia i eksport calego wyniku. */
export function GridContextMenu({
  menu,
  result,
  selection,
  sourceTable,
  canInsert,
  onClose,
  onCopyText,
  onCopyAs,
  onSelectAll,
  onExportCsv,
  onExportJson,
  onExportXlsx,
}: GridContextMenuProps) {
  const slice = selection ? selectionRect(selection) : null;
  const scope = slice
    ? `${(slice.r1 - slice.r0 + 1).toLocaleString()} row${slice.r1 !== slice.r0 ? "s" : ""} × ${slice.c1 - slice.c0 + 1} col${slice.c1 !== slice.c0 ? "s" : ""}`
    : `all ${result.rows.length.toLocaleString()} rows`;
  const item = (label: string, action: () => void, shortcut?: string, disabled?: boolean) => (
    <button
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onClose();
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
      style={{ left: Math.min(menu.x, window.innerWidth - 260), top: Math.min(menu.y, window.innerHeight - 440) }}
    >
      {menu.cellValue !== undefined && item("Copy cell", () => void onCopyText(cellText(menu.cellValue), "cell"))}
      <div className="px-2.5 pt-1 pb-0.5 text-[10.5px] text-text-muted select-none">Copy {scope}</div>
      {item("Copy", () => void onCopyAs("tsv"), "Ctrl+C")}
      {item("Copy with headers", () => void onCopyAs("tsv-headers"), "Ctrl+Shift+C")}
      {item("Copy as CSV", () => void onCopyAs("csv"))}
      {item("Copy as JSON", () => void onCopyAs("json"))}
      {item("Copy as Markdown", () => void onCopyAs("markdown"))}
      {item(
        `Copy as INSERT${sourceTable ? ` (${sourceTable.length > 24 ? sourceTable.slice(0, 23) + "…" : sourceTable})` : ""}`,
        () => void onCopyAs("insert"),
        undefined,
        !canInsert
      )}
      {item("Copy column names", () => void onCopyAs("columns"))}
      <div className="menu-separator" />
      <button onClick={onExportCsv} className="menu-item">Export all to CSV…</button>
      <button onClick={onExportJson} className="menu-item">Export all to JSON…</button>
      <button onClick={onExportXlsx} className="menu-item">Export all to Excel (.xlsx)…</button>
      <div className="menu-separator" />
      {item("Select all", onSelectAll, "Ctrl+A")}
    </div>
  );
}
