import { useCallback, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { exportXlsx, writeFileRaw } from "../../../api/tauri";
import { useToast } from "../../ToastHost";
import { useTauriCommand } from "../../../hooks/useTauriCommand";
import type { QueryResult } from "../../../types/database";
import { formatError, normalizeError } from "../../../utils/errors";
import { escapeCsvCell, jsonKeys, toCsvRows, toJsonRows } from "../../../utils/resultFormat";

/** Eksport porcjami (UI nie zamarza, pasek postepu) */
const EXPORT_CHUNK = 2000;

/** Eksport calego wyniku do pliku (CSV/JSON porcjami, XLSX w Rust). `onStart` — zamkniecie menu (stabilny). */
export function useGridExport(result: QueryResult | null, onStart: () => void) {
  const { runSilent } = useTauriCommand();
  const { showToast } = useToast();
  const [exportProgress, setExportProgress] = useState<{ current: number; total: number } | null>(null);
  const [busyMessage, setBusyMessage] = useState<string | null>(null);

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
      onStart();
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
    [result, exportChunked, showToast, onStart]
  );

  const exportToJson = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    onStart();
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
  }, [result, exportChunked, showToast, onStart]);

  const exportToXlsx = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    onStart();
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
  }, [result, runSilent, showToast, onStart]);

  return { exportProgress, busyMessage, exportToCsv, exportToJson, exportToXlsx };
}
