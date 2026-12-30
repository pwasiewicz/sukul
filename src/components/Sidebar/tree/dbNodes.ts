// Wezly pod serwerem, baza i schematem.

import type { DatabaseEngine, DbTreeNode, RoutineInfo, TableInfo } from "../../../types/database";
import { databaseSecurity, SERVER_SECURITY } from "../../../utils/principal";
import { securityCategory } from "../useSecurityTree";

interface ServerMeta {
  connectionId: string;
  workspaceId: string;
  engine: DatabaseEngine;
}
type DatabaseMeta = ServerMeta & { database: string };
type SchemaMeta = DatabaseMeta & { schema: string };

/** Bazy serwera i folder Security. */
export function serverChildren(meta: ServerMeta, databases: string[]): DbTreeNode[] {
  return [
    ...databases.map((database) => ({
      id: `db-${meta.workspaceId}-${database}`,
      name: database,
      type: "database" as const,
      children: [],
      meta: { ...meta, database },
    })),
    securityCategory(meta.workspaceId, SERVER_SECURITY[meta.engine], meta),
  ];
}

/** Schematy bazy; w MSSQL takze Security bazy. */
export function databaseChildren(meta: DatabaseMeta, schemas: string[]): DbTreeNode[] {
  const nodes: DbTreeNode[] = schemas.map((schema) => ({
    id: `schema-${meta.workspaceId}-${meta.database}-${schema}`,
    name: schema,
    type: "schema",
    children: [],
    meta: { ...meta, schema },
  }));
  if (meta.engine === "mssql") {
    nodes.push(securityCategory(`${meta.workspaceId}-${meta.database}`, databaseSecurity(meta.database), meta));
  }
  return nodes;
}

/** Foldery Tables/Views/Functions/Procedures schematu. */
export function schemaChildren(meta: SchemaMeta, tables: TableInfo[], routines: RoutineInfo[]): DbTreeNode[] {
  const scope = `${meta.workspaceId}-${meta.database}-${meta.schema}`;

  const relations = (type: "table" | "view"): DbTreeNode[] =>
    tables
      .filter((t) => (t.table_type === "BASE TABLE") === (type === "table"))
      .map((t) => ({ id: `${type}-${scope}-${t.name}`, name: t.name, type, children: [], meta: { ...meta, table: t.name } }));

  // Indeks w id: przeciazone funkcje (PG) maja te sama nazwe — id musi byc unikalne (klucz React)
  const routineNodes = (routineType: "FUNCTION" | "PROCEDURE", suffix: string): DbTreeNode[] =>
    routines
      .filter((r) => r.routine_type === routineType)
      .map((r, i) => ({
        id: `routine-${scope}-${r.name}-${suffix}${i}`,
        name: routineType === "FUNCTION" && r.data_type ? `${r.name} -> ${r.data_type}` : r.name,
        type: "routine",
        meta: { ...meta, routineType },
      }));

  const category = (key: string, label: string, children: DbTreeNode[]): DbTreeNode => ({
    id: `cat-${key}-${scope}`,
    name: `${label} (${children.length})`,
    type: "category",
    children,
    meta,
  });

  return [
    category("tables", "Tables", relations("table")),
    category("views", "Views", relations("view")),
    category("functions", "Functions", routineNodes("FUNCTION", "f")),
    category("procedures", "Procedures", routineNodes("PROCEDURE", "p")),
  ];
}
