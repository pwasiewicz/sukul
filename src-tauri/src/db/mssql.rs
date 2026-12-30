use async_trait::async_trait;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tiberius::Client;
use tokio::net::TcpStream;
use tokio::sync::{Mutex, MutexGuard};
use tokio_util::compat::{Compat, TokioAsyncWriteCompatExt};

use super::progress::RowSink;
use super::rename::NewDatabaseName;
use super::types::*;
use super::DatabaseBackend;

mod activity;
mod catalog;
mod config;
mod details;
mod execute;
mod maintenance;
mod messages;
mod restore;
mod rows;
mod script;
mod security;
mod session;
mod values;
pub use restore::{build_restore_sql, BackupSet, BackupFile, DirListing, RestoreOptions, RestoreServerInfo, TargetInfo};

use config::{command_timeout, parse_mssql_config};
use execute::RunningQuery;
use maintenance::sessions_in_database;
use messages::{is_connection_error, map_io_error, map_tiberius_error};
use session::Session;

type MssqlClient = Client<Compat<TcpStream>>;

const MAINTENANCE_CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
/// Metadane (drzewo, podpowiedzi) dziela jedno polaczenie - milczacy serwer nie moze go zablokowac.
const META_COMMAND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

pub struct MssqlBackend {
    connection_string: String,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    running_spids: Mutex<HashMap<String, RunningQuery>>,
    /// Jedno wspoldzielone polaczenie na metadane (drzewo, autocomplete) - frontend
    /// laduje je sekwencyjnie, wiec nie ma sensu otwierac TCP+TLS+login na kazde.
    meta: Mutex<Option<MssqlClient>>,
    meta_broken: AtomicBool,
    /// Polaczenie monitora aktywnosci (odswiezanie co kilka sekund; KILL na osobnym).
    monitor: Mutex<Option<MssqlClient>>,
    /// SPID + znacznik polaczenia monitora - odmowa KILL bez czekania na `monitor`.
    monitor_identity: std::sync::Mutex<Option<(i64, super::activity::SessionStamp)>>,
    /// Polaczenia aplikacji poza kartami (`meta`) - etykieta "app" w monitorze.
    app_connections: super::activity::AppConnections,
}

impl MssqlBackend {
    /// Nowe, osobne polaczenie bez limitu czasu polecen (KILL, RESTORE, DROP).
    async fn fresh_client(&self) -> Result<MssqlClient, DbError> {
        open_client(&self.connection_string, None).await
    }

    /// Polaczenie na zapytania uzytkownika (karta, EXPLAIN) - limit z `Command Timeout`.
    async fn query_client(&self) -> Result<MssqlClient, DbError> {
        open_client(&self.connection_string, command_timeout(&self.connection_string)?).await
    }

    /// Nowe polaczenie z limitem czasu laczenia - niedostepny host nie moze zawiesic
    /// operacji na czas TCP.
    async fn quick_client(&self) -> Result<MssqlClient, DbError> {
        tokio::time::timeout(MAINTENANCE_CONNECT_TIMEOUT, self.fresh_client())
            .await
            .map_err(|_| {
                DbError::from(format!(
                    "Connection timed out after {} s",
                    MAINTENANCE_CONNECT_TIMEOUT.as_secs()
                ))
            })?
    }

    /// Nowe polaczenie w kontekscie `master` (DROP DATABASE, RESTORE).
    async fn maintenance_client(&self) -> Result<MssqlClient, DbError> {
        let mut client = self.quick_client().await?;
        client
            .execute("USE [master]", &[])
            .await
            .map_err(map_tiberius_error)?;
        Ok(client)
    }

    async fn meta_client(&self) -> Result<MutexGuard<'_, Option<MssqlClient>>, DbError> {
        let mut guard = self.meta.lock().await;
        if self.meta_broken.swap(false, Ordering::Relaxed) {
            *guard = None;
        }
        if guard.is_none() {
            let mut client = open_client(&self.connection_string, Some(META_COMMAND_TIMEOUT)).await?;
            self.register_app_connection(&mut client).await;
            *guard = Some(client);
        }
        Ok(guard)
    }

    /// Mapuje blad zapytania o metadane; blad inny niz serwerowy = polaczenie do wymiany.
    fn meta_err(&self, e: tiberius::error::Error) -> DbError {
        if is_connection_error(&e) {
            self.meta_broken.store(true, Ordering::Relaxed);
        }
        map_tiberius_error(e)
    }
}

async fn open_client(
    connection_string: &str,
    command_timeout: Option<std::time::Duration>,
) -> Result<MssqlClient, DbError> {
    let mut config = parse_mssql_config(connection_string)?;
    // Zawsze jawnie: tiberius domyslnie przerywa polecenie po 30 s
    config.command_timeout(command_timeout);
    let tcp = TcpStream::connect(config.get_addr())
        .await
        .map_err(map_io_error)?;
    tcp.set_nodelay(true).map_err(map_io_error)?;
    Client::connect(config, tcp.compat_write())
        .await
        .map_err(map_tiberius_error)
}

/// `[name]` z escapowaniem `]` -> `]]` (jak QUOTENAME).
fn quote_ident(name: &str) -> String {
    format!("[{}]", name.replace(']', "]]"))
}

/// Literal `N'...'` z escapowaniem `'`.
fn sql_string(value: &str) -> String {
    format!("N'{}'", value.replace('\'', "''"))
}

async fn current_spid(client: &mut MssqlClient) -> Option<i16> {
    client
        .query("SELECT CAST(@@SPID AS smallint)", &[])
        .await
        .ok()?
        .into_row()
        .await
        .ok()
        .flatten()
        .and_then(|row| row.try_get::<i16, _>(0).ok().flatten())
}

#[async_trait]
impl DatabaseBackend for MssqlBackend {
    async fn test_connection(connection_string: &str) -> Result<(), DbError>
    where
        Self: Sized,
    {
        let mut client = open_client(connection_string, Some(META_COMMAND_TIMEOUT)).await?;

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
        // Weryfikacja od razu; to polaczenie zostaje jako polaczenie na metadane
        let mut client = open_client(connection_string, Some(META_COMMAND_TIMEOUT)).await?;

        let backend = MssqlBackend {
            connection_string: connection_string.to_string(),
            sessions: Mutex::new(HashMap::new()),
            running_spids: Mutex::new(HashMap::new()),
            meta: Mutex::new(None),
            meta_broken: AtomicBool::new(false),
            monitor: Mutex::new(None),
            monitor_identity: std::sync::Mutex::new(None),
            app_connections: Default::default(),
        };
        backend.register_app_connection(&mut client).await;
        *backend.meta.lock().await = Some(client);
        Ok(Box::new(backend))
    }

    async fn disconnect(&self) -> Result<(), DbError> {
        self.sessions.lock().await.clear();
        *self.meta.lock().await = None;
        self.close_activity().await;
        Ok(())
    }

    async fn close_session(&self, query_id: &str) {
        self.sessions.lock().await.remove(query_id);
    }

    async fn end_transaction(&self, query_id: &str, commit: bool) -> Result<EndTransactionResult, DbError> {
        self.end_tab_transaction(query_id, commit).await
    }

    async fn transaction_status(&self, query_id: &str) -> Option<TxStatus> {
        self.tab_transaction_status(query_id).await
    }

    async fn execute_query(
        &self,
        query_id: &str,
        sql: &str,
        database: Option<&str>,
        sink: &RowSink<'_>,
    ) -> Result<MultiQueryResult, DbError> {
        self.run_batch(query_id, sql, database, sink).await
    }

    async fn cancel_query(&self, query_id: &str) -> Result<(), DbError> {
        self.kill_running(query_id).await
    }

    async fn get_databases(&self) -> Result<Vec<String>, DbError> {
        self.list_databases().await
    }

    async fn get_schemas(&self, database: &str) -> Result<Vec<String>, DbError> {
        self.list_schemas(database).await
    }

    async fn get_tables(
        &self,
        database: &str,
        schema: &str,
    ) -> Result<Vec<TableInfo>, DbError> {
        self.list_tables(database, schema).await
    }

    async fn get_table_details(
        &self,
        database: &str,
        schema: &str,
        table: &str,
        with_definitions: bool,
    ) -> Result<TableDetails, DbError> {
        self.table_details(database, schema, table, with_definitions).await
    }

    async fn get_schema_columns(
        &self,
        database: &str,
        schema: &str,
    ) -> Result<Vec<TableColumns>, DbError> {
        self.schema_columns(database, schema).await
    }

    async fn get_routines(
        &self,
        database: &str,
        schema: &str,
    ) -> Result<Vec<RoutineInfo>, DbError> {
        self.list_routines(database, schema).await
    }

    async fn get_object_index(&self, database: &str) -> Result<Vec<ObjectInfo>, DbError> {
        self.object_index(database).await
    }

    async fn get_foreign_keys(
        &self,
        database: &str,
        schema: &str,
    ) -> Result<Vec<ForeignKeyInfo>, DbError> {
        self.foreign_keys(database, schema).await
    }

    async fn get_routine_definition(
        &self,
        database: &str,
        schema: &str,
        routine_name: &str,
    ) -> Result<String, DbError> {
        self.routine_definition(database, schema, routine_name).await
    }

    async fn explain_query(
        &self,
        sql: &str,
        database: Option<&str>,
    ) -> Result<ExplainResult, DbError> {
        self.explain(sql, database).await
    }

    fn as_mssql(&self) -> Option<&MssqlBackend> {
        Some(self)
    }

    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::Mssql
    }

    async fn get_create_script(
        &self,
        database: &str,
        schema: &str,
        name: &str,
        is_view: bool,
    ) -> Result<String, DbError> {
        self.create_script(database, schema, name, is_view).await
    }

    async fn get_script_columns(
        &self,
        database: &str,
        schema: &str,
        name: &str,
    ) -> Result<Vec<ScriptColumn>, DbError> {
        self.script_columns(database, schema, name).await
    }

    fn build_select_query(&self, schema: &str, table: &str, limit: u32) -> String {
        format!("SELECT TOP {} * FROM {}.{};", limit, quote_ident(schema), quote_ident(table))
    }

    async fn rename_database(&self, database: &str, new_name: &NewDatabaseName) -> Result<(), DbError> {
        self.rename_db(database, new_name).await
    }

    async fn drop_database(&self, database: &str, force: bool) -> Result<(), DbError> {
        self.drop_db(database, force).await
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

    async fn close_activity(&self) {
        self.drop_monitor(&mut *self.monitor.lock().await);
    }

    fn security(&self) -> &dyn crate::db::security::SecurityAdmin {
        self
    }
}
