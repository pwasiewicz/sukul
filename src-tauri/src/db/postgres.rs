use async_trait::async_trait;
use deadpool_postgres::{Manager, ManagerConfig, Pool, RecyclingMethod};
use tokio_postgres::types::Type;
use tokio_postgres::NoTls;
use std::collections::HashMap;
use std::time::Instant;
use tokio::sync::Mutex;

use super::types::*;
use super::DatabaseBackend;

pub struct PostgresBackend {
    pool: Pool,
    base_config: tokio_postgres::Config,
    db_pools: Mutex<HashMap<String, Pool>>,
    running_pids: Mutex<HashMap<String, i32>>,
}

impl PostgresBackend {
    async fn client_for_db(&self, database: &str) -> Result<deadpool_postgres::Object, DbError> {
        if self.base_config.get_dbname() == Some(database) {
            return self.pool.get().await.map_err(map_pool_error);
        }

        let mut pools = self.db_pools.lock().await;
        if let Some(pool) = pools.get(database) {
            return pool.get().await.map_err(map_pool_error);
        }

        let mut config = self.base_config.clone();
        config.dbname(database);

        let mgr_config = ManagerConfig {
            recycling_method: RecyclingMethod::Fast,
        };
        let mgr = Manager::from_config(config, NoTls, mgr_config);
        let pool = Pool::builder(mgr)
            .max_size(2)
            .build()
            .map_err(|e| DbError {
                message: format!("Failed to create pool for database '{}': {}", database, e),
                code: None,
            })?;

        let client = pool.get().await.map_err(map_pool_error)?;
        pools.insert(database.to_string(), pool);
        Ok(client)
    }
}

#[async_trait]
impl DatabaseBackend for PostgresBackend {
    async fn test_connection(connection_string: &str) -> Result<(), DbError>
    where
        Self: Sized,
    {
        let normalized = normalize_connection_string(connection_string);
        let (client, connection) = tokio_postgres::connect(&normalized, NoTls)
            .await
            .map_err(map_query_error)?;

        tokio::spawn(async move {
            if let Err(e) = connection.await {
                log::error!("Connection error: {}", e);
            }
        });

        client.simple_query("SELECT 1").await.map_err(|e| map_query_error(e))?;

        Ok(())
    }

    async fn connect(connection_string: &str) -> Result<Box<dyn DatabaseBackend>, DbError>
    where
        Self: Sized,
    {
        let normalized = normalize_connection_string(connection_string);
        let pg_config: tokio_postgres::Config = normalized
            .parse()
            .map_err(|e: tokio_postgres::Error| DbError {
                message: format!("Invalid connection string: {}", e),
                code: None,
            })?;

        let mgr_config = ManagerConfig {
            recycling_method: RecyclingMethod::Fast,
        };
        let mgr = Manager::from_config(pg_config.clone(), NoTls, mgr_config);
        let pool = Pool::builder(mgr)
            .max_size(5)
            .build()
            .map_err(|e| DbError {
                message: format!("Failed to create connection pool: {}", e),
                code: None,
            })?;

        // Verify the pool works
        let _client = pool.get().await.map_err(|e| DbError {
            message: format!("Failed to get connection from pool: {}", e),
            code: None,
        })?;

        Ok(Box::new(PostgresBackend {
            pool,
            base_config: pg_config,
            db_pools: Mutex::new(HashMap::new()),
            running_pids: Mutex::new(HashMap::new()),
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
        let client = match database {
            Some(db) => self.client_for_db(db).await?,
            None => self.pool.get().await.map_err(map_pool_error)?,
        };
        let pid_row = client
            .query_one("SELECT pg_backend_pid()", &[])
            .await
            .map_err(map_query_error)?;
        let pid: i32 = pid_row.get(0);
        {
            let mut pids = self.running_pids.lock().await;
            pids.insert(query_id.to_string(), pid);
        }

        let start = Instant::now();

        let result = async {
            let statements = split_sql_statements(sql);
            log::info!(
                "PG execute_query: split into {} statement(s)",
                statements.len()
            );
            let mut results: Vec<QueryResult> = Vec::new();

            for stmt_sql in &statements {
                let trimmed = stmt_sql.trim();
                if trimmed.is_empty() {
                    continue;
                }

                let stmt = client.prepare(trimmed).await.map_err(map_query_error)?;

                let columns: Vec<ColumnMeta> = stmt
                    .columns()
                    .iter()
                    .map(|col| ColumnMeta {
                        name: col.name().to_string(),
                        data_type: pg_type_to_string(col.type_()),
                    })
                    .collect();

                if columns.is_empty() {
                    // DML statement (INSERT/UPDATE/DELETE/CREATE/etc.)
                    let affected = client.execute(&stmt, &[]).await.map_err(map_query_error)?;
                    results.push(QueryResult {
                        columns: Vec::new(),
                        rows: Vec::new(),
                        row_count: affected as usize,
                        execution_time_ms: 0,
                    });
                } else {
                    let rows = client.query(&stmt, &[]).await.map_err(map_query_error)?;
                    let row_count = rows.len();
                    let result_rows: Vec<Vec<serde_json::Value>> = rows
                        .iter()
                        .map(|row| {
                            stmt.columns()
                                .iter()
                                .enumerate()
                                .map(|(i, col)| pg_value_to_json(row, i, col.type_()))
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
            }

            let total_execution_time_ms = start.elapsed().as_millis() as u64;
            Ok(MultiQueryResult {
                results,
                total_execution_time_ms,
            })
        }
        .await;

        {
            let mut pids = self.running_pids.lock().await;
            pids.remove(query_id);
        }

        result
    }

    async fn cancel_query(&self, query_id: &str) -> Result<(), DbError> {
        let pid = {
            let pid_guard = self.running_pids.lock().await;
            pid_guard.get(query_id).copied()
        };
        let pid = pid.ok_or_else(|| {
            DbError::from(format!(
                "No running PostgreSQL query to cancel for query_id '{}'",
                query_id
            ))
        })?;

        let client = self.pool.get().await.map_err(map_pool_error)?;
        let row = client
            .query_one("SELECT pg_cancel_backend($1)", &[&pid])
            .await
            .map_err(map_query_error)?;
        let cancelled: bool = row.get(0);
        if cancelled {
            Ok(())
        } else {
            Err(DbError::from("PostgreSQL did not acknowledge query cancellation".to_string()))
        }
    }

    async fn get_databases(&self) -> Result<Vec<String>, DbError> {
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

    async fn get_schemas(&self, database: &str) -> Result<Vec<String>, DbError> {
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

    async fn get_tables(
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

    async fn get_columns(
        &self,
        database: &str,
        schema: &str,
        table: &str,
    ) -> Result<Vec<ColumnInfo>, DbError> {
        let client = self.client_for_db(database).await?;

        let rows = client
            .query(
                "SELECT c.column_name, c.data_type, c.is_nullable, c.ordinal_position,
                        CASE WHEN pk.column_name IS NOT NULL THEN true ELSE false END as is_pk
                 FROM information_schema.columns c
                 LEFT JOIN (
                     SELECT ku.column_name
                     FROM information_schema.table_constraints tc
                     JOIN information_schema.key_column_usage ku
                         ON tc.constraint_name = ku.constraint_name
                         AND tc.table_schema = ku.table_schema
                     WHERE tc.constraint_type = 'PRIMARY KEY'
                         AND tc.table_schema = $1
                         AND tc.table_name = $2
                 ) pk ON c.column_name = pk.column_name
                 WHERE c.table_schema = $1 AND c.table_name = $2
                 ORDER BY c.ordinal_position",
                &[&schema, &table],
            )
            .await
            .map_err(map_query_error)?;

        Ok(rows
            .iter()
            .map(|r| ColumnInfo {
                name: r.get(0),
                data_type: r.get(1),
                is_nullable: r.get::<_, String>(2) == "YES",
                ordinal_position: r.get(3),
                is_primary_key: r.get(4),
            })
            .collect())
    }

    async fn get_routines(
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

    async fn get_routine_definition(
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

    async fn explain_query(
        &self,
        sql: &str,
        database: Option<&str>,
    ) -> Result<ExplainResult, DbError> {
        let client = match database {
            Some(db) => self.client_for_db(db).await?,
            None => self.pool.get().await.map_err(map_pool_error)?,
        };

        let start = Instant::now();
        let explain_sql = format!("EXPLAIN (FORMAT JSON) {}", sql);
        let messages = client.simple_query(&explain_sql).await.map_err(map_query_error)?;
        let execution_time_ms = start.elapsed().as_millis() as u64;

        let mut plan_parts = Vec::new();
        for msg in &messages {
            if let tokio_postgres::SimpleQueryMessage::Row(row) = msg {
                if let Some(val) = row.get(0) {
                    plan_parts.push(val.to_string());
                }
            }
        }
        let plan = if plan_parts.is_empty() { "[]".to_string() } else { plan_parts.join("\n") };

        Ok(ExplainResult {
            plan,
            execution_time_ms,
        })
    }

    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::Postgres
    }

    fn build_select_query(&self, schema: &str, table: &str, limit: u32) -> String {
        format!(r#"SELECT * FROM "{}"."{}" LIMIT {};"#, schema, table, limit)
    }
}

fn map_pool_error(e: deadpool_postgres::PoolError) -> DbError {
    DbError {
        message: format!("Connection pool error: {}", e),
        code: None,
    }
}

fn map_query_error(e: tokio_postgres::Error) -> DbError {
    if let Some(db_err) = e.as_db_error() {
        let code = db_err.code().code().to_string();
        let severity = db_err.severity();

        let mut msg = format!("{}: {} - {}", severity, code, db_err.message());

        if let Some(detail) = db_err.detail() {
            msg.push_str(&format!("\nDETAIL: {}", detail));
        }
        if let Some(hint) = db_err.hint() {
            msg.push_str(&format!("\nHINT: {}", hint));
        }
        if let Some(where_) = db_err.where_() {
            msg.push_str(&format!("\nCONTEXT: {}", where_));
        }
        if let Some(schema) = db_err.schema() {
            msg.push_str(&format!("\nSCHEMA: {}", schema));
        }
        if let Some(table) = db_err.table() {
            msg.push_str(&format!("\nTABLE: {}", table));
        }
        if let Some(column) = db_err.column() {
            msg.push_str(&format!("\nCOLUMN: {}", column));
        }
        if let Some(constraint) = db_err.constraint() {
            msg.push_str(&format!("\nCONSTRAINT: {}", constraint));
        }
        if let Some(pos) = db_err.position() {
            match pos {
                tokio_postgres::error::ErrorPosition::Original(p) => {
                    msg.push_str(&format!("\nPOSITION: {}", p));
                }
                tokio_postgres::error::ErrorPosition::Internal { position, query } => {
                    msg.push_str(&format!("\nINTERNAL POSITION: {} in query: {}", position, query));
                }
            }
        }

        DbError {
            message: msg,
            code: Some(code),
        }
    } else {
        DbError {
            message: format!("{}", e),
            code: e.code().map(|c| c.code().to_string()),
        }
    }
}

/// Converts .NET/ADO.NET style connection strings to tokio-postgres format.
/// Handles: Host→host, Port→port, Database→dbname, Username/User Id→user, Password→password
/// Also handles semicolon-separated key=value pairs.
fn normalize_connection_string(input: &str) -> String {
    // If it looks like a postgres:// URI or already uses spaces, pass through
    if input.starts_with("postgres://") || input.starts_with("postgresql://") {
        return input.to_string();
    }

    // If it contains semicolons, it's .NET format
    if input.contains(';') {
        let mut parts = Vec::new();
        for pair in input.split(';') {
            let pair = pair.trim();
            if pair.is_empty() {
                continue;
            }
            if let Some((key, value)) = pair.split_once('=') {
                let pg_key = match key.trim().to_lowercase().as_str() {
                    "host" | "server" | "data source" => "host",
                    "port" => "port",
                    "database" | "initial catalog" => "dbname",
                    "username" | "user id" | "uid" | "user" => "user",
                    "password" | "pwd" => "password",
                    "sslmode" | "ssl mode" => "sslmode",
                    _ => continue, // skip unknown keys
                };
                parts.push(format!("{}={}", pg_key, value.trim()));
            }
        }
        return parts.join(" ");
    }

    // Already in PG key-value format
    input.to_string()
}

fn pg_type_to_string(pg_type: &Type) -> String {
    match *pg_type {
        Type::BOOL => "boolean".to_string(),
        Type::INT2 => "smallint".to_string(),
        Type::INT4 => "integer".to_string(),
        Type::INT8 => "bigint".to_string(),
        Type::FLOAT4 => "real".to_string(),
        Type::FLOAT8 => "double precision".to_string(),
        Type::NUMERIC => "numeric".to_string(),
        Type::VARCHAR => "varchar".to_string(),
        Type::TEXT => "text".to_string(),
        Type::CHAR => "char".to_string(),
        Type::TIMESTAMP => "timestamp".to_string(),
        Type::TIMESTAMPTZ => "timestamptz".to_string(),
        Type::DATE => "date".to_string(),
        Type::TIME => "time".to_string(),
        Type::UUID => "uuid".to_string(),
        Type::JSON | Type::JSONB => "json".to_string(),
        Type::BYTEA => "bytea".to_string(),
        _ => pg_type.name().to_string(),
    }
}

/// Split SQL text into individual statements on semicolons,
/// respecting single-quoted strings, double-quoted identifiers,
/// dollar-quoted strings ($$...$$, $tag$...$tag$), line comments (--),
/// and block comments (/* */).
fn split_sql_statements(sql: &str) -> Vec<&str> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut splits = Vec::new();
    let mut start = 0;
    let mut i = 0;

    while i < len {
        match bytes[i] {
            b'\'' => {
                // Single-quoted string: skip to closing '
                i += 1;
                while i < len {
                    if bytes[i] == b'\'' {
                        i += 1;
                        if i < len && bytes[i] == b'\'' {
                            i += 1; // escaped ''
                        } else {
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
            }
            b'"' => {
                // Double-quoted identifier: skip to closing "
                i += 1;
                while i < len {
                    if bytes[i] == b'"' {
                        i += 1;
                        if i < len && bytes[i] == b'"' {
                            i += 1; // escaped ""
                        } else {
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
            }
            b'$' => {
                // Dollar-quoted string: find the tag ($$ or $tag$)
                let tag_start = i;
                i += 1;
                while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                    i += 1;
                }
                if i < len && bytes[i] == b'$' {
                    let tag = &sql[tag_start..=i];
                    i += 1;
                    // Find closing tag
                    if let Some(pos) = sql[i..].find(tag) {
                        i += pos + tag.len();
                    }
                    // else: unterminated dollar quote, consume rest
                }
                // else: just a $ sign, continue
            }
            b'-' if i + 1 < len && bytes[i + 1] == b'-' => {
                // Line comment: skip to end of line
                i += 2;
                while i < len && bytes[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if i + 1 < len && bytes[i + 1] == b'*' => {
                // Block comment: skip to */  (supports nesting)
                i += 2;
                let mut depth = 1;
                while i + 1 < len && depth > 0 {
                    if bytes[i] == b'/' && bytes[i + 1] == b'*' {
                        depth += 1;
                        i += 2;
                    } else if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                        depth -= 1;
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
            }
            b';' => {
                splits.push(&sql[start..i]);
                i += 1;
                start = i;
            }
            _ => {
                i += 1;
            }
        }
    }

    // Last segment (after last semicolon or entire string if no semicolons)
    let last = &sql[start..];
    if !last.trim().is_empty() {
        splits.push(last);
    }

    // If no splits found but input is non-empty, return the whole input
    if splits.is_empty() && !sql.trim().is_empty() {
        splits.push(sql);
    }

    splits
}

fn pg_value_to_json(
    row: &tokio_postgres::Row,
    idx: usize,
    pg_type: &Type,
) -> serde_json::Value {
    match *pg_type {
        Type::BOOL => row
            .try_get::<_, Option<bool>>(idx)
            .ok()
            .flatten()
            .map(serde_json::Value::Bool)
            .unwrap_or(serde_json::Value::Null),
        Type::INT2 => row
            .try_get::<_, Option<i16>>(idx)
            .ok()
            .flatten()
            .map(|v| serde_json::Value::Number(v.into()))
            .unwrap_or(serde_json::Value::Null),
        Type::INT4 => row
            .try_get::<_, Option<i32>>(idx)
            .ok()
            .flatten()
            .map(|v| serde_json::Value::Number(v.into()))
            .unwrap_or(serde_json::Value::Null),
        Type::INT8 => row
            .try_get::<_, Option<i64>>(idx)
            .ok()
            .flatten()
            .map(|v| serde_json::Value::Number(v.into()))
            .unwrap_or(serde_json::Value::Null),
        Type::FLOAT4 => row
            .try_get::<_, Option<f32>>(idx)
            .ok()
            .flatten()
            .and_then(|v| serde_json::Number::from_f64(v as f64))
            .map(serde_json::Value::Number)
            .unwrap_or(serde_json::Value::Null),
        Type::FLOAT8 => row
            .try_get::<_, Option<f64>>(idx)
            .ok()
            .flatten()
            .and_then(serde_json::Number::from_f64)
            .map(serde_json::Value::Number)
            .unwrap_or(serde_json::Value::Null),
        Type::NUMERIC => row
            .try_get::<_, Option<rust_decimal::Decimal>>(idx)
            .ok()
            .flatten()
            .map(|v| serde_json::Value::String(v.to_string()))
            .unwrap_or(serde_json::Value::Null),
        Type::UUID => row
            .try_get::<_, Option<uuid::Uuid>>(idx)
            .ok()
            .flatten()
            .map(|v| serde_json::Value::String(v.to_string()))
            .unwrap_or(serde_json::Value::Null),
        Type::TIMESTAMP => row
            .try_get::<_, Option<chrono::NaiveDateTime>>(idx)
            .ok()
            .flatten()
            .map(|v| serde_json::Value::String(v.format("%Y-%m-%d %H:%M:%S%.f").to_string()))
            .unwrap_or(serde_json::Value::Null),
        Type::TIMESTAMPTZ => row
            .try_get::<_, Option<chrono::DateTime<chrono::Utc>>>(idx)
            .ok()
            .flatten()
            .map(|v| serde_json::Value::String(v.to_rfc3339()))
            .unwrap_or(serde_json::Value::Null),
        Type::DATE => row
            .try_get::<_, Option<chrono::NaiveDate>>(idx)
            .ok()
            .flatten()
            .map(|v| serde_json::Value::String(v.to_string()))
            .unwrap_or(serde_json::Value::Null),
        Type::TIME => row
            .try_get::<_, Option<chrono::NaiveTime>>(idx)
            .ok()
            .flatten()
            .map(|v| serde_json::Value::String(v.to_string()))
            .unwrap_or(serde_json::Value::Null),
        Type::BYTEA => row
            .try_get::<_, Option<Vec<u8>>>(idx)
            .ok()
            .flatten()
            .map(|v| {
                let hex: String = v.iter().map(|b| format!("{:02x}", b)).collect();
                serde_json::Value::String(format!("\\x{}", hex))
            })
            .unwrap_or(serde_json::Value::Null),
        Type::JSON | Type::JSONB => row
            .try_get::<_, Option<serde_json::Value>>(idx)
            .ok()
            .flatten()
            .unwrap_or(serde_json::Value::Null),
        _ => match row.try_get::<_, Option<String>>(idx) {
            Ok(Some(v)) => serde_json::Value::String(v),
            Ok(None) => serde_json::Value::Null,
            Err(_) => row
                .try_get::<_, Option<RawPgBytes>>(idx)
                .ok()
                .flatten()
                .map(|bytes| {
                    let type_name = pg_type.name();
                    if type_name == "geography" || type_name == "geometry" {
                        if let Some(wkt) = ewkb_to_wkt(&bytes.0) {
                            return serde_json::Value::String(wkt);
                        }
                    }
                    let hex: String = bytes.0.iter().map(|b| format!("{:02x}", b)).collect();
                    serde_json::Value::String(format!("0x{}", hex))
                })
                .unwrap_or(serde_json::Value::Null),
        },
    }
}

/// Wrapper to extract raw bytes from any PG type (fallback for extension types)
struct RawPgBytes(Vec<u8>);

impl<'a> postgres_types::FromSql<'a> for RawPgBytes {
    fn from_sql(
        _ty: &Type,
        raw: &'a [u8],
    ) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        Ok(RawPgBytes(raw.to_vec()))
    }

    fn accepts(_ty: &Type) -> bool {
        true
    }
}

// --- PostGIS EWKB → WKT parser ---

fn ewkb_to_wkt(data: &[u8]) -> Option<String> {
    let mut r = EwkbReader::new(data);
    let (wkt, srid) = r.read_geometry(0)?;
    if let Some(srid) = srid {
        Some(format!("SRID={};{}", srid, wkt))
    } else {
        Some(wkt)
    }
}

struct EwkbReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> EwkbReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn read_u8(&mut self) -> Option<u8> {
        if self.pos < self.data.len() {
            let v = self.data[self.pos];
            self.pos += 1;
            Some(v)
        } else {
            None
        }
    }

    fn read_u32(&mut self, le: bool) -> Option<u32> {
        if self.pos + 4 > self.data.len() {
            return None;
        }
        let b: [u8; 4] = self.data[self.pos..self.pos + 4].try_into().ok()?;
        self.pos += 4;
        Some(if le { u32::from_le_bytes(b) } else { u32::from_be_bytes(b) })
    }

    fn read_f64(&mut self, le: bool) -> Option<f64> {
        if self.pos + 8 > self.data.len() {
            return None;
        }
        let b: [u8; 8] = self.data[self.pos..self.pos + 8].try_into().ok()?;
        self.pos += 8;
        Some(if le { f64::from_le_bytes(b) } else { f64::from_be_bytes(b) })
    }

    fn read_coord(&mut self, le: bool, dims: usize) -> Option<String> {
        let mut parts = Vec::with_capacity(dims);
        for _ in 0..dims {
            parts.push(format!("{}", self.read_f64(le)?));
        }
        Some(parts.join(" "))
    }

    fn read_coord_ring(&mut self, le: bool, dims: usize) -> Option<String> {
        let count = self.read_u32(le)? as usize;
        if count > 1_000_000 {
            return None;
        }
        let mut coords = Vec::with_capacity(count);
        for _ in 0..count {
            coords.push(self.read_coord(le, dims)?);
        }
        Some(coords.join(", "))
    }

    /// Zwraca (wkt_string, Option<srid>). SRID propagowany tylko z top-level geometry.
    fn read_geometry(&mut self, depth: usize) -> Option<(String, Option<u32>)> {
        if depth > 8 {
            return None;
        }

        let le = self.read_u8()? == 0x01;
        let type_int = self.read_u32(le)?;

        let has_srid = (type_int & 0x20000000) != 0;
        let has_z = (type_int & 0x80000000) != 0;
        let has_m = (type_int & 0x40000000) != 0;
        let geom_type = type_int & 0xFF;

        let srid = if has_srid {
            Some(self.read_u32(le)?)
        } else {
            None
        };

        let dims = 2 + has_z as usize + has_m as usize;

        let dim_suffix = match (has_z, has_m) {
            (true, true) => " ZM",
            (true, false) => " Z",
            (false, true) => " M",
            (false, false) => "",
        };

        let wkt = match geom_type {
            1 => {
                let coord = self.read_coord(le, dims)?;
                format!("POINT{}({})", dim_suffix, coord)
            }
            2 => {
                let coords = self.read_coord_ring(le, dims)?;
                format!("LINESTRING{}({})", dim_suffix, coords)
            }
            3 => {
                let ring_count = self.read_u32(le)? as usize;
                if ring_count > 10_000 {
                    return None;
                }
                let mut rings = Vec::with_capacity(ring_count);
                for _ in 0..ring_count {
                    rings.push(format!("({})", self.read_coord_ring(le, dims)?));
                }
                format!("POLYGON{}({})", dim_suffix, rings.join(", "))
            }
            4 | 5 | 6 | 7 => {
                let type_name = match geom_type {
                    4 => "MULTIPOINT",
                    5 => "MULTILINESTRING",
                    6 => "MULTIPOLYGON",
                    _ => "GEOMETRYCOLLECTION",
                };
                let count = self.read_u32(le)? as usize;
                if count > 100_000 {
                    return None;
                }
                let mut geoms = Vec::with_capacity(count);
                for _ in 0..count {
                    let (sub_wkt, _) = self.read_geometry(depth + 1)?;
                    geoms.push(sub_wkt);
                }
                format!("{}{}({})", type_name, dim_suffix, geoms.join(", "))
            }
            _ => return None,
        };

        Some((wkt, srid))
    }
}
