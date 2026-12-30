import { lazy, Suspense, useCallback, useState } from "react";
import { dropDatabase } from "../../../api/tauri";
import { invalidateSchemaCache } from "../../Editor/schemaMetadata";
import { DropDatabaseDialog } from "../DropDatabaseDialog";
import { useToast } from "../../ToastHost";
import { useTauriCommand } from "../../../hooks/useTauriCommand";
import type { DatabaseEngine, DbTreeNode, WorkspaceItem } from "../../../types/database";
import { canBackupDatabase } from "../../../utils/engineCapabilities";
import { findWorkspaceItem } from "../../../utils/workspace";

// Okno restore (z przegladarka plikow serwera) ladowane dopiero przy otwarciu
const RestoreDatabaseDialog = lazy(() =>
  import("../RestoreDatabaseDialog").then((m) => ({ default: m.RestoreDatabaseDialog }))
);

// Backup do pliku (pg_dump, mysqldump) — tez dopiero przy otwarciu
const BackupDatabaseDialog = lazy(() =>
  import("../Backup/BackupDatabaseDialog").then((m) => ({ default: m.BackupDatabaseDialog }))
);

// Monitor aktywnosci serwera — tez dopiero przy otwarciu
const ActivityMonitorDialog = lazy(() =>
  import("../Activity/ActivityMonitorDialog").then((m) => ({ default: m.ActivityMonitorDialog }))
);

interface ActivityTarget {
  connectionId: string;
  workspaceId: string;
  engine: DatabaseEngine | undefined;
  serverLabel: string;
}

interface BackupTarget {
  connectionId: string;
  workspaceId: string;
  engine: "postgres" | "mysql";
  serverLabel: string;
  database: string;
}

interface RestoreTarget {
  connectionId: string;
  workspaceId: string;
  serverLabel: string;
  database?: string;
}

interface UseDatabaseDialogsOptions {
  workspaceItems: WorkspaceItem[];
  isProductionConnection: (workspaceId: string | undefined) => boolean;
  onOpenScript: (sql: string, workspaceId: string, database?: string) => void;
  reloadServerAfterDatabaseChange: (
    workspaceId: string,
    connectionId: string,
    engine: DatabaseEngine | undefined,
    databases: string[]
  ) => void;
}

/** Okna operacji na bazie i serwerze: DROP, restore, backup, monitor aktywnosci. */
export function useDatabaseDialogs({
  workspaceItems,
  isProductionConnection,
  onOpenScript,
  reloadServerAfterDatabaseChange,
}: UseDatabaseDialogsOptions) {
  const { showToast } = useToast();
  const { runSilent } = useTauriCommand();
  const [dropTarget, setDropTarget] = useState<DbTreeNode | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<RestoreTarget | null>(null);
  const [backupTarget, setBackupTarget] = useState<BackupTarget | null>(null);
  const [activityTarget, setActivityTarget] = useState<ActivityTarget | null>(null);

  /** Restore (MSSQL): z serwera albo z bazy (wtedy jako cel). */
  const openRestore = useCallback(
    (node: DbTreeNode) => {
      const meta = node.meta;
      if (!meta?.connectionId || !meta.workspaceId) return;
      const item = findWorkspaceItem(workspaceItems, meta.workspaceId);
      setRestoreTarget({
        connectionId: meta.connectionId,
        workspaceId: meta.workspaceId,
        serverLabel: item?.kind === "Connection" ? item.config.display_name : node.name,
        database: node.type === "database" ? meta.database : undefined,
      });
    },
    [workspaceItems]
  );

  /** Monitor aktywnosci serwera. */
  const openActivityMonitor = useCallback(
    (node: DbTreeNode) => {
      const meta = node.meta;
      if (!meta?.connectionId || !meta.workspaceId) return;
      const item = findWorkspaceItem(workspaceItems, meta.workspaceId);
      setActivityTarget({
        connectionId: meta.connectionId,
        workspaceId: meta.workspaceId,
        engine: meta.engine,
        serverLabel: item?.kind === "Connection" ? item.config.display_name : node.name,
      });
    },
    [workspaceItems]
  );

  /** Backup bazy do pliku. */
  const openBackup = useCallback(
    (node: DbTreeNode) => {
      const meta = node.meta;
      if (!meta?.connectionId || !meta.workspaceId || !meta.database) return;
      if (!canBackupDatabase(meta.engine)) return;
      const item = findWorkspaceItem(workspaceItems, meta.workspaceId);
      setBackupTarget({
        connectionId: meta.connectionId,
        workspaceId: meta.workspaceId,
        engine: meta.engine,
        serverLabel: item?.kind === "Connection" ? item.config.display_name : meta.workspaceId,
        database: meta.database,
      });
    },
    [workspaceItems]
  );

  const closeDropDialog = useCallback(() => setDropTarget(null), []);
  const closeRestoreDialog = useCallback(() => setRestoreTarget(null), []);
  const closeBackupDialog = useCallback(() => setBackupTarget(null), []);
  const closeActivityMonitor = useCallback(() => setActivityTarget(null), []);
  /** Zapytanie sesji z monitora w nowej karcie; okno sie zamyka, zeby karta byla widoczna. */
  const openActivityQuery = useCallback(
    (sql: string, workspaceId: string, database?: string) => {
      onOpenScript(sql, workspaceId, database);
      setActivityTarget(null);
    },
    [onOpenScript]
  );

  /** Po restore: nowa/nadpisana baza w drzewie i w podpowiedziach. */
  const handleRestored = useCallback(
    (database: string) => {
      const t = restoreTarget;
      if (!t) return;
      invalidateSchemaCache(t.connectionId);
      showToast(`Database "${database}" restored`, "success", 3000);
      // Wezly nadpisanej bazy maja nieaktualne dzieci - zwijamy je
      reloadServerAfterDatabaseChange(t.workspaceId, t.connectionId, "mssql", [database]);
    },
    [restoreTarget, showToast, reloadServerAfterDatabaseChange]
  );

  const openRestoreScript = useCallback(
    (sql: string) => {
      if (!restoreTarget) return;
      onOpenScript(sql, restoreTarget.workspaceId);
      setRestoreTarget(null);
    },
    [restoreTarget, onOpenScript]
  );

  const confirmDropDatabase = useCallback(
    async (force: boolean) => {
      const meta = dropTarget?.meta;
      if (!meta?.connectionId || !meta.workspaceId || !meta.database) return;
      const { connectionId, workspaceId, database, engine } = meta;
      await runSilent("dropDatabase", () => dropDatabase(connectionId, database, force));
      invalidateSchemaCache(connectionId);
      setDropTarget(null);
      showToast(`Database "${database}" dropped`, "success", 3000);
      // Zwiniecie wezlow usunietej bazy + przeladowanie listy baz serwera
      reloadServerAfterDatabaseChange(workspaceId, connectionId, engine, [database]);
    },
    [dropTarget, runSilent, showToast, reloadServerAfterDatabaseChange]
  );

  const databaseDialogs = (
    <>
      {dropTarget?.meta?.database && (
        <DropDatabaseDialog
          database={dropTarget.meta.database}
          engine={dropTarget.meta.engine ?? "postgres"}
          isProduction={isProductionConnection(dropTarget.meta.workspaceId)}
          onConfirm={confirmDropDatabase}
          onClose={closeDropDialog}
        />
      )}
      {activityTarget && (
        <Suspense fallback={null}>
          <ActivityMonitorDialog
            connectionId={activityTarget.connectionId}
            workspaceId={activityTarget.workspaceId}
            engine={activityTarget.engine}
            serverLabel={activityTarget.serverLabel}
            isProduction={isProductionConnection(activityTarget.workspaceId)}
            onOpenScript={openActivityQuery}
            onClose={closeActivityMonitor}
          />
        </Suspense>
      )}
      {backupTarget && (
        <Suspense fallback={null}>
          <BackupDatabaseDialog
            connectionId={backupTarget.connectionId}
            workspaceId={backupTarget.workspaceId}
            engine={backupTarget.engine}
            serverLabel={backupTarget.serverLabel}
            database={backupTarget.database}
            onClose={closeBackupDialog}
          />
        </Suspense>
      )}
      {restoreTarget && (
        <Suspense fallback={null}>
          <RestoreDatabaseDialog
            connectionId={restoreTarget.connectionId}
            workspaceId={restoreTarget.workspaceId}
            serverLabel={restoreTarget.serverLabel}
            initialDatabase={restoreTarget.database}
            isProduction={isProductionConnection(restoreTarget.workspaceId)}
            onRestored={handleRestored}
            onOpenScript={openRestoreScript}
            onClose={closeRestoreDialog}
          />
        </Suspense>
      )}
    </>
  );

  return { openDrop: setDropTarget, openRestore, openBackup, openActivityMonitor, databaseDialogs };
}
