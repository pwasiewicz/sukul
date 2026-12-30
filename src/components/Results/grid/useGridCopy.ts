import { type RefObject, useCallback } from "react";
import { generateInsertSql } from "../../../api/tauri";
import { type CopyFormat, type GridSelection, selectionRect } from "./gridModel";
import { useToast } from "../../ToastHost";
import { useTauriCommand } from "../../../hooks/useTauriCommand";
import type { DatabaseEngine, QueryResult } from "../../../types/database";
import { formatError, normalizeError } from "../../../utils/errors";
import { type ResultSlice, toCsv, toJson, toMarkdown, toTsv } from "../../../utils/resultFormat";

interface UseGridCopyOptions {
  result: QueryResult | null;
  engine: DatabaseEngine | undefined;
  /** Nazwa tabeli w Copy as INSERT */
  sourceTable: string | null | undefined;
  selectionRef: RefObject<GridSelection | null>;
}

/** Kopiowanie zaznaczenia (albo calego wyniku) do schowka w wybranym formacie. */
export function useGridCopy({ result, engine, sourceTable, selectionRef }: UseGridCopyOptions) {
  const { runSilent } = useTauriCommand();
  const { showToast } = useToast();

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
  }, [result, selectionRef]);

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

  return { copyText, copyAs };
}
