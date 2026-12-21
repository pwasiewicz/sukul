import type { DatabaseEngine, SecurityFolder, SecurityFolderKind } from "../types/database";

/** `user@host` dla kont MySQL; sama nazwa dla reszty i dla rol MySQL z hostem `%`. */
export function principalLabel(name: string, host: string | null, folder: SecurityFolderKind): string {
  if (!host || (folder === "roles" && host === "%")) return name;
  return `${name}@${host}`;
}

/** Baza folderu (tylko foldery bazy SQL Server). */
export function folderDatabase(folder: SecurityFolder): string | null {
  return "database" in folder ? folder.database : null;
}

/** Foldery Security pod serwerem (jak w SSMS / pgAdmin). */
export const SERVER_SECURITY: Record<DatabaseEngine, [SecurityFolder, string][]> = {
  mssql: [
    [{ kind: "logins" }, "Logins"],
    [{ kind: "server_roles" }, "Server Roles"],
  ],
  postgres: [
    [{ kind: "login_roles" }, "Login Roles"],
    [{ kind: "group_roles" }, "Group Roles"],
  ],
  mysql: [
    [{ kind: "users" }, "Users"],
    [{ kind: "roles" }, "Roles"],
  ],
};

/** Foldery Security pod baza (tylko SQL Server — w PG i MySQL konta sa serwerowe). */
export function databaseSecurity(database: string): [SecurityFolder, string][] {
  return [
    [{ kind: "db_users", database }, "Users"],
    [{ kind: "db_roles", database }, "Roles"],
  ];
}

export const NEW_PRINCIPAL_LABEL: Record<SecurityFolderKind, string> = {
  logins: "New Login...",
  server_roles: "New Server Role...",
  db_users: "New User...",
  db_roles: "New Role...",
  login_roles: "New Login Role...",
  group_roles: "New Group Role...",
  users: "New User...",
  roles: "New Role...",
};

export const ROLE_FOLDERS: SecurityFolderKind[] = ["server_roles", "db_roles", "group_roles", "roles"];

/** Uwagi w potwierdzeniu DROP. */
export const DROP_NOTES: Partial<Record<SecurityFolderKind, string>> = {
  logins: "Users mapped to this login in databases are not dropped.",
  db_users: "Fails if the user owns a schema or other objects.",
  login_roles: "Fails if the role owns objects or has privileges in any database.",
  group_roles: "Fails if the role owns objects or has privileges in any database.",
};
