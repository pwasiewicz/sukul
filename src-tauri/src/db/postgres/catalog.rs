//! Metadane dla drzewa, podpowiedzi i wyszukiwarki obiektow (pula, nie sesje kart).

use super::errors::{map_pool_error, map_query_error};
use super::PostgresBackend;
use crate::db::types::*;

/// Indeks obiektow bazy (wyszukiwarka). information_schema jak w drzewie — te same
/// uprawnienia i podzial tabela/widok. Przeciazone funkcje raz (DISTINCT).
const PG_OBJECT_INDEX_SQL: &str = "\
    SELECT table_schema::text, table_name::text, \
           CASE WHEN table_type = 'BASE TABLE' THEN 'table' ELSE 'view' END \
    FROM information_schema.tables \
    WHERE table_schema NOT IN ('pg_catalog', 'information_schema') \
      AND table_schema NOT LIKE 'pg\\_toast%' AND table_schema NOT LIKE 'pg\\_temp\\_%' \
    UNION ALL \
    SELECT DISTINCT routine_schema::text, routine_name::text, \
           CASE WHEN routine_type = 'PROCEDURE' THEN 'procedure' ELSE 'function' END \
    FROM information_schema.routines \
    WHERE routine_schema NOT IN ('pg_catalog', 'information_schema') \
      AND routine_type IN ('FUNCTION', 'PROCEDURE')";

impl PostgresBackend {
    pub(super) async fn list_databases(&self) -> Result<Vec<String>, DbError> {
        let client = self.pool.get().await.map_err(map_pool_error)?;
        let rows = client
            .query(
                "SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname",
                &[],
            )
            .await
            .map_err(map_query_error)?;

        Ok(rows.iter().map(|r| r.get::<_, String>(0)).collect())
    }

    pub(super) async fn list_schemas(&self, database: &str) -> Result<Vec<String>, DbError> {
        let client = self.client_for_db(database).await?;
        let rows = client
            .query(
                "SELECT schema_name FROM information_schema.schemata \
                 WHERE schema_name NOT IN ('pg_catalog', 'information_schema', 'pg_toast') \
                 ORDER BY schema_name",
                &[],
            )
            .await
            .map_err(map_query_error)?;

        Ok(rows.iter().map(|r| r.get::<_, String>(0)).collect())
    }

    pub(super) async fn list_tables(
        &self,
        database: &str,
        schema: &str,
    ) -> Result<Vec<TableInfo>, DbError> {
        let client = self.client_for_db(database).await?;
        let rows = client
            .query(
                "SELECT table_name, table_type FROM information_schema.tables \
                 WHERE table_schema = $1 ORDER BY table_name",
                &[&schema],
            )
            .await
            .map_err(map_query_error)?;

        Ok(rows
            .iter()
            .map(|r| TableInfo {
                name: r.get(0),
                table_type: r.get(1),
            })
            .collect())
    }

    pub(super) async fn schema_columns(
        &self,
        database: &str,
        schema: &str,
    ) -> Result<Vec<TableColumns>, DbError> {
        let client = self.client_for_db(database).await?;
        let rows = client
            .query(
                "SELECT c.table_name::text, c.column_name::text, c.data_type::text, c.is_nullable::text, \
                        c.ordinal_position::int4, (pk.column_name IS NOT NULL) AS is_pk \
                 FROM information_schema.columns c \
                 LEFT JOIN ( \
                     SELECT ku.table_name, ku.column_name \
                     FROM information_schema.table_constraints tc \
                     JOIN information_schema.key_column_usage ku \
                         ON tc.constraint_name = ku.constraint_name \
                         AND tc.table_schema = ku.table_schema \
                         AND tc.table_name = ku.table_name \
                     WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = $1 \
                 ) pk ON pk.table_name = c.table_name AND pk.column_name = c.column_name \
                 WHERE c.table_schema = $1 \
                 ORDER BY c.table_name, c.ordinal_position",
                &[&schema],
            )
            .await
            .map_err(map_query_error)?;

        Ok(crate::db::group_table_columns(rows.iter().map(|r| {
            (
                r.get::<_, String>(0),
                ColumnInfo {
                    name: r.get(1),
                    data_type: r.get(2),
                    is_nullable: r.get::<_, String>(3) == "YES",
                    ordinal_position: r.get(4),
                    is_primary_key: r.get(5),
                },
            )
        })))
    }

    pub(super) async fn list_routines(
        &self,
        database: &str,
        schema: &str,
    ) -> Result<Vec<RoutineInfo>, DbError> {
        let client = self.client_for_db(database).await?;
        let rows = client
            .query(
                "SELECT routine_name, routine_type, data_type \
                 FROM information_schema.routines \
                 WHERE routine_schema = $1 \
                   AND routine_type IN ('FUNCTION', 'PROCEDURE') \
                 ORDER BY routine_type, routine_name",
                &[&schema],
            )
            .await
            .map_err(map_query_error)?;

        Ok(rows
            .iter()
            .map(|r| RoutineInfo {
                name: r.get(0),
                routine_type: r.get(1),
                data_type: r.try_get::<_, Option<String>>(2).ok().flatten(),
            })
            .collect())
    }

    pub(super) async fn object_index(&self, database: &str) -> Result<Vec<ObjectInfo>, DbError> {
        // Indeksowanie calego klastra nie zostawia puli na kazda baze
        let rows = self.query_in_db_once(database, PG_OBJECT_INDEX_SQL).await?;
        Ok(rows
            .iter()
            .map(|r| ObjectInfo {
                schema: r.get(0),
                name: r.get(1),
                kind: r.get(2),
            })
            .collect())
    }

    pub(super) async fn foreign_keys(
        &self,
        database: &str,
        schema: &str,
    ) -> Result<Vec<ForeignKeyInfo>, DbError> {
        let client = self.client_for_db(database).await?;
        let rows = client
            .query(
                "SELECT con.conname::text, ns.nspname::text, cl.relname::text, a.attname::text, \
                        fns.nspname::text, fcl.relname::text, fa.attname::text \
                 FROM pg_constraint con \
                 JOIN pg_class cl ON cl.oid = con.conrelid \
                 JOIN pg_namespace ns ON ns.oid = cl.relnamespace \
                 JOIN pg_class fcl ON fcl.oid = con.confrelid \
                 JOIN pg_namespace fns ON fns.oid = fcl.relnamespace \
                 CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(col, fcol, ord) \
                 JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.col \
                 JOIN pg_attribute fa ON fa.attrelid = con.confrelid AND fa.attnum = k.fcol \
                 WHERE con.contype = 'f' AND ns.nspname = $1 \
                 ORDER BY cl.relname, con.conname, k.ord",
                &[&schema],
            )
            .await
            .map_err(map_query_error)?;

        Ok(crate::db::group_foreign_keys(rows.iter().map(|r| {
            (r.get(0), r.get(1), r.get(2), r.get(3), r.get(4), r.get(5), r.get(6))
        })))
    }

    pub(super) async fn routine_definition(
        &self,
        database: &str,
        schema: &str,
        routine_name: &str,
    ) -> Result<String, DbError> {
        let client = self.client_for_db(database).await?;
        let row = client
            .query_opt(
                "SELECT pg_get_functiondef(p.oid) \
                 FROM pg_proc p \
                 JOIN pg_namespace n ON p.pronamespace = n.oid \
                 WHERE n.nspname = $1 AND p.proname = $2 \
                 LIMIT 1",
                &[&schema, &routine_name],
            )
            .await
            .map_err(map_query_error)?;

        match row {
            Some(r) => Ok(r.get::<_, String>(0)),
            None => Err(DbError::from(format!(
                "Routine '{}' not found in schema '{}'",
                routine_name, schema
            ))),
        }
    }
}
