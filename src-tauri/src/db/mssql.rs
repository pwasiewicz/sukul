use async_trait::async_trait;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;
use tiberius::{Client, ColumnType, Config, Row, xml::XmlData};
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use tokio_util::compat::{Compat, TokioAsyncWriteCompatExt};

use super::types::*;
use super::DatabaseBackend;

pub struct MssqlBackend {
    client: Arc<Mutex<Client<Compat<TcpStream>>>>,
    connection_string: String,
    running_spids: Mutex<HashMap<String, i16>>,
    needs_reconnect: AtomicBool,
}

impl MssqlBackend {
    /// Create a short-lived connection for schema/metadata queries.
    /// This prevents metadata loading (which fires many concurrent Tauri commands)
    /// from monopolizing the shared `client` mutex and blocking execute_query.
    async fn schema_client(&self) -> Result<Client<Compat<TcpStream>>, DbError> {
        let config = parse_mssql_config(&self.connection_string)?;
        let tcp = TcpStream::connect(config.get_addr())
            .await
            .map_err(map_io_error)?;
        tcp.set_nodelay(true).map_err(map_io_error)?;
        Client::connect(config, tcp.compat_write())
            .await
            .map_err(map_tiberius_error)
    }

    /// Replace the dead client with a fresh connection.
    /// Must be called with the client mutex already held — pass the guard.
    async fn reconnect_into(
        guard: &mut Client<Compat<TcpStream>>,
        connection_string: &str,
    ) -> Result<(), DbError> {
        let config = parse_mssql_config(connection_string)?;
        let tcp = TcpStream::connect(config.get_addr())
            .await
            .map_err(map_io_error)?;
        tcp.set_nodelay(true).map_err(map_io_error)?;
        let new_client = Client::connect(config, tcp.compat_write())
            .await
            .map_err(map_tiberius_error)?;
        *guard = new_client;
        Ok(())
    }
}

#[async_trait]
impl DatabaseBackend for MssqlBackend {
    async fn test_connection(connection_string: &str) -> Result<(), DbError>
    where
        Self: Sized,
    {
        let config = parse_mssql_config(connection_string)?;
        let tcp = TcpStream::connect(config.get_addr())
            .await
            .map_err(map_io_error)?;
        tcp.set_nodelay(true).map_err(map_io_error)?;
        let mut client = Client::connect(config, tcp.compat_write())
            .await
            .map_err(map_tiberius_error)?;

        client
            .query("SELECT 1", &[])
            .await
            .map_err(map_tiberius_error)?
            .into_first_result()
            .await
            .map_err(map_tiberius_error)?;

        Ok(())
    }

    async fn connect(connection_string: &str) -> Result<Box<dyn DatabaseBackend>, DbError>
    where
        Self: Sized,
    {
        let config = parse_mssql_config(connection_string)?;
        let tcp = TcpStream::connect(config.get_addr())
            .await
            .map_err(map_io_error)?;
        tcp.set_nodelay(true).map_err(map_io_error)?;
        let client = Client::connect(config, tcp.compat_write())
            .await
            .map_err(map_tiberius_error)?;

        Ok(Box::new(MssqlBackend {
            client: Arc::new(Mutex::new(client)),
            connection_string: connection_string.to_string(),
            running_spids: Mutex::new(HashMap::new()),
            needs_reconnect: AtomicBool::new(false),
        }))
    }

    async fn disconnect(&self) -> Result<(), DbError> {
        Ok(())
    }

    async fn execute_query(
        &self,
        query_id: &str,
        sql: &str,
        database: Option<&str>,
    ) -> Result<MultiQueryResult, DbError> {
        let mut client = self.client.lock().await;

        // Reconnect if the previous session was killed by cancel_query
        if self.needs_reconnect.load(Ordering::Relaxed) {
            log::info!("MSSQL: reconnecting after cancelled query");
            Self::reconnect_into(&mut client, &self.connection_string).await?;
            self.needs_reconnect.store(false, Ordering::Relaxed);
        }

        if let Some(db) = database {
            client
                .execute(format!("USE [{}]", db), &[])
                .await
                .map_err(map_tiberius_error)?;
        }

        // Track SPID for cancel support
        let spid_rows = client
            .query("SELECT @@SPID", &[])
            .await
            .map_err(map_tiberius_error)?
            .into_first_result()
            .await
            .map_err(map_tiberius_error)?;
        if let Some(row) = spid_rows.first() {
            if let Ok(Some(spid)) = row.try_get::<i16, _>(0) {
                self.running_spids.lock().await.insert(query_id.to_string(), spid);
            }
        }

        let start = Instant::now();

        let result = async {
            let stream = client
                .query(sql, &[])
                .await
                .map_err(map_tiberius_error)?;
            let all_result_sets = stream
                .into_results()
                .await
                .map_err(map_tiberius_error)?;

            let total_execution_time_ms = start.elapsed().as_millis() as u64;

            log::info!(
                "MSSQL execute_query: into_results returned {} result set(s)",
                all_result_sets.len()
            );

            let mut results: Vec<QueryResult> = Vec::new();
            for (set_idx, result_set) in all_result_sets.iter().enumerate() {
                log::info!(
                    "MSSQL result set {}: {} row(s)",
                    set_idx,
                    result_set.len()
                );
                let columns: Vec<ColumnMeta> = if let Some(first_row) = result_set.first() {
                    first_row
                        .columns()
                        .iter()
                        .map(|c| ColumnMeta {
                            name: c.name().to_string(),
                            data_type: mssql_type_to_string(c.column_type()),
                        })
                        .collect()
                } else {
                    Vec::new()
                };

                let col_count = columns.len();
                let row_count = result_set.len();
                let result_rows: Vec<Vec<serde_json::Value>> = result_set
                    .iter()
                    .map(|row| {
                        (0..col_count)
                            .map(|i| mssql_value_to_json(row, i))
                            .collect()
                    })
                    .collect();

                results.push(QueryResult {
                    columns,
                    rows: result_rows,
                    row_count,
                    execution_time_ms: 0,
                });
            }

            log::info!(
                "MSSQL: returning {} result set(s)",
                results.len()
            );

            Ok(MultiQueryResult {
                results,
                total_execution_time_ms,
            })
        }
        .await;

        // Always clean up SPID tracking
        {
            self.running_spids.lock().await.remove(query_id);
        }

        result
    }

    async fn cancel_query(&self, query_id: &str) -> Result<(), DbError> {
        let spid = {
            let lock = self.running_spids.lock().await;
            lock.get(query_id).copied()
        };
        let spid = spid.ok_or_else(|| {
            DbError::from(format!(
                "No running SQL Server query to cancel for query_id '{}'",
                query_id
            ))
        })?;

        log::info!("MSSQL: killing SPID {} for query_id '{}'", spid, query_id);

        // KILL via a separate connection — the main client is busy with the query
        let mut kill_client = self.schema_client().await?;
        kill_client
            .execute(format!("KILL {}", spid), &[])
            .await
            .map_err(map_tiberius_error)?;

        // Mark for reconnect — the killed session is now dead,
        // next execute_query will create a fresh connection
        self.needs_reconnect.store(true, Ordering::Relaxed);

        Ok(())
    }

    async fn get_databases(&self) -> Result<Vec<String>, DbError> {
        let mut client = self.schema_client().await?;
        let rows = client
            .query(
                "SELECT name FROM sys.databases WHERE database_id > 4 ORDER BY name",
                &[],
            )
            .await
            .map_err(map_tiberius_error)?
            .into_first_result()
            .await
            .map_err(map_tiberius_error)?;

        Ok(rows
            .iter()
            .filter_map(|r| r.get::<&str, _>(0).map(|s| s.to_string()))
            .collect())
    }

    async fn get_schemas(&self, database: &str) -> Result<Vec<String>, DbError> {
        let mut client = self.schema_client().await?;
        let query = format!(
            "SELECT SCHEMA_NAME FROM [{db}].INFORMATION_SCHEMA.SCHEMATA \
             WHERE SCHEMA_NAME NOT IN (\
                'guest','INFORMATION_SCHEMA','sys',\
                'db_owner','db_accessadmin','db_securityadmin',\
                'db_ddladmin','db_backupoperator','db_datareader',\
                'db_datawriter','db_denydatareader','db_denydatawriter'\
             ) ORDER BY SCHEMA_NAME",
            db = database
        );
        let rows = client
            .query(query, &[])
            .await
            .map_err(map_tiberius_error)?
            .into_first_result()
            .await
            .map_err(map_tiberius_error)?;

        Ok(rows
            .iter()
            .filter_map(|r| r.get::<&str, _>(0).map(|s| s.to_string()))
            .collect())
    }

    async fn get_tables(
        &self,
        database: &str,
        schema: &str,
    ) -> Result<Vec<TableInfo>, DbError> {
        let mut client = self.schema_client().await?;
        let query = format!(
            "SELECT TABLE_NAME, TABLE_TYPE FROM [{db}].INFORMATION_SCHEMA.TABLES \
             WHERE TABLE_SCHEMA = @P1 ORDER BY TABLE_NAME",
            db = database
        );
        let schema_owned = schema.to_string();
        let rows = client
            .query(query, &[&schema_owned])
            .await
            .map_err(map_tiberius_error)?
            .into_first_result()
            .await
            .map_err(map_tiberius_error)?;

        Ok(rows
            .iter()
            .map(|r| TableInfo {
                name: r.get::<&str, _>(0).unwrap_or("").to_string(),
                table_type: r.get::<&str, _>(1).unwrap_or("").to_string(),
            })
            .collect())
    }

    async fn get_columns(
        &self,
        database: &str,
        schema: &str,
        table: &str,
    ) -> Result<Vec<ColumnInfo>, DbError> {
        let mut client = self.schema_client().await?;
        let query = format!(
            "SELECT c.COLUMN_NAME, c.DATA_TYPE, c.IS_NULLABLE, c.ORDINAL_POSITION, \
             CASE WHEN pk.COLUMN_NAME IS NOT NULL THEN 1 ELSE 0 END AS is_pk \
             FROM [{db}].INFORMATION_SCHEMA.COLUMNS c \
             LEFT JOIN ( \
                 SELECT ku.COLUMN_NAME \
                 FROM [{db}].INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc \
                 JOIN [{db}].INFORMATION_SCHEMA.KEY_COLUMN_USAGE ku \
                     ON tc.CONSTRAINT_NAME = ku.CONSTRAINT_NAME \
                     AND tc.TABLE_SCHEMA = ku.TABLE_SCHEMA \
                 WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY' \
                     AND tc.TABLE_SCHEMA = @P1 \
                     AND tc.TABLE_NAME = @P2 \
             ) pk ON c.COLUMN_NAME = pk.COLUMN_NAME \
             WHERE c.TABLE_SCHEMA = @P1 AND c.TABLE_NAME = @P2 \
             ORDER BY c.ORDINAL_POSITION",
            db = database
        );
        let schema_owned = schema.to_string();
        let table_owned = table.to_string();
        let rows = client
            .query(query, &[&schema_owned, &table_owned])
            .await
            .map_err(map_tiberius_error)?
            .into_first_result()
            .await
            .map_err(map_tiberius_error)?;

        Ok(rows
            .iter()
            .map(|r| ColumnInfo {
                name: r.get::<&str, _>(0).unwrap_or("").to_string(),
                data_type: r.get::<&str, _>(1).unwrap_or("").to_string(),
                is_nullable: r.get::<&str, _>(2).unwrap_or("NO") == "YES",
                ordinal_position: r.get::<i32, _>(3).unwrap_or(0),
                is_primary_key: r.get::<i32, _>(4).unwrap_or(0) != 0,
            })
            .collect())
    }

    async fn get_routines(
        &self,
        database: &str,
        schema: &str,
    ) -> Result<Vec<RoutineInfo>, DbError> {
        let mut client = self.schema_client().await?;
        let query = format!(
            "SELECT ROUTINE_NAME, ROUTINE_TYPE, DATA_TYPE \
             FROM [{db}].INFORMATION_SCHEMA.ROUTINES \
             WHERE ROUTINE_SCHEMA = @P1 \
             ORDER BY ROUTINE_TYPE, ROUTINE_NAME",
            db = database
        );
        let schema_owned = schema.to_string();
        let rows = client
            .query(query, &[&schema_owned])
            .await
            .map_err(map_tiberius_error)?
            .into_first_result()
            .await
            .map_err(map_tiberius_error)?;

        Ok(rows
            .iter()
            .map(|r| RoutineInfo {
                name: r.get::<&str, _>(0).unwrap_or("").to_string(),
                routine_type: r.get::<&str, _>(1).unwrap_or("").to_string(),
                data_type: r.get::<&str, _>(2).map(|s| s.to_string()),
            })
            .collect())
    }

    async fn get_routine_definition(
        &self,
        database: &str,
        schema: &str,
        routine_name: &str,
    ) -> Result<String, DbError> {
        let mut client = self.schema_client().await?;
        let query = format!(
            "SELECT definition FROM [{db}].sys.sql_modules \
             WHERE object_id = OBJECT_ID('[{db}].[' + @P1 + '].[' + @P2 + ']')",
            db = database
        );
        let schema_owned = schema.to_string();
        let name_owned = routine_name.to_string();
        let rows = client
            .query(query, &[&schema_owned, &name_owned])
            .await
            .map_err(map_tiberius_error)?
            .into_first_result()
            .await
            .map_err(map_tiberius_error)?;

        match rows.first() {
            Some(r) => Ok(r.get::<&str, _>(0).unwrap_or("").to_string()),
            None => Err(DbError::from(format!(
                "Routine '{}' not found in schema '{}'",
                routine_name, schema
            ))),
        }
    }

    async fn explain_query(
        &self,
        sql: &str,
        database: Option<&str>,
    ) -> Result<ExplainResult, DbError> {
        // Use a dedicated connection to avoid mutex contention
        let mut client = self.schema_client().await?;

        if let Some(db) = database {
            client
                .execute(format!("USE [{}]", db), &[])
                .await
                .map_err(map_tiberius_error)?;
        }

        let start = Instant::now();

        // SET STATISTICS XML ON in the SAME batch as the query.
        // SET SHOWPLAN_XML doesn't work — tiberius doesn't persist SET between
        // separate execute()/query() calls. STATISTICS XML executes the query
        // and appends the actual execution plan as the last result set.
        let batch = format!("SET STATISTICS XML ON;\n{}", sql);
        let stream = client
            .query(batch.as_str(), &[])
            .await
            .map_err(map_tiberius_error)?;
        let all_results = stream.into_results().await.map_err(map_tiberius_error)?;

        let execution_time_ms = start.elapsed().as_millis() as u64;

        // The XML plan is in the last result set (single column, type Xml).
        // Search from the end to skip actual query results.
        let mut plan = String::new();
        for result_set in all_results.iter().rev() {
            if result_set.is_empty() {
                continue;
            }
            let cols = result_set[0].columns();
            // Plan result set has exactly 1 column
            if cols.len() != 1 {
                continue;
            }
            // Try XmlData (ColumnType::Xml)
            if let Ok(Some(xml)) = result_set[0].try_get::<&XmlData, _>(0) {
                let s = xml.to_string();
                if !s.is_empty() {
                    plan = s;
                    break;
                }
            }
            // Fallback: try as string (some versions may return nvarchar)
            if let Ok(Some(s)) = result_set[0].try_get::<&str, _>(0) {
                if !s.is_empty() && s.trim_start().starts_with('<') {
                    plan = s.to_string();
                    break;
                }
            }
        }

        Ok(ExplainResult {
            plan,
            execution_time_ms,
        })
    }

    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::Mssql
    }

    fn build_select_query(&self, schema: &str, table: &str, limit: u32) -> String {
        format!("SELECT TOP {} * FROM [{}].[{}];", limit, schema, table)
    }
}

fn parse_mssql_config(input: &str) -> Result<Config, DbError> {
    // If it contains semicolons, it's ADO.NET format (tiberius native)
    if input.contains(';') {
        return Config::from_ado_string(input).map_err(|e| DbError {
            message: format!("Invalid SQL Server connection string: {}", e),
            code: None,
        });
    }

    // Try to convert PG-style key=value to ADO.NET format
    let mut parts = Vec::new();
    for pair in input.split_whitespace() {
        if let Some((key, value)) = pair.split_once('=') {
            let ado_key = match key.to_lowercase().as_str() {
                "host" | "server" => "Server",
                "database" | "dbname" => "Database",
                "user" | "username" | "user id" | "uid" => "User Id",
                "password" | "pwd" => "Password",
                _ => continue,
            };
            parts.push(format!("{}={}", ado_key, value));
        }
    }
    if parts.is_empty() {
        return Err(DbError {
            message: format!(
                "Invalid connection string. Expected format: \
                 Server=tcp:hostname,port;Database=db;User Id=user;Password=pass;TrustServerCertificate=true;"
            ),
            code: None,
        });
    }
    let ado_string = parts.join(";") + ";";
    Config::from_ado_string(&ado_string).map_err(|e| DbError {
        message: format!("Invalid connection string: {}", e),
        code: None,
    })
}

fn map_tiberius_error(e: tiberius::error::Error) -> DbError {
    DbError {
        message: format!("{}", e),
        code: None,
    }
}

fn map_io_error(e: std::io::Error) -> DbError {
    DbError {
        message: format!("Connection error: {}", e),
        code: None,
    }
}

fn mssql_type_to_string(col_type: ColumnType) -> String {
    match col_type {
        ColumnType::Null => "null",
        ColumnType::Bit | ColumnType::Bitn => "bit",
        ColumnType::Int1 => "tinyint",
        ColumnType::Int2 => "smallint",
        ColumnType::Int4 | ColumnType::Intn => "int",
        ColumnType::Int8 => "bigint",
        ColumnType::Float4 => "real",
        ColumnType::Float8 | ColumnType::Floatn => "float",
        ColumnType::Datetime | ColumnType::Datetimen => "datetime",
        ColumnType::Datetime2 => "datetime2",
        ColumnType::DatetimeOffsetn => "datetimeoffset",
        ColumnType::Daten => "date",
        ColumnType::Timen => "time",
        ColumnType::BigVarChar => "varchar",
        ColumnType::NVarchar => "nvarchar",
        ColumnType::BigChar => "char",
        ColumnType::NChar => "nchar",
        ColumnType::Text => "text",
        ColumnType::NText => "ntext",
        ColumnType::BigBinary | ColumnType::BigVarBin => "varbinary",
        ColumnType::Image => "image",
        ColumnType::Numericn => "numeric",
        ColumnType::Decimaln => "decimal",
        ColumnType::Money | ColumnType::Money4 => "money",
        ColumnType::Guid => "uniqueidentifier",
        ColumnType::Xml => "xml",
        _ => "unknown",
    }
    .to_string()
}

fn mssql_value_to_json(row: &Row, idx: usize) -> serde_json::Value {
    // Try types in order of specificity.
    // tiberius try_get returns Err if column type doesn't match, Ok(None) for NULL.

    if let Ok(Some(v)) = row.try_get::<bool, _>(idx) {
        return serde_json::Value::Bool(v);
    }
    if let Ok(Some(v)) = row.try_get::<i16, _>(idx) {
        return serde_json::Value::Number(v.into());
    }
    if let Ok(Some(v)) = row.try_get::<i32, _>(idx) {
        return serde_json::Value::Number(v.into());
    }
    if let Ok(Some(v)) = row.try_get::<i64, _>(idx) {
        return serde_json::Value::Number(v.into());
    }
    if let Ok(Some(v)) = row.try_get::<f32, _>(idx) {
        if let Some(n) = serde_json::Number::from_f64(v as f64) {
            return serde_json::Value::Number(n);
        }
    }
    if let Ok(Some(v)) = row.try_get::<f64, _>(idx) {
        if let Some(n) = serde_json::Number::from_f64(v) {
            return serde_json::Value::Number(n);
        }
    }
    if let Ok(Some(v)) = row.try_get::<&str, _>(idx) {
        return serde_json::Value::String(v.to_string());
    }
    if let Ok(Some(v)) = row.try_get::<uuid::Uuid, _>(idx) {
        return serde_json::Value::String(v.to_string());
    }
    if let Ok(Some(v)) = row.try_get::<chrono::NaiveDateTime, _>(idx) {
        return serde_json::Value::String(v.to_string());
    }
    if let Ok(Some(v)) = row.try_get::<chrono::NaiveDate, _>(idx) {
        return serde_json::Value::String(v.to_string());
    }
    if let Ok(Some(v)) = row.try_get::<chrono::NaiveTime, _>(idx) {
        return serde_json::Value::String(v.to_string());
    }

    // NULL or unsupported type
    serde_json::Value::Null
}
