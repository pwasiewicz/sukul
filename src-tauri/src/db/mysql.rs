use async_trait::async_trait;
use mysql_async::prelude::*;
use mysql_async::{Conn, Opts, OptsBuilder, Pool, SslOpts, Value as MysqlValue};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::Mutex;

use super::types::*;
use super::progress::RowSink;
use super::DatabaseBackend;

mod activity;
mod details;
mod dump;
mod security;
mod server;

pub struct MysqlBackend {
    pool: Pool,
    /// Dedykowane polaczenie per karta (USE, SET, zmienne sesji, transakcje).
    sessions: Mutex<HashMap<String, Arc<Mutex<Option<Conn>>>>>,
    running_connection_ids: Mutex<HashMap<String, u32>>,
    /// Katalog kont tego serwera (kolumny mysql.user, tabele rol) - raz na polaczenie.
    security_flavor: tokio::sync::OnceCell<security::Flavor>,
    /// Odmiana i wersja serwera (monitor aktywnosci) - raz na polaczenie.
    server_info: tokio::sync::OnceCell<server::ServerInfo>,
    /// Polaczenia pobierane z puli (metadane, sesje kart) - etykieta "app" w monitorze.
    app_connections: super::activity::AppConnections,
    /// Zrodlo listy watkow, ktore zadzialalo (uprawnienia, performance_schema) - raz ustalone.
    activity_source: std::sync::Mutex<Option<activity::Source>>,
}

/// Stan transakcji z flagi SERVER_STATUS_IN_TRANS ostatniego pakietu OK/EOF (serwer wysyla ja
/// po kazdej instrukcji, takze na koncu result setu). Po bledzie mysql_async go nie trzyma —
/// wtedy probka `DO 0`. MySQL nie ma stanu "przerwanej" transakcji.
async fn probe_tx(conn: &mut Conn) -> Result<TxStatus, mysql_async::Error> {
    if conn.last_ok_packet().is_none() {
        conn.query_drop("DO 0").await?;
    }
    let in_trans = conn.last_ok_packet().is_some_and(|ok| {
        ok.status_flags()
            .contains(mysql_async::consts::StatusFlags::SERVER_STATUS_IN_TRANS)
    });
    Ok(if in_trans { TxStatus::Active } else { TxStatus::Idle })
}

/// Stan na sesji karty. Blad polaczenia = sesja od nowa (`*slot = None`), transakcji juz nie ma.
async fn session_tx_status(slot: &mut Option<Conn>) -> Option<TxStatus> {
    let conn = slot.as_mut()?;
    match probe_tx(conn).await {
        Ok(status) => Some(status),
        Err(e @ mysql_async::Error::Server(_)) => {
            log::warn!("MySQL transaction status probe failed: {}", e);
            None
        }
        Err(e) => {
            log::warn!("MySQL transaction status probe failed: {}", e);
            *slot = None;
            Some(TxStatus::Idle)
        }
    }
}

impl MysqlBackend {
    /// Polaczenie z puli, zapamietane jako polaczenie aplikacji (id polaczen MySQL rosna -
    /// rejestr porzadkuje migawka monitora).
    async fn pool_conn(&self) -> Result<Conn, mysql_async::Error> {
        let conn = self.pool.get_conn().await?;
        self.app_connections.register(i64::from(conn.id()), None);
        Ok(conn)
    }

    async fn session(&self, query_id: &str) -> Arc<Mutex<Option<Conn>>> {
        self.sessions
            .lock()
            .await
            .entry(query_id.to_string())
            .or_default()
            .clone()
    }
}

const MAINTENANCE_CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
/// Ile DROP DATABASE czeka na blokady metadanych otwartych transakcji.
const DROP_LOCK_WAIT_SECS: u32 = 15;

/// `` `name` `` z escapowaniem backticka.
fn quote_ident(name: &str) -> String {
    format!("`{}`", name.replace('`', "``"))
}

#[async_trait]
impl DatabaseBackend for MysqlBackend {
    async fn test_connection(connection_string: &str) -> Result<(), DbError>
    where
        Self: Sized,
    {
        let opts = parse_mysql_opts(connection_string)?;
        let pool = Pool::new(opts);
        let mut conn = pool.get_conn().await.map_err(map_mysql_error)?;
        conn.query_drop("SELECT 1").await.map_err(map_mysql_error)?;
        drop(conn);
        pool.disconnect().await.map_err(map_mysql_error)?;
        Ok(())
    }

    async fn connect(connection_string: &str) -> Result<Box<dyn DatabaseBackend>, DbError>
    where
        Self: Sized,
    {
        let opts = parse_mysql_opts(connection_string)?;
        let pool = Pool::new(opts);

        // Verify connection
        let mut conn = pool.get_conn().await.map_err(map_mysql_error)?;
        conn.query_drop("SELECT 1").await.map_err(map_mysql_error)?;
        drop(conn);

        Ok(Box::new(MysqlBackend {
            pool,
            sessions: Mutex::new(HashMap::new()),
            running_connection_ids: Mutex::new(HashMap::new()),
            security_flavor: tokio::sync::OnceCell::new(),
            server_info: tokio::sync::OnceCell::new(),
            app_connections: Default::default(),
            activity_source: std::sync::Mutex::new(None),
        }))
    }

    async fn disconnect(&self) -> Result<(), DbError> {
        // Polaczenia sesji wracaja do puli przy dropie, wiec najpierw sesje, potem pula
        self.sessions.lock().await.clear();
        self.pool.clone().disconnect().await.map_err(map_mysql_error)
    }

    async fn close_session(&self, query_id: &str) {
        self.sessions.lock().await.remove(query_id);
    }

    async fn end_transaction(&self, query_id: &str, commit: bool) -> Result<EndTransactionResult, DbError> {
        let session = self.sessions.lock().await.get(query_id).cloned();
        let Some(session) = session else { return Ok(EndTransactionResult::no_transaction()) };
        let mut slot = session.lock().await;
        if slot.is_none() {
            return Ok(EndTransactionResult::no_transaction());
        }
        let before = session_tx_status(&mut slot).await;
        if let Some(early) = EndTransactionResult::precheck(before, commit) {
            return Ok(early);
        }
        let Some(conn) = slot.as_mut() else { return Ok(EndTransactionResult::no_transaction()) };
        let error = match conn.query_drop(if commit { "COMMIT" } else { "ROLLBACK" }).await {
            Ok(()) => None,
            Err(e @ mysql_async::Error::Server(_)) => Some(map_mysql_error(e)),
            Err(e) => {
                // Polaczenie w nieznanym stanie — wynik COMMIT niepewny, sesja od nowa
                *slot = None;
                return Err(map_mysql_error(e));
            }
        };
        // Stan nieznany: ostroznie "trwa" — plakietka zostaje, uzytkownik moze ponowic
        let status = session_tx_status(&mut slot).await.unwrap_or(TxStatus::Active);
        Ok(EndTransactionResult::finished(status, error))
    }

    async fn transaction_status(&self, query_id: &str) -> Option<TxStatus> {
        let session = self.sessions.lock().await.get(query_id).cloned();
        let Some(session) = session else { return Some(TxStatus::Idle) };
        let mut slot = session.lock().await;
        if slot.is_none() {
            return Some(TxStatus::Idle);
        }
        session_tx_status(&mut slot).await
    }

    async fn execute_query(
        &self,
        query_id: &str,
        sql: &str,
        database: Option<&str>,
        sink: &RowSink<'_>,
    ) -> Result<MultiQueryResult, DbError> {
        let session = self.session(query_id).await;
        let mut slot = session.lock().await;
        if slot.is_none() {
            *slot = Some(self.pool_conn().await.map_err(map_mysql_error)?);
        }
        let conn = slot.as_mut().expect("session connection");

        self.running_connection_ids
            .lock()
            .await
            .insert(query_id.to_string(), conn.id());

        let start = Instant::now();
        let mut results: Vec<QueryResult> = Vec::new();
        let mut messages: Vec<QueryMessage> = Vec::new();
        let result = async {
            // Switch database context if requested
            if let Some(db) = database {
                conn.query_drop(format!("USE {}", quote_ident(db))).await?;
            }

            let mut query_result = conn.query_iter(sql).await?;
            let mut set_idx = 0usize;

            // Wynik petli: ostrzezenia ostatniej instrukcji — SHOW WARNINGS po calym wsadzie widzi tylko ja
            let last_warnings = loop {
                let columns: Vec<ColumnMeta> = query_result
                    .columns_ref()
                    .iter()
                    .map(|c| ColumnMeta {
                        name: c.name_str().to_string(),
                        data_type: mysql_type_to_string(c.column_type()),
                    })
                    .collect();

                // Strumieniowo; ponad limit wiersze sa czytane i odrzucane
                // (protokol wymaga dociagniecia result setu do konca).
                let mut result_rows: Vec<Vec<serde_json::Value>> = Vec::new();
                let mut truncated = false;
                while let Some(row) = query_result.next().await? {
                    sink.accept(&mut result_rows, &mut truncated, || {
                        row.unwrap().iter().map(mysql_value_to_json).collect()
                    });
                }

                let affected = query_result.affected_rows();
                if columns.is_empty() {
                    // OK packet: jak klient mysql — "Query OK, N rows affected" + info serwera
                    let info = query_result.info();
                    let mut text = rows_affected_text(affected);
                    if !info.is_empty() {
                        text.push_str(&format!(" \u{2014} {}", info.trim()));
                    }
                    messages.push(QueryMessage::rows(text, None));
                } else {
                    let n = result_rows.len();
                    messages.push(QueryMessage::rows(
                        format!(
                            "({} row{} returned{})",
                            n,
                            if n == 1 { "" } else { "s" },
                            if truncated { ", truncated to row limit" } else { "" }
                        ),
                        None,
                    ));
                }
                let warnings = query_result.warnings();
                let row_count = if !result_rows.is_empty() {
                    result_rows.len()
                } else {
                    affected as usize
                };

                log::info!(
                    "MySQL result set {}: {} col(s), {} row(s), {} affected",
                    set_idx,
                    columns.len(),
                    result_rows.len(),
                    affected
                );
                set_idx += 1;

                if !columns.is_empty() || row_count > 0 {
                    results.push(QueryResult {
                        columns,
                        rows: result_rows,
                        row_count,
                        execution_time_ms: 0,
                        truncated,
                    });
                }

                if query_result.is_empty() {
                    break warnings;
                }
                if warnings > 0 {
                    // Szczegoly sa juz nadpisane przez nastepna instrukcje — tylko liczba
                    messages.push(QueryMessage::new(
                        MessageKind::Warning,
                        None,
                        format!("{} warning{}", warnings, if warnings == 1 { "" } else { "s" }),
                        None,
                    ));
                }
            };
            drop(query_result);

            if last_warnings > 0 {
                // Best effort: brak szczegolow nie psuje wyniku. get_opt — `query::<(..)>` panikuje
                // przy niezgodnym typie kolumny
                match conn.query::<mysql_async::Row, _>("SHOW WARNINGS").await {
                    Ok(rows) => {
                        for row in rows {
                            let level: String = row.get_opt(0).and_then(Result::ok).unwrap_or_default();
                            let code: u32 = row.get_opt(1).and_then(Result::ok).unwrap_or_default();
                            let message: String = row.get_opt(2).and_then(Result::ok).unwrap_or_default();
                            let kind = match level.as_str() {
                                "Error" => MessageKind::Error,
                                "Warning" => MessageKind::Warning,
                                _ => MessageKind::Info,
                            };
                            messages.push(QueryMessage::new(kind, Some(format!("{} {}", level, code)), message, None));
                        }
                    }
                    Err(e) => log::warn!("MySQL SHOW WARNINGS failed: {}", e),
                }
            }
            Ok::<_, mysql_async::Error>(())
        }
        .await;

        self.running_connection_ids.lock().await.remove(query_id);

        // Blad serwera konczy wsad; wyniki instrukcji przed nim zostaja
        let error = match result {
            Ok(()) => None,
            Err(mysql_async::Error::Server(e)) => {
                messages.push(QueryMessage::new(
                    MessageKind::Error,
                    Some(format!("Error {} ({})", e.code, e.state)),
                    e.message.clone(),
                    None,
                ));
                Some(map_mysql_error(mysql_async::Error::Server(e)))
            }
            Err(e) => {
                // Polaczenie w nieznanym stanie - nastepne uruchomienie wezmie nowe z puli
                *slot = None;
                return Err(map_mysql_error(e));
            }
        };

        let transaction = session_tx_status(&mut slot).await;

        Ok(MultiQueryResult {
            results,
            total_execution_time_ms: start.elapsed().as_millis() as u64,
            messages,
            error,
            transaction,
        })
    }

    async fn cancel_query(&self, query_id: &str) -> Result<(), DbError> {
        let conn_id = {
            let lock = self.running_connection_ids.lock().await;
            lock.get(query_id).copied()
        };
        let conn_id = conn_id.ok_or_else(|| {
            DbError::from(format!(
                "No running MySQL query to cancel for query_id '{}'",
                query_id
            ))
        })?;

        let mut control_conn = self.pool_conn().await.map_err(map_mysql_error)?;
        control_conn
            .query_drop(format!("KILL QUERY {}", conn_id))
            .await
            .map_err(map_mysql_error)?;

        Ok(())
    }

    async fn get_databases(&self) -> Result<Vec<String>, DbError> {
        let mut conn = self.pool_conn().await.map_err(map_mysql_error)?;
        let rows: Vec<String> = conn.query("SHOW DATABASES").await.map_err(map_mysql_error)?;

        let system_dbs = [
            "information_schema",
            "mysql",
            "performance_schema",
            "sys",
        ];

        Ok(rows
            .into_iter()
            .filter(|name| !system_dbs.contains(&name.as_str()))
            .collect())
    }

    async fn get_schemas(&self, database: &str) -> Result<Vec<String>, DbError> {
        // MySQL: database IS the schema
        Ok(vec![database.to_string()])
    }

    async fn get_tables(
        &self,
        _database: &str,
        schema: &str,
    ) -> Result<Vec<TableInfo>, DbError> {
        let mut conn = self.pool_conn().await.map_err(map_mysql_error)?;
        let rows: Vec<mysql_async::Row> = conn
            .exec(
                "SELECT TABLE_NAME, TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES \
                 WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME",
                (schema,),
            )
            .await
            .map_err(map_mysql_error)?;

        Ok(rows
            .iter()
            .map(|r| TableInfo {
                name: r.get::<String, _>(0).unwrap_or_default(),
                table_type: r.get::<String, _>(1).unwrap_or_default(),
            })
            .collect())
    }

    async fn get_table_details(
        &self,
        _database: &str,
        schema: &str,
        table: &str,
        with_definitions: bool,
    ) -> Result<TableDetails, DbError> {
        // database = schema
        self.table_details(schema, table, with_definitions).await
    }

    async fn get_schema_columns(
        &self,
        _database: &str,
        schema: &str,
    ) -> Result<Vec<TableColumns>, DbError> {
        let mut conn = self.pool_conn().await.map_err(map_mysql_error)?;
        let rows: Vec<mysql_async::Row> = conn
            .exec(
                "SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE, IS_NULLABLE, ORDINAL_POSITION, \
                 CASE WHEN COLUMN_KEY = 'PRI' THEN 1 ELSE 0 END AS is_pk \
                 FROM INFORMATION_SCHEMA.COLUMNS \
                 WHERE TABLE_SCHEMA = ? \
                 ORDER BY TABLE_NAME, ORDINAL_POSITION",
                (schema,),
            )
            .await
            .map_err(map_mysql_error)?;

        Ok(super::group_table_columns(rows.iter().map(|r| {
            (
                r.get::<String, _>(0).unwrap_or_default(),
                ColumnInfo {
                    name: r.get::<String, _>(1).unwrap_or_default(),
                    data_type: r.get::<String, _>(2).unwrap_or_default(),
                    is_nullable: r.get::<String, _>(3).unwrap_or_default() == "YES",
                    ordinal_position: r.get::<i32, _>(4).unwrap_or(0),
                    is_primary_key: r.get::<i32, _>(5).unwrap_or(0) != 0,
                },
            )
        })))
    }

    async fn get_routines(
        &self,
        _database: &str,
        schema: &str,
    ) -> Result<Vec<RoutineInfo>, DbError> {
        let mut conn = self.pool_conn().await.map_err(map_mysql_error)?;
        let rows: Vec<mysql_async::Row> = conn
            .exec(
                "SELECT ROUTINE_NAME, ROUTINE_TYPE, DATA_TYPE \
                 FROM INFORMATION_SCHEMA.ROUTINES \
                 WHERE ROUTINE_SCHEMA = ? \
                 ORDER BY ROUTINE_TYPE, ROUTINE_NAME",
                (schema,),
            )
            .await
            .map_err(map_mysql_error)?;

        Ok(rows
            .iter()
            .map(|r| RoutineInfo {
                name: r.get::<String, _>(0).unwrap_or_default(),
                routine_type: r.get::<String, _>(1).unwrap_or_default(),
                data_type: r.get::<Option<String>, _>(2).unwrap_or(None),
            })
            .collect())
    }

    async fn get_object_index(&self, database: &str) -> Result<Vec<ObjectInfo>, DbError> {
        // database = schema
        let mut conn = self.pool_conn().await.map_err(map_mysql_error)?;
        let rows: Vec<mysql_async::Row> = conn
            .exec(
                "SELECT TABLE_SCHEMA, TABLE_NAME, \
                        CASE WHEN TABLE_TYPE = 'BASE TABLE' THEN 'table' ELSE 'view' END \
                 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ? \
                 UNION ALL \
                 SELECT ROUTINE_SCHEMA, ROUTINE_NAME, \
                        CASE WHEN ROUTINE_TYPE = 'PROCEDURE' THEN 'procedure' ELSE 'function' END \
                 FROM INFORMATION_SCHEMA.ROUTINES WHERE ROUTINE_SCHEMA = ?",
                (database, database),
            )
            .await
            .map_err(map_mysql_error)?;

        Ok(rows
            .iter()
            .map(|r| ObjectInfo {
                schema: r.get::<String, _>(0).unwrap_or_default(),
                name: r.get::<String, _>(1).unwrap_or_default(),
                kind: r.get::<String, _>(2).unwrap_or_default(),
            })
            .collect())
    }

    async fn get_foreign_keys(
        &self,
        _database: &str,
        schema: &str,
    ) -> Result<Vec<ForeignKeyInfo>, DbError> {
        let mut conn = self.pool_conn().await.map_err(map_mysql_error)?;
        let rows: Vec<mysql_async::Row> = conn
            .exec(
                "SELECT CONSTRAINT_NAME, TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, \
                 REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME \
                 FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE \
                 WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL \
                 ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION",
                (schema,),
            )
            .await
            .map_err(map_mysql_error)?;

        let s = |r: &mysql_async::Row, i: usize| r.get::<String, _>(i).unwrap_or_default();
        Ok(super::group_foreign_keys(rows.iter().map(|r| {
            (s(r, 0), s(r, 1), s(r, 2), s(r, 3), s(r, 4), s(r, 5), s(r, 6))
        })))
    }

    async fn get_routine_definition(
        &self,
        _database: &str,
        schema: &str,
        routine_name: &str,
    ) -> Result<String, DbError> {
        let mut conn = self.pool_conn().await.map_err(map_mysql_error)?;
        let row: Option<String> = conn
            .exec_first(
                "SELECT ROUTINE_DEFINITION FROM INFORMATION_SCHEMA.ROUTINES \
                 WHERE ROUTINE_SCHEMA = ? AND ROUTINE_NAME = ?",
                (schema, routine_name),
            )
            .await
            .map_err(map_mysql_error)?;

        match row {
            Some(def) => Ok(def),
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
        let mut conn = self.pool_conn().await.map_err(map_mysql_error)?;

        if let Some(db) = database {
            conn.query_drop(format!("USE {}", quote_ident(db)))
                .await
                .map_err(map_mysql_error)?;
        }

        let start = Instant::now();
        let explain_sql = format!("EXPLAIN FORMAT=JSON {}", sql);
        // Prepared statement: serwer przyjmuje w nim jedna instrukcje. Zwykle zapytanie
        // (multi-statement) wykonaloby naprawde wszystko po pierwszym `;`
        let plan: Option<String> = conn.exec_first(&explain_sql, ()).await.map_err(map_mysql_error)?;
        let execution_time_ms = start.elapsed().as_millis() as u64;

        Ok(ExplainResult {
            plan: plan.unwrap_or_else(|| "{}".to_string()),
            execution_time_ms,
        })
    }

    fn build_select_query(&self, schema: &str, table: &str, limit: u32) -> String {
        format!("SELECT * FROM {}.{} LIMIT {};", quote_ident(schema), quote_ident(table), limit)
    }

    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::Mysql
    }

    async fn get_create_script(
        &self,
        _database: &str,
        schema: &str,
        name: &str,
        is_view: bool,
    ) -> Result<String, DbError> {
        let mut conn = self.pool_conn().await.map_err(map_mysql_error)?;
        let sql = format!(
            "SHOW CREATE {} {}.{}",
            if is_view { "VIEW" } else { "TABLE" },
            quote_ident(schema),
            quote_ident(name)
        );
        let row: Option<mysql_async::Row> = conn.query_first(sql).await.map_err(map_mysql_error)?;
        // Druga kolumna: "Create Table" / "Create View"
        let ddl = row
            .and_then(|r| r.get::<String, usize>(1))
            .ok_or_else(|| DbError::from(format!("{}.{} not found", quote_ident(schema), quote_ident(name))))?;
        Ok(format!("{};", ddl.trim_end_matches(';')))
    }

    async fn get_script_columns(
        &self,
        _database: &str,
        schema: &str,
        name: &str,
    ) -> Result<Vec<ScriptColumn>, DbError> {
        let mut conn = self.pool_conn().await.map_err(map_mysql_error)?;
        let rows: Vec<mysql_async::Row> = conn
            .exec(
                "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, \
                        CASE WHEN COLUMN_KEY = 'PRI' THEN 1 ELSE 0 END AS is_pk, \
                        CASE WHEN EXTRA LIKE '%auto_increment%' OR EXTRA LIKE '%GENERATED%' THEN 1 ELSE 0 END AS is_gen \
                 FROM INFORMATION_SCHEMA.COLUMNS \
                 WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? \
                 ORDER BY ORDINAL_POSITION",
                (schema, name),
            )
            .await
            .map_err(map_mysql_error)?;
        if rows.is_empty() {
            return Err(DbError::from(format!("{}.{} not found", quote_ident(schema), quote_ident(name))));
        }
        Ok(rows
            .iter()
            .map(|r| ScriptColumn {
                name: r.get::<String, _>(0).unwrap_or_default(),
                data_type: r.get::<String, _>(1).unwrap_or_default(),
                is_nullable: r.get::<String, _>(2).unwrap_or_default() == "YES",
                is_primary_key: r.get::<i32, _>(3).unwrap_or(0) != 0,
                is_generated: r.get::<i32, _>(4).unwrap_or(0) != 0,
            })
            .collect())
    }

    async fn drop_database(&self, database: &str, force: bool) -> Result<(), DbError> {
        // Niedostepny serwer nie moze zawiesic operacji (i dialogu) na czas TCP
        let mut conn = tokio::time::timeout(MAINTENANCE_CONNECT_TIMEOUT, self.pool_conn())
            .await
            .map_err(|_| {
                DbError::from(format!(
                    "Connection timed out after {} s",
                    MAINTENANCE_CONNECT_TIMEOUT.as_secs()
                ))
            })?
            .map_err(map_mysql_error)?;

        // Polaczenia, ktorych nie dalo sie zabic (brak CONNECTION_ADMIN/SUPER dla cudzych)
        let mut not_killed: Vec<u64> = Vec::new();
        if force {
            // Bez uprawnienia PROCESS lista zawiera tylko polaczenia tego uzytkownika
            let ids: Vec<u64> = conn
                .exec(
                    "SELECT ID FROM information_schema.PROCESSLIST \
                     WHERE DB = ? AND ID <> CONNECTION_ID()",
                    (database,),
                )
                .await
                .map_err(map_mysql_error)?;
            for &id in &ids {
                match conn.query_drop(format!("KILL {}", id)).await {
                    Ok(()) => {}
                    // 1094 = Unknown thread id (polaczenie zdazylo sie zakonczyc)
                    Err(mysql_async::Error::Server(s)) if s.code == 1094 => {}
                    // 1095 = not owner of thread: nie przerywamy - DROP nie wymaga braku
                    // polaczen, przeszkadzaja mu tylko blokady otwartych transakcji
                    Err(mysql_async::Error::Server(s)) if s.code == 1095 => not_killed.push(id),
                    Err(e) => return Err(map_mysql_error(e)),
                }
            }
            // Zabite sesje naszych kart: nastepne zapytanie wezmie nowe polaczenie z puli
            for session in self.sessions.lock().await.values() {
                if let Ok(mut slot) = session.try_lock() {
                    let id = slot.as_ref().map(|c| c.id() as u64);
                    if id.is_some_and(|id| ids.contains(&id) && !not_killed.contains(&id)) {
                        *slot = None;
                    }
                }
            }
        }

        // MySQL nie odmawia przy polaczeniach do bazy, ale czeka na blokady metadanych
        // otwartych transakcji (domyslnie rok) - ograniczamy czekanie.
        conn.query_drop(format!("SET SESSION lock_wait_timeout = {}", DROP_LOCK_WAIT_SECS))
            .await
            .map_err(map_mysql_error)?;
        let result = conn
            .query_drop(format!("DROP DATABASE {}", quote_ident(database)))
            .await
            .map_err(map_mysql_error);
        let _ = conn.query_drop("SET SESSION lock_wait_timeout = DEFAULT").await;

        result.map_err(|mut err| {
            if !not_killed.is_empty() {
                err.message.push_str(&format!(
                    "\n\n{} connection(s) could not be killed (KILL requires CONNECTION_ADMIN or SUPER): {}",
                    not_killed.len(),
                    not_killed.iter().map(u64::to_string).collect::<Vec<_>>().join(", ")
                ));
            }
            err
        })
    }

    async fn server_activity(&self) -> Result<super::activity::ActivitySnapshot, DbError> {
        self.activity_snapshot().await
    }

    async fn session_query(&self, target: &super::activity::SessionRef) -> Result<super::activity::SessionQuery, DbError> {
        self.session_query_impl(target).await
    }

    async fn end_session(
        &self,
        target: &super::activity::SessionRef,
        mode: super::activity::EndSessionMode,
    ) -> Result<super::activity::EndSessionOutcome, DbError> {
        self.end_session_impl(target, mode).await
    }
    fn security(&self) -> &dyn crate::db::security::SecurityAdmin {
        self
    }

    async fn dump_server(&self, database: &str) -> Result<crate::dump::DumpServer, DbError> {
        self.mysql_dump_server(database).await
    }

    async fn dump_stats(&self, database: &str) -> Result<crate::dump::DumpStats, DbError> {
        self.mysql_dump_stats(database).await
    }
}

pub(crate) fn parse_mysql_opts(input: &str) -> Result<Opts, DbError> {
    // URL format: mysql://user:pass@host:port/db
    if input.starts_with("mysql://") {
        return Opts::from_url(input).map_err(|e| DbError {
            message: format!("Invalid MySQL URL: {}", e),
            code: None,
        });
    }

    // Key-value format (.NET style): Server=localhost;Port=3306;Database=db;User=root;Password=pass;
    let mut builder = OptsBuilder::default();

    for pair in input.split(';') {
        let pair = pair.trim();
        if pair.is_empty() {
            continue;
        }
        if let Some((key, value)) = pair.split_once('=') {
            let value = value.trim();
            match key.trim().to_lowercase().as_str() {
                "host" | "server" | "data source" => {
                    builder = builder.ip_or_hostname(value);
                }
                "port" => {
                    if let Ok(p) = value.parse::<u16>() {
                        builder = builder.tcp_port(p);
                    }
                }
                "database" | "initial catalog" => {
                    builder = builder.db_name(Some(value));
                }
                "username" | "user id" | "uid" | "user" => {
                    builder = builder.user(Some(value));
                }
                "password" | "pwd" => {
                    builder = builder.pass(Some(value));
                }
                // Semantyka jak w MySQL Connector/NET i mysql CLI
                "sslmode" | "ssl mode" | "ssl-mode" => {
                    let ssl = match value.to_ascii_lowercase().replace(['-', '_'], "").as_str() {
                        "none" | "disabled" | "preferred" => None,
                        "required" => Some(
                            SslOpts::default()
                                .with_danger_accept_invalid_certs(true)
                                .with_danger_skip_domain_validation(true),
                        ),
                        "verifyca" => Some(SslOpts::default().with_danger_skip_domain_validation(true)),
                        "verifyfull" | "verifyidentity" => Some(SslOpts::default()),
                        other => {
                            return Err(DbError::from(format!(
                                "Invalid SslMode '{}' (expected None, Required, VerifyCA, VerifyFull)",
                                other
                            )))
                        }
                    };
                    builder = builder.ssl_opts(ssl);
                }
                _ => {}
            }
        }
    }

    Ok(Opts::from(builder))
}

fn map_mysql_error(e: mysql_async::Error) -> DbError {
    match &e {
        mysql_async::Error::Server(server_err) => DbError {
            message: format!("MySQL Error {}: {}", server_err.code, server_err.message),
            code: Some(server_err.code.to_string()),
        },
        _ => DbError {
            message: format!("{}", e),
            code: None,
        },
    }
}

fn mysql_type_to_string(col_type: mysql_async::consts::ColumnType) -> String {
    use mysql_async::consts::ColumnType as CT;
    match col_type {
        CT::MYSQL_TYPE_TINY => "tinyint",
        CT::MYSQL_TYPE_SHORT => "smallint",
        CT::MYSQL_TYPE_LONG => "int",
        CT::MYSQL_TYPE_LONGLONG => "bigint",
        CT::MYSQL_TYPE_INT24 => "mediumint",
        CT::MYSQL_TYPE_FLOAT => "float",
        CT::MYSQL_TYPE_DOUBLE => "double",
        CT::MYSQL_TYPE_DECIMAL | CT::MYSQL_TYPE_NEWDECIMAL => "decimal",
        CT::MYSQL_TYPE_VARCHAR | CT::MYSQL_TYPE_VAR_STRING | CT::MYSQL_TYPE_STRING => "varchar",
        CT::MYSQL_TYPE_BLOB | CT::MYSQL_TYPE_TINY_BLOB | CT::MYSQL_TYPE_MEDIUM_BLOB
        | CT::MYSQL_TYPE_LONG_BLOB => "blob",
        CT::MYSQL_TYPE_DATE | CT::MYSQL_TYPE_NEWDATE => "date",
        CT::MYSQL_TYPE_TIME | CT::MYSQL_TYPE_TIME2 => "time",
        CT::MYSQL_TYPE_DATETIME | CT::MYSQL_TYPE_DATETIME2 => "datetime",
        CT::MYSQL_TYPE_TIMESTAMP | CT::MYSQL_TYPE_TIMESTAMP2 => "timestamp",
        CT::MYSQL_TYPE_BIT => "bit",
        CT::MYSQL_TYPE_JSON => "json",
        CT::MYSQL_TYPE_ENUM => "enum",
        CT::MYSQL_TYPE_SET => "set",
        CT::MYSQL_TYPE_YEAR => "year",
        CT::MYSQL_TYPE_NULL => "null",
        CT::MYSQL_TYPE_GEOMETRY => "geometry",
        _ => "unknown",
    }
    .to_string()
}

fn mysql_value_to_json(val: &MysqlValue) -> serde_json::Value {
    match val {
        MysqlValue::NULL => serde_json::Value::Null,
        MysqlValue::Int(i) => serde_json::Value::Number((*i).into()),
        MysqlValue::UInt(u) => serde_json::Value::Number((*u).into()),
        MysqlValue::Float(f) => serde_json::Number::from_f64(*f as f64)
            .map(serde_json::Value::Number)
            .unwrap_or(serde_json::Value::Null),
        MysqlValue::Double(d) => serde_json::Number::from_f64(*d)
            .map(serde_json::Value::Number)
            .unwrap_or(serde_json::Value::Null),
        MysqlValue::Bytes(b) => String::from_utf8(b.clone())
            .map(serde_json::Value::String)
            .unwrap_or_else(|_| {
                serde_json::Value::String(format!("<binary {} bytes>", b.len()))
            }),
        MysqlValue::Date(y, m, d, h, mi, s, _us) => serde_json::Value::String(format!(
            "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
            y, m, d, h, mi, s
        )),
        MysqlValue::Time(neg, d, h, mi, s, _us) => {
            let sign = if *neg { "-" } else { "" };
            serde_json::Value::String(format!(
                "{}{:02}:{:02}:{:02}",
                sign,
                *d * 24 + (*h as u32),
                mi,
                s
            ))
        }
    }
}
