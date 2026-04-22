pub mod mssql;
pub mod mysql;
pub mod postgres;
pub mod types;

use async_trait::async_trait;
use types::*;

#[async_trait]
pub trait DatabaseBackend: Send + Sync {
    async fn test_connection(connection_string: &str) -> Result<(), DbError>
    where
        Self: Sized;

    async fn connect(connection_string: &str) -> Result<Box<dyn DatabaseBackend>, DbError>
    where
        Self: Sized;

    async fn disconnect(&self) -> Result<(), DbError>;

    async fn execute_query(
        &self,
        query_id: &str,
        sql: &str,
        database: Option<&str>,
    ) -> Result<MultiQueryResult, DbError>;

    async fn cancel_query(&self, query_id: &str) -> Result<(), DbError>;

    async fn get_databases(&self) -> Result<Vec<String>, DbError>;

    async fn get_schemas(&self, database: &str) -> Result<Vec<String>, DbError>;

    async fn get_tables(&self, database: &str, schema: &str) -> Result<Vec<TableInfo>, DbError>;

    async fn get_columns(
        &self,
        database: &str,
        schema: &str,
        table: &str,
    ) -> Result<Vec<ColumnInfo>, DbError>;

    async fn get_routines(
        &self,
        database: &str,
        schema: &str,
    ) -> Result<Vec<RoutineInfo>, DbError>;

    async fn get_routine_definition(
        &self,
        database: &str,
        schema: &str,
        routine_name: &str,
    ) -> Result<String, DbError>;

    fn engine(&self) -> DatabaseEngine;

    async fn explain_query(
        &self,
        sql: &str,
        database: Option<&str>,
    ) -> Result<ExplainResult, DbError>;

    fn build_select_query(&self, schema: &str, table: &str, limit: u32) -> String;
}
