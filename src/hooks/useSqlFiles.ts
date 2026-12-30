import { type RefObject, useCallback, useState } from "react";
import { ask, open, save } from "@tauri-apps/plugin-dialog";
import { fileSize, readFileRaw, writeFile } from "../api/tauri";
import type { SqlEditorHandle } from "../components/Editor/SqlEditor";
import { useToast } from "../components/ToastHost";
import { useTabs } from "./useTabs";
import { useTauriCommand } from "./useTauriCommand";
import type { EditorTab } from "../types/database";
import { formatError, normalizeError } from "../utils/errors";

const LARGE_FILE_THRESHOLD = 5 * 1024 * 1024; // 5MB — Monaco: disable syntax
const TEXTAREA_THRESHOLD = 50 * 1024 * 1024; // 50MB — skip Monaco, use textarea

interface UseSqlFilesOptions {
  activeTab: EditorTab | null;
  activeConnections: Map<string, string>;
  editorRef: RefObject<SqlEditorHandle | null>;
  createTab: ReturnType<typeof useTabs>["createTab"];
  updateTab: ReturnType<typeof useTabs>["updateTab"];
}

/** Otwieranie i zapis plikow SQL (tryb edytora wg rozmiaru pliku). */
export function useSqlFiles({ activeTab, activeConnections, editorRef, createTab, updateTab }: UseSqlFilesOptions) {
  const { showToast } = useToast();
  const { runSilent } = useTauriCommand();
  const [isOpeningFile, setIsOpeningFile] = useState(false);

  const handleOpenSql = useCallback(async () => {
    const filePath = await open({
      filters: [{ name: "SQL", extensions: ["sql"] }],
    });
    if (!filePath) return;

    const selected = Array.isArray(filePath) ? filePath[0] : filePath;
    if (!selected) return;
    const path = typeof selected === "string" ? selected : (selected as { path: string }).path;
    if (!path) return;

    // Find a connection context before doing IO
    let wsId: string | null = null;
    if (activeTab) {
      wsId = activeTab.workspaceId;
    } else {
      const firstKey = activeConnections.keys().next();
      if (!firstKey.done) wsId = firstKey.value;
    }

    if (!wsId) {
      showToast("No active connection. Connect to a database first.", "warning", 2500);
      return;
    }

    // Check file size before loading
    const size = await runSilent("fileSize", () => fileSize(path));
    const sizeMB = (size / (1024 * 1024)).toFixed(1);
    const isLarge = size > LARGE_FILE_THRESHOLD;
    const useTextarea = size > TEXTAREA_THRESHOLD;

    if (isLarge) {
      const msg = useTextarea
        ? `File is ${sizeMB} MB. It will open in textarea mode (without Monaco). Open?`
        : `File is ${sizeMB} MB. Syntax highlighting will be disabled. Open?`;
      const confirmed = await ask(msg, { title: "Large file", kind: "warning" });
      if (!confirmed) return;
    }

    setIsOpeningFile(true);
    try {
      // Raw bytes over IPC for large files — bypasses JSON serialization
      const buffer = await runSilent("readFileRaw", () => readFileRaw(path));
      const content = new TextDecoder("utf-8").decode(buffer);
      const fileName = path.split(/[/\\]/).pop() ?? "query.sql";
      const newTabId = createTab(wsId, { sql: content, title: fileName, isLargeFile: isLarge, useTextarea });
      updateTab(newTabId, { filePath: path });
    } catch (e) {
      const err = normalizeError(e, "Failed to load file");
      showToast(`Failed to load file: ${formatError(err)}`, "error", 3500);
    } finally {
      setIsOpeningFile(false);
    }
  }, [activeTab, activeConnections, createTab, updateTab, showToast, runSilent]);

  // --- Save / Save As ---

  const handleSaveAs = useCallback(async () => {
    if (!activeTab) return;

    const filePath = await save({
      defaultPath: activeTab.filePath ?? activeTab.title,
      filters: [{ name: "SQL", extensions: ["sql"] }],
    });
    if (!filePath) return;

    const content = editorRef.current?.getContent() ?? activeTab.sqlContent;
    await runSilent(
      "writeFile",
      () => writeFile(filePath, content)
    );

    const fileName = filePath.split(/[/\\]/).pop() ?? "query.sql";
    updateTab(activeTab.id, { filePath, title: fileName });
  }, [activeTab, updateTab, runSilent, editorRef]);

  const handleSave = useCallback(async () => {
    if (!activeTab) return;

    if (!activeTab.filePath) {
      handleSaveAs();
      return;
    }

    const content = editorRef.current?.getContent() ?? activeTab.sqlContent;
    await runSilent(
      "writeFile",
      () => writeFile(activeTab.filePath!, content)
    );
  }, [activeTab, handleSaveAs, runSilent, editorRef]);

  return { isOpeningFile, handleOpenSql, handleSave, handleSaveAs };
}
