// Co umie silnik - jedno zrodlo prawdy dla UI (menu, skroty). Backend sprawdza to samo
// (`db/rename.rs`), tu tylko po to, zeby nie pokazywac akcji, ktora zawsze sie nie uda.
import type { DatabaseEngine } from "../types/database";

/** Zmiana nazwy bazy: PG (`ALTER DATABASE .. RENAME TO`), MSSQL (`MODIFY NAME`); MySQL nie umie. */
export function canRenameDatabase(engine: DatabaseEngine | undefined): boolean {
  return engine === "postgres" || engine === "mssql";
}

/** Backup do pliku narzedziem zewnetrznym: PG (pg_dump), MySQL/MariaDB (mysqldump). MSSQL ma BACKUP po stronie serwera. */
export function canBackupDatabase(engine: DatabaseEngine | undefined): engine is "postgres" | "mysql" {
  return engine === "postgres" || engine === "mysql";
}
