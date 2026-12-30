import { type RefObject, useCallback, useRef, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import { renameDatabase } from "../../../api/tauri";
import { useToast } from "../../ToastHost";
import { engineName } from "../../ui/EngineBadge";
import { useTauriCommand } from "../../../hooks/useTauriCommand";
import type { DatabaseEngine, DbTreeNode } from "../../../types/database";
import { emitDatabaseRenamed } from "../../../utils/databaseEvents";
import { canRenameDatabase } from "../../../utils/engineCapabilities";

export interface RenameState {
  id: string;
  /** Wezel z chwili rozpoczecia — do zapisu folderu, gdy edycje przerwie F2 na innym wierszu. */
  node: DbTreeNode;
  busy: boolean;
}

interface UseTreeRenameOptions {
  treeContainerRef: RefObject<HTMLDivElement | null>;
  onRenameFolder: (folderId: string, newName: string) => void;
  isProductionConnection: (workspaceId: string | undefined) => boolean;
  setActiveNodeId: (id: string) => void;
  reloadServerAfterDatabaseChange: (
    workspaceId: string,
    connectionId: string,
    engine: DatabaseEngine | undefined,
    databases: string[]
  ) => void;
}

/** Edycja nazwy w wierszu: folder workspace albo baza (PG, MSSQL). */
export function useTreeRename({
  treeContainerRef,
  onRenameFolder,
  isProductionConnection,
  setActiveNodeId,
  reloadServerAfterDatabaseChange,
}: UseTreeRenameOptions) {
  const { showToast } = useToast();
  const { run } = useTauriCommand();
  // Edycja nazwy w wierszu (F2): stan do renderu, ref do synchronicznych sprawdzen
  // (blur po Escape/Enter i w trakcie ask() nie moze zatwierdzic drugi raz)
  const [renaming, setRenaming] = useState<RenameState | null>(null);
  const renamingRef = useRef<RenameState | null>(null);
  // Wpisany tekst - wiersz wirtualizowany odmontowuje sie przy przewijaniu (bez blur)
  const renameDraftRef = useRef<string | null>(null);

  const setRename = useCallback((next: RenameState | null) => {
    if (next?.id !== renamingRef.current?.id) renameDraftRef.current = null;
    renamingRef.current = next;
    setRenaming(next);
  }, []);

  const setRenameDraft = useCallback((value: string) => {
    renameDraftRef.current = value;
  }, []);

  /** F2 / "Rename": nazwa bazy (PG, MSSQL) albo folderu workspace edytowana w wierszu. */
  const startRename = useCallback(
    (node: DbTreeNode) => {
      const cur = renamingRef.current;
      if (cur?.busy) return;
      const canStart =
        (node.type === "folder" && !!node.meta?.workspaceId) ||
        (node.type === "database" && !!node.meta?.connectionId && !!node.meta.database);
      if (!canStart || cur?.id === node.id) return;
      if (node.type === "database" && !canRenameDatabase(node.meta?.engine)) {
        showToast(`${engineName(node.meta?.engine)} cannot rename a database`, "warning", 3000);
        return;
      }
      // Pole innego wiersza znika bez blur: folder zapisuje wpisany tekst (jak blur), baza — anuluje
      if (cur && cur.node.type === "folder") {
        const draft = renameDraftRef.current?.trim();
        if (draft && draft !== cur.node.name) onRenameFolder(cur.node.meta!.workspaceId!, draft);
      }
      setRename({ id: node.id, node, busy: false });
    },
    [setRename, showToast, onRenameFolder]
  );

  /** `value` = null: anulowanie (Escape, a dla bazy takze blur). Blad serwera zostawia pole do poprawki. */
  const submitRename = useCallback(
    async (node: DbTreeNode, value: string | null) => {
      const cur = renamingRef.current;
      if (!cur || cur.id !== node.id || cur.busy) return;
      const finish = () => {
        setRename(null);
        treeContainerRef.current?.focus();
      };
      const name = value?.trim();
      const original = node.type === "database" ? (node.meta?.database ?? node.name) : node.name;
      if (!name || name === original) return finish();

      if (node.type === "folder") {
        onRenameFolder(node.meta!.workspaceId!, name);
        return finish();
      }
      const meta = node.meta;
      if (node.type !== "database" || !meta?.connectionId || !meta.workspaceId || !meta.database) return finish();
      const { connectionId, workspaceId, database, engine } = meta;

      // busy przed ask(): blur pola przy otwarciu okna nie zatwierdzi drugi raz
      setRename({ id: node.id, node, busy: true });
      if (isProductionConnection(workspaceId)) {
        const ok = await ask(`Rename database "${database}" to "${name}" on a production connection?`, {
          title: "Rename database",
          kind: "warning",
        });
        if (!ok) return finish();
      }
      try {
        await run("renameDatabase", () => renameDatabase(connectionId, database, name));
      } catch {
        // toast z useTauriCommand; pole zostaje do poprawki
        setRename({ id: node.id, node, busy: false });
        return;
      }
      // Odbiorcy: metadane podpowiedzi, indeks Ctrl+T, karty i selektor bazy edytora
      emitDatabaseRenamed({ connectionId, workspaceId, from: database, to: name });
      showToast(`Database "${database}" renamed to "${name}"`, "success", 3000);
      setActiveNodeId(`db-${workspaceId}-${name}`);
      finish();
      reloadServerAfterDatabaseChange(workspaceId, connectionId, engine, [database]);
    },
    [
      setRename,
      onRenameFolder,
      isProductionConnection,
      run,
      showToast,
      reloadServerAfterDatabaseChange,
      setActiveNodeId,
      treeContainerRef,
    ]
  );

  return { renaming, renameDraftRef, setRenameDraft, startRename, submitRename };
}
