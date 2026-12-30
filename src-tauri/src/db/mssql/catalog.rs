//! Metadane dla drzewa, podpowiedzi i wyszukiwarki obiektow (polaczenie `meta`).

use super::{quote_ident, MssqlBackend};
use crate::db::types::*;

impl MssqlBackend {
    pub(super) async fn list_databases(&self) -> Result<Vec<String>, DbError> {
        let mut guard = self.meta_client().await?;
        let client = guard.as_mut().expect("meta client");
        let rows = client
            .query(
                "SELECT name FROM sys.databases WHERE database_id > 4 ORDER BY name",
                &[],
            )
            .await
            .map_err(|e| self.meta_err(e))?
            .into_first_result()
            .await
            .map_err(|e| self.meta_err(e))?;

        Ok(rows
            .iter()
            .filter_map(|r| r.get::<&str, _>(0).map(|s| s.to_string()))
            .collect())
    }

    pub(super) async fn list_schemas(&self, database: &str) -> Result<Vec<String>, DbError> {
        let mut guard = self.meta_client().await?;
        let client = guard.as_mut().expect("meta client");
        let query = format!(
            "SELECT SCHEMA_NAME FROM {db}.INFORMATION_SCHEMA.SCHEMATA \
             WHERE SCHEMA_NAME NOT IN (\
                'guest','INFORMATION_SCHEMA','sys',\
                'db_owner','db_accessadmin','db_securityadmin',\
                'db_ddladmin','db_backupoperator','db_datareader',\
                'db_datawriter','db_denydatareader','db_denydatawriter'\
             ) ORDER BY SCHEMA_NAME",
            db = quote_ident(database)
        );
        let rows = client
            .query(query, &[])
            .await
            .map_err(|e| self.meta_err(e))?
            .into_first_result()
            .await
            .map_err(|e| self.meta_err(e))?;

        Ok(rows
            .iter()
            .filter_map(|r| r.get::<&str, _>(0).map(|s| s.to_string()))
            .collect())
    }

    pub(super) async fn list_tables(
        &self,
        database: &str,
        schema: &str,
    ) -> Result<Vec<TableInfo>, DbError> {
        let mut guard = self.meta_client().await?;
        let client = guard.as_mut().expect("meta client");
        let query = format!(
            "SELECT TABLE_NAME, TABLE_TYPE FROM {db}.INFORMATION_SCHEMA.TABLES \
             WHERE TABLE_SCHEMA = @P1 ORDER BY TABLE_NAME",
            db = quote_ident(database)
        );
        let schema_owned = schema.to_string();
        let rows = client
            .query(query, &[&schema_owned])
            .await
            .map_err(|e| self.meta_err(e))?
            .into_first_result()
            .await
            .map_err(|e| self.meta_err(e))?;

        Ok(rows
            .iter()
            .map(|r| TableInfo {
                name: r.get::<&str, _>(0).unwrap_or("").to_string(),
                table_type: r.get::<&str, _>(1).unwrap_or("").to_string(),
            })
            .collect())
    }

    pub(super) async fn schema_columns(
        &self,
        database: &str,
        schema: &str,
    ) -> Result<Vec<TableColumns>, DbError> {
        let mut guard = self.meta_client().await?;
        let client = guard.as_mut().expect("meta client");
        let query = format!(
            "SELECT c.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE, c.IS_NULLABLE, c.ORDINAL_POSITION, \
             CASE WHEN pk.COLUMN_NAME IS NOT NULL THEN 1 ELSE 0 END AS is_pk \
             FROM {db}.INFORMATION_SCHEMA.COLUMNS c \
             LEFT JOIN ( \
                 SELECT ku.TABLE_NAME, ku.COLUMN_NAME \
                 FROM {db}.INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc \
                 JOIN {db}.INFORMATION_SCHEMA.KEY_COLUMN_USAGE ku \
                     ON tc.CONSTRAINT_NAME = ku.CONSTRAINT_NAME \
                     AND tc.TABLE_SCHEMA = ku.TABLE_SCHEMA \
                     AND tc.TABLE_NAME = ku.TABLE_NAME \
                 WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY' AND tc.TABLE_SCHEMA = @P1 \
             ) pk ON pk.TABLE_NAME = c.TABLE_NAME AND pk.COLUMN_NAME = c.COLUMN_NAME \
             WHERE c.TABLE_SCHEMA = @P1 \
             ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION",
            db = quote_ident(database)
        );
        let schema_owned = schema.to_string();
        let rows = client
            .query(query, &[&schema_owned])
            .await
            .map_err(|e| self.meta_err(e))?
            .into_first_result()
            .await
            .map_err(|e| self.meta_err(e))?;

        Ok(crate::db::group_table_columns(rows.iter().map(|r| {
            (
                r.get::<&str, _>(0).unwrap_or("").to_string(),
                ColumnInfo {
                    name: r.get::<&str, _>(1).unwrap_or("").to_string(),
                    data_type: r.get::<&str, _>(2).unwrap_or("").to_string(),
                    is_nullable: r.get::<&str, _>(3).unwrap_or("NO") == "YES",
                    ordinal_position: r.get::<i32, _>(4).unwrap_or(0),
                    is_primary_key: r.get::<i32, _>(5).unwrap_or(0) != 0,
                },
            )
        })))
    }

    pub(super) async fn list_routines(
        &self,
        database: &str,
        schema: &str,
    ) -> Result<Vec<RoutineInfo>, DbError> {
        let mut guard = self.meta_client().await?;
        let client = guard.as_mut().expect("meta client");
        let query = format!(
            "SELECT ROUTINE_NAME, ROUTINE_TYPE, DATA_TYPE \
             FROM {db}.INFORMATION_SCHEMA.ROUTINES \
             WHERE ROUTINE_SCHEMA = @P1 \
             ORDER BY ROUTINE_TYPE, ROUTINE_NAME",
            db = quote_ident(database)
        );
        let schema_owned = schema.to_string();
        let rows = client
            .query(query, &[&schema_owned])
            .await
            .map_err(|e| self.meta_err(e))?
            .into_first_result()
            .await
            .map_err(|e| self.meta_err(e))?;

        Ok(rows
            .iter()
            .map(|r| RoutineInfo {
                name: r.get::<&str, _>(0).unwrap_or("").to_string(),
                routine_type: r.get::<&str, _>(1).unwrap_or("").to_string(),
                data_type: r.get::<&str, _>(2).map(|s| s.to_string()),
            })
            .collect())
    }

    pub(super) async fn object_index(&self, database: &str) -> Result<Vec<ObjectInfo>, DbError> {
        let mut guard = self.meta_client().await?;
        let client = guard.as_mut().expect("meta client");
        // Schematy systemowe jak w get_schemas (sys/INFORMATION_SCHEMA i role db_*)
        let query = format!(
            "SELECT TABLE_SCHEMA, TABLE_NAME, \
                    CASE WHEN TABLE_TYPE = 'BASE TABLE' THEN 'table' ELSE 'view' END \
             FROM {db}.INFORMATION_SCHEMA.TABLES \
             WHERE TABLE_SCHEMA NOT IN ('sys', 'INFORMATION_SCHEMA') \
             UNION ALL \
             SELECT ROUTINE_SCHEMA, ROUTINE_NAME, \
                    CASE WHEN ROUTINE_TYPE = 'PROCEDURE' THEN 'procedure' ELSE 'function' END \
             FROM {db}.INFORMATION_SCHEMA.ROUTINES \
             WHERE ROUTINE_SCHEMA NOT IN ('sys', 'INFORMATION_SCHEMA')",
            db = quote_ident(database)
        );
        let rows = client
            .query(query, &[])
            .await
            .map_err(|e| self.meta_err(e))?
            .into_first_result()
            .await
            .map_err(|e| self.meta_err(e))?;

        Ok(rows
            .iter()
            .map(|r| ObjectInfo {
                schema: r.get::<&str, _>(0).unwrap_or("").to_string(),
                name: r.get::<&str, _>(1).unwrap_or("").to_string(),
                kind: r.get::<&str, _>(2).unwrap_or("").to_string(),
            })
            .collect())
    }

    pub(super) async fn foreign_keys(
        &self,
        database: &str,
        schema: &str,
    ) -> Result<Vec<ForeignKeyInfo>, DbError> {
        let mut guard = self.meta_client().await?;
        let client = guard.as_mut().expect("meta client");
        let query = format!(
            "SELECT fk.name, s.name, t.name, c.name, rs.name, rt.name, rc.name \
             FROM {db}.sys.foreign_keys fk \
             JOIN {db}.sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id \
             JOIN {db}.sys.tables t ON t.object_id = fk.parent_object_id \
             JOIN {db}.sys.schemas s ON s.schema_id = t.schema_id \
             JOIN {db}.sys.columns c ON c.object_id = fkc.parent_object_id AND c.column_id = fkc.parent_column_id \
             JOIN {db}.sys.tables rt ON rt.object_id = fk.referenced_object_id \
             JOIN {db}.sys.schemas rs ON rs.schema_id = rt.schema_id \
             JOIN {db}.sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id \
             WHERE s.name = @P1 \
             ORDER BY t.name, fk.name, fkc.constraint_column_id",
            db = quote_ident(database)
        );
        let schema_owned = schema.to_string();
        let rows = client
            .query(query, &[&schema_owned])
            .await
            .map_err(|e| self.meta_err(e))?
            .into_first_result()
            .await
            .map_err(|e| self.meta_err(e))?;

        let s = |r: &tiberius::Row, i: usize| r.get::<&str, _>(i).unwrap_or("").to_string();
        Ok(crate::db::group_foreign_keys(rows.iter().map(|r| {
            (s(r, 0), s(r, 1), s(r, 2), s(r, 3), s(r, 4), s(r, 5), s(r, 6))
        })))
    }

    pub(super) async fn routine_definition(
        &self,
        database: &str,
        schema: &str,
        routine_name: &str,
    ) -> Result<String, DbError> {
        let mut guard = self.meta_client().await?;
        let client = guard.as_mut().expect("meta client");
        let query = format!(
            "SELECT definition FROM {db}.sys.sql_modules \
             WHERE object_id = OBJECT_ID('{db}.[' + @P1 + '].[' + @P2 + ']')",
            db = quote_ident(database)
        );
        let schema_owned = schema.to_string();
        let name_owned = routine_name.to_string();
        let rows = client
            .query(query, &[&schema_owned, &name_owned])
            .await
            .map_err(|e| self.meta_err(e))?
            .into_first_result()
            .await
            .map_err(|e| self.meta_err(e))?;

        match rows.first() {
            Some(r) => Ok(r.get::<&str, _>(0).unwrap_or("").to_string()),
            None => Err(DbError::from(format!(
                "Routine '{}' not found in schema '{}'",
                routine_name, schema
            ))),
        }
    }
}
