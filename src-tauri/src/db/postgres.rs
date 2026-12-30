use async_trait::async_trait;
use deadpool_postgres::{Manager, ManagerConfig, Pool, RecyclingMethod};
use postgres_native_tls::MakeTlsConnector;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::Mutex;
use tokio_postgres::CancelToken;

use super::progress::RowSink;
use super::rename::NewDatabaseName;
use super::types::*;
use super::DatabaseBackend;

mod activity;
mod catalog;
mod config;
mod details;
mod dump;
mod errors;
mod ewkb;
mod execute;
mod maintenance;
mod script;
mod security;
mod session;
mod statements;
mod values;

pub(crate) use config::{format_pg_kv, kv_get, normalize_connection_string, parse_pg_kv};
use config::parse_pg_config;
use errors::{error_chain, map_pool_error, map_query_error};
use session::Session;

pub struct PostgresBackend {
    /// Pula tylko dla metadanych (drzewo, autocomplete) i EXPLAIN.
    pool: Pool,
    base_config: tokio_postgres::Config,
    tls: MakeTlsConnector,
    db_pools: Mutex<HashMap<String, Pool>>,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    running: Mutex<HashMap<String, CancelToken>>,
    /// server_version_num (Script as: kolumny/funkcje zalezne od wersji), raz na polaczenie.
    server_version: std::sync::OnceLock<i32>,
    /// Polaczenia pul (metadane) - w monitorze aktywnosci jako polaczenia aplikacji.
    app_connections: Arc<super::activity::AppConnections>,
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

        let pool = build_pool(config, self.tls.clone(), 2, self.app_connections.clone()).map_err(|e| DbError {
            message: format!("Failed to create pool for database '{}': {}", database, e.message),
            code: None,
        })?;

        let client = pool.get().await.map_err(map_pool_error)?;
        pools.insert(database.to_string(), pool);
        Ok(client)
    }

    /// Zapytanie w bazie `database` bez zostawiania puli: baza domyslna albo juz
    /// przegladana - istniejaca pula; inna - jednorazowe polaczenie zamykane po zapytaniu
    /// (indeks Ctrl+T, okno backupu).
    pub(crate) async fn query_in_db_once(&self, database: &str, sql: &str) -> Result<Vec<tokio_postgres::Row>, DbError> {
        let pooled = self.base_config.get_dbname() == Some(database)
            || self.db_pools.lock().await.contains_key(database);
        if pooled {
            let client = self.client_for_db(database).await?;
            return client.query(sql, &[]).await.map_err(map_query_error);
        }
        let mut config = self.base_config.clone();
        config.dbname(database);
        if config.get_connect_timeout().is_none() {
            config.connect_timeout(MAINTENANCE_CONNECT_TIMEOUT);
        }
        let (client, connection) = config.connect(self.tls.clone()).await.map_err(map_query_error)?;
        let conn_task = tokio::spawn(connection);
        let rows = client.query(sql, &[]).await.map_err(map_query_error);
        drop(client);
        let _ = conn_task.await;
        rows
    }

    /// Baza, do ktorej laczy sie connection string (bez `dbname` libpq bierze nazwe uzytkownika).
    fn default_database(&self) -> Option<&str> {
        self.base_config.get_dbname().or(self.base_config.get_user())
    }

    /// Zamyka pule metadanych bazy `database` (DROP/RENAME). true = byla otwarta.
    async fn close_db_pool(&self, database: &str) -> bool {
        match self.db_pools.lock().await.remove(database) {
            Some(pool) => {
                pool.close();
                true
            }
            None => false,
        }
    }
}

const MAINTENANCE_CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

fn build_pool(
    config: tokio_postgres::Config,
    tls: MakeTlsConnector,
    max_size: usize,
    app: Arc<super::activity::AppConnections>,
) -> Result<Pool, DbError> {
    let mgr_config = ManagerConfig {
        recycling_method: RecyclingMethod::Fast,
    };
    let mgr = Manager::from_config(config, tls, mgr_config);
    // Kazde nowe polaczenie puli do rejestru polaczen aplikacji (monitor aktywnosci)
    let register = deadpool_postgres::Hook::async_fn(move |client: &mut deadpool_postgres::ClientWrapper, _| {
        let app = app.clone();
        Box::pin(async move {
            activity::register_app_connection(client, &app).await;
            Ok(())
        })
    });
    Pool::builder(mgr).max_size(max_size).post_create(register).build().map_err(|e| DbError {
        message: format!("Failed to create connection pool: {}", e),
        code: None,
    })
}

#[async_trait]
impl DatabaseBackend for PostgresBackend {
    async fn test_connection(connection_string: &str) -> Result<(), DbError>
    where
        Self: Sized,
    {
        let (config, tls) = parse_pg_config(connection_string)?;
        let (client, connection) = config.connect(tls).await.map_err(map_query_error)?;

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
        let (pg_config, tls) = parse_pg_config(connection_string)?;
        let app_connections = Arc::new(super::activity::AppConnections::default());
        let pool = build_pool(pg_config.clone(), tls.clone(), 5, app_connections.clone())?;

        // Verify the pool works
        let _client = pool.get().await.map_err(|e| DbError {
            message: format!("Failed to connect: {}", error_chain(&e)),
            code: None,
        })?;

        Ok(Box::new(PostgresBackend {
            pool,
            base_config: pg_config,
            tls,
            db_pools: Mutex::new(HashMap::new()),
            sessions: Mutex::new(HashMap::new()),
            server_version: std::sync::OnceLock::new(),
            running: Mutex::new(HashMap::new()),
            app_connections,
        }))
    }

    async fn disconnect(&self) -> Result<(), DbError> {
        // Zrzucenie klientow zamyka ich polaczenia (taski connection koncza sie same).
        self.sessions.lock().await.clear();
        self.db_pools.lock().await.clear();
        self.pool.close();
        Ok(())
    }

    async fn close_session(&self, query_id: &str) {
        self.sessions.lock().await.remove(query_id);
    }

    async fn end_transaction(&self, query_id: &str, commit: bool) -> Result<EndTransactionResult, DbError> {
        let session = self.sessions.lock().await.get(query_id).cloned();
        let Some(session) = session.filter(|s| !s.client.is_closed()) else {
            return Ok(EndTransactionResult::no_transaction());
        };
        let _exec = session.exec_lock.lock().await;
        if let Some(early) = EndTransactionResult::precheck(session.tx_status(false).await, commit) {
            return Ok(early);
        }
        let result = session
            .client
            .simple_query(if commit { "COMMIT" } else { "ROLLBACK" })
            .await;
        // "there is no transaction in progress" itp. nie nalezy do nastepnego uruchomienia
        session.drain_notices();
        let error = match result {
            Ok(_) => None,
            Err(e) if e.as_db_error().is_some() => Some(map_query_error(e)),
            Err(e) => return Err(map_query_error(e)),
        };
        // Po COMMIT/ROLLBACK serwer i tak konczy transakcje (takze przy bledzie COMMIT)
        let status = session.tx_status(error.is_some()).await.unwrap_or(TxStatus::Idle);
        Ok(EndTransactionResult::finished(status, error))
    }

    async fn transaction_status(&self, query_id: &str) -> Option<TxStatus> {
        let session = self.sessions.lock().await.get(query_id).cloned();
        let Some(session) = session else { return Some(TxStatus::Idle) };
        let _exec = session.exec_lock.lock().await;
        session.tx_status(false).await
    }

    async fn execute_query(
        &self,
        query_id: &str,
        sql: &str,
        database: Option<&str>,
        sink: &RowSink<'_>,
    ) -> Result<MultiQueryResult, DbError> {
        self.run_script(query_id, sql, database, sink).await
    }

    async fn cancel_query(&self, query_id: &str) -> Result<(), DbError> {
        let token = self.running.lock().await.get(query_id).cloned();
        let token = token.ok_or_else(|| {
            DbError::from(format!(
                "No running PostgreSQL query to cancel for query_id '{}'",
                query_id
            ))
        })?;

        token
            .cancel_query(self.tls.clone())
            .await
            .map_err(map_query_error)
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

    async fn drop_database(&self, database: &str, force: bool) -> Result<(), DbError> {
        self.drop_db(database, force).await
    }

    async fn rename_database(&self, database: &str, new_name: &NewDatabaseName) -> Result<(), DbError> {
        self.rename_db(database, new_name).await
    }

    fn build_select_query(&self, schema: &str, table: &str, limit: u32) -> String {
        format!("SELECT * FROM {}.{} LIMIT {};", quote_ident(schema), quote_ident(table), limit)
    }

    async fn dump_server(&self, database: &str) -> Result<crate::dump::DumpServer, DbError> {
        self.pg_dump_server(database).await
    }

    async fn dump_stats(&self, database: &str) -> Result<crate::dump::DumpStats, DbError> {
        self.pg_dump_stats(database).await
    }

    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::Postgres
    }

    async fn get_create_script(
        &self,
        database: &str,
        schema: &str,
        name: &str,
        _is_view: bool,
    ) -> Result<String, DbError> {
        // Rodzaj obiektu (tabela/widok/zmaterializowany) wynika z pg_class.relkind
        self.create_script(database, schema, name).await
    }

    async fn get_script_columns(
        &self,
        database: &str,
        schema: &str,
        name: &str,
    ) -> Result<Vec<ScriptColumn>, DbError> {
        self.script_columns(database, schema, name).await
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
}

/// Identyfikator PG w cudzyslowach, z escapowaniem `"` -> `""`.
fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}
