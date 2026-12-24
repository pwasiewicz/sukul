use async_trait::async_trait;
use deadpool_postgres::{Manager, ManagerConfig, Pool, RecyclingMethod};
use futures_util::{pin_mut, StreamExt, TryStreamExt};
use postgres_native_tls::MakeTlsConnector;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::Mutex;
use tokio_postgres::config::SslMode;
use tokio_postgres::error::SqlState;
use tokio_postgres::types::{ToSql, Type};
use tokio_postgres::{AsyncMessage, CancelToken, Client};

use super::rename::{self, NewDatabaseName};
use super::types::*;
use super::progress::RowSink;
use super::DatabaseBackend;

mod activity;
mod details;
mod dump;
mod script;
mod security;

/// Dedykowane polaczenie jednej karty edytora. Dzieki temu `SET`, tabele tymczasowe
/// i otwarte transakcje zyja miedzy kolejnymi uruchomieniami w tej samej karcie
/// i nigdy nie przeciekaja do innych kart (jak przy wspolnej puli).
struct Session {
    database: Option<String>,
    client: Client,
    /// Serializuje zapytania w obrebie karty.
    exec_lock: Mutex<()>,
    /// NOTICE/WARNING od serwera (RAISE NOTICE, DROP ... IF EXISTS) — wpisuje task polaczenia.
    notices: Arc<std::sync::Mutex<NoticeBuffer>>,
}

/// Najwiecej NOTICE trzymanych miedzy odczytami — petla z RAISE NOTICE nie zje pamieci.
const MAX_NOTICES: usize = 100_000;

#[derive(Default)]
struct NoticeBuffer {
    notices: Vec<tokio_postgres::error::DbError>,
    dropped: u64,
}

impl NoticeBuffer {
    fn push(&mut self, notice: tokio_postgres::error::DbError) {
        if self.notices.len() < MAX_NOTICES {
            self.notices.push(notice);
        } else {
            self.dropped += 1;
        }
    }
}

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

    /// Sesja karty `query_id` dla bazy `database`. Zmiana bazy w karcie albo zerwane
    /// polaczenie = nowa sesja (stara jest zamykana).
    async fn session_for(&self, query_id: &str, database: Option<&str>) -> Result<Arc<Session>, DbError> {
        let wanted = database.map(str::to_string);
        let mut sessions = self.sessions.lock().await;
        if let Some(existing) = sessions.get(query_id) {
            if existing.database == wanted && !existing.client.is_closed() {
                return Ok(existing.clone());
            }
            // Nowa sesja zamknelaby stara, a z nia otwarta transakcje — bez pytania nie wolno
            // (status z ReadyForQuery — po kazdym uruchomieniu zsynchronizowany, patrz `Session::tx_status`)
            if !existing.client.is_closed()
                && existing.client.transaction_status() != tokio_postgres::TransactionStatus::Idle
            {
                return Err(DbError::from(format!(
                    "This tab has an open transaction in database '{}'. Commit or roll it back before switching the database.",
                    existing.database.as_deref().or(self.default_database()).unwrap_or("?")
                )));
            }
        }

        let mut config = self.base_config.clone();
        if let Some(db) = database {
            config.dbname(db);
        }
        let (client, mut connection) = config
            .connect(self.tls.clone())
            .await
            .map_err(map_query_error)?;
        // Zamiast `connection.await` (ten po cichu gubi NOTICE): komunikaty asynchroniczne do bufora.
        // Polaczenie czyta odpowiedz po kolei, wiec NOTICE instrukcji jest w buforze, zanim klient
        // dostanie jej CommandComplete.
        let notices = Arc::new(std::sync::Mutex::new(NoticeBuffer::default()));
        let sink = notices.clone();
        tokio::spawn(async move {
            let mut messages = futures_util::stream::poll_fn(move |cx| connection.poll_message(cx));
            while let Some(message) = messages.next().await {
                match message {
                    Ok(AsyncMessage::Notice(notice)) => {
                        if let Ok(mut buffer) = sink.lock() {
                            buffer.push(notice);
                        }
                    }
                    Ok(_) => {}
                    Err(e) => {
                        log::warn!("PG session connection closed: {}", e);
                        break;
                    }
                }
            }
        });

        let session = Arc::new(Session {
            database: wanted,
            client,
            exec_lock: Mutex::new(()),
            notices,
        });
        sessions.insert(query_id.to_string(), session.clone());
        Ok(session)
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

    /// Osobne polaczenie do bazy innej niz `except` (PG nie pozwala usunac bazy,
    /// do ktorej jest sie podlaczonym).
    async fn maintenance_client(&self, except: &str) -> Result<Client, DbError> {
        let mut last_err = None;
        for db in ["postgres", "template1"] {
            if db == except {
                continue;
            }
            let mut config = self.base_config.clone();
            config.dbname(db);
            // Bez connect_timeout niedostepny host wieszalby DROP (i dialog) na czas TCP
            if config.get_connect_timeout().is_none() {
                config.connect_timeout(MAINTENANCE_CONNECT_TIMEOUT);
            }
            match config.connect(self.tls.clone()).await {
                Ok((client, connection)) => {
                    tokio::spawn(async move {
                        if let Err(e) = connection.await {
                            log::warn!("PG maintenance connection closed: {}", e);
                        }
                    });
                    return Ok(client);
                }
                Err(e) => last_err = Some(map_query_error(e)),
            }
        }
        Err(last_err.unwrap_or_else(|| DbError::from("No maintenance database available".to_string())))
    }
}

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
        let session = self.session_for(query_id, database).await?;
        let _exec = session.exec_lock.lock().await;
        let client = &session.client;

        self.running
            .lock()
            .await
            .insert(query_id.to_string(), client.cancel_token());

        let start = Instant::now();
        // NOTICE sprzed tego uruchomienia (np. z poprzedniego, przerwanego) nie naleza do niego
        session.drain_notices();

        let mut results: Vec<QueryResult> = Vec::new();
        let mut messages: Vec<QueryMessage> = Vec::new();
        // Linia (od 1) w `sql`, na ktorej zaczyna sie biezaca instrukcja — dla NOTICE i bledow
        let mut stmt_line = 1u32;
        let mut stmt_text = "";
        // Przyrostowo: instrukcje ida po kolei, wiec liczymy tylko '\n' od poprzedniej. Skan od
        // poczatku skryptu dla kazdej instrukcji byl O(n^2) — plik z 50k INSERT-ow liczylby minutami
        let mut counted_to = 0usize;

        let result: Result<(), tokio_postgres::Error> = async {
            let statements = split_sql_statements(sql);
            log::info!(
                "PG execute_query: split into {} statement(s)",
                statements.len()
            );

            for stmt_sql in &statements {
                let trimmed = stmt_sql.trim();
                if trimmed.is_empty() {
                    continue;
                }
                // Wycinki `sql` (split nie kopiuje) — offset z roznicy wskaznikow
                let offset = trimmed.as_ptr() as usize - sql.as_ptr() as usize;
                stmt_line += line_at_offset(&sql[counted_to..offset], usize::MAX) - 1;
                counted_to = offset;
                stmt_text = trimmed;

                if returns_no_rows(trimmed) {
                    let stream = client
                        .query_typed_raw(trimmed, std::iter::empty::<(&(dyn ToSql + Sync), Type)>())
                        .await?;
                    pin_mut!(stream);
                    // Do CommandComplete (liczba wierszy) i ReadyForQuery
                    while stream.try_next().await?.is_some() {}
                    let affected = stream.rows_affected().unwrap_or(0);
                    session.push_command_result(trimmed, affected, stmt_line, &mut messages, &mut results);
                    continue;
                }

                let stmt = client.prepare(trimmed).await?;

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
                    let affected = client.execute(&stmt, &[]).await?;
                    session.push_command_result(trimmed, affected, stmt_line, &mut messages, &mut results);
                } else {
                    // Strumieniowo: w pamieci trzymamy najwyzej limit wierszy (`RowSink`).
                    // Po przekroczeniu limitu stream jest porzucany, a tokio-postgres
                    // odrzuca reszte odpowiedzi serwera.
                    let stream = client
                        .query_raw(&stmt, std::iter::empty::<&(dyn ToSql + Sync)>())
                        .await?;
                    pin_mut!(stream);

                    let mut result_rows: Vec<Vec<serde_json::Value>> = Vec::new();
                    let mut truncated = false;
                    while let Some(row) = stream.try_next().await? {
                        let kept = sink.accept(&mut result_rows, &mut truncated, || {
                            stmt.columns()
                                .iter()
                                .enumerate()
                                .map(|(i, col)| pg_value_to_json(&row, i, col.type_()))
                                .collect()
                        });
                        if !kept {
                            break;
                        }
                    }

                    session.take_notices(&mut messages, stmt_line);
                    let n = result_rows.len();
                    messages.push(QueryMessage::rows(
                        format!(
                            "({} row{} returned{})",
                            n,
                            if n == 1 { "" } else { "s" },
                            if truncated { ", truncated to row limit" } else { "" }
                        ),
                        Some(stmt_line),
                    ));
                    results.push(QueryResult {
                        columns,
                        row_count: n,
                        rows: result_rows,
                        execution_time_ms: 0,
                        truncated,
                    });
                }
            }
            Ok(())
        }
        .await;

        self.running.lock().await.remove(query_id);
        session.take_notices(&mut messages, stmt_line);

        // Blad serwera konczy skrypt, ale wyniki poprzednich instrukcji zostaja (jak w psql/SSMS).
        // Bez DbError (zerwane polaczenie itp.) — zwykly Err.
        let error = match result {
            Ok(()) => None,
            Err(e) => match e.as_db_error() {
                Some(db) => {
                    let position = match db.position() {
                        Some(tokio_postgres::error::ErrorPosition::Original(p)) => Some(*p),
                        _ => None,
                    };
                    let line = error_line(position, stmt_text, stmt_line);
                    messages.push(pg_message(db, MessageKind::Error, Some(line)));
                    Some(map_query_error(e))
                }
                None => return Err(map_query_error(e)),
            },
        };

        // Po bledzie albo porzuconym strumieniu ReadyForQuery mogl jeszcze nie dojsc
        let unsynced = error.is_some() || results.last().is_some_and(|r| r.truncated);
        let transaction = session.tx_status(unsynced).await;

        Ok(MultiQueryResult {
            results,
            total_execution_time_ms: start.elapsed().as_millis() as u64,
            messages,
            error,
            transaction,
        })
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

        Ok(super::group_table_columns(rows.iter().map(|r| {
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

    async fn get_object_index(&self, database: &str) -> Result<Vec<ObjectInfo>, DbError> {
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

    async fn get_foreign_keys(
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

        Ok(super::group_foreign_keys(rows.iter().map(|r| {
            (r.get(0), r.get(1), r.get(2), r.get(3), r.get(4), r.get(5), r.get(6))
        })))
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

    async fn drop_database(&self, database: &str, force: bool) -> Result<(), DbError> {
        let default_db = self.default_database().map(str::to_string);

        // Wlasne polaczenia metadanych do tej bazy blokowalyby DROP
        self.close_db_pool(database).await;
        if default_db.as_deref() == Some(database) {
            self.pool.retain(|_, _| false);
        }

        let result = self.drop_with_maintenance_client(database, force).await;

        // Sesje kart w usunietej bazie sa juz martwe (WITH (FORCE) / pg_terminate_backend).
        // Dopiero po sukcesie - nieudany DROP nie moze wycofac transakcji otwartych w kartach.
        if result.is_ok() {
            self.sessions.lock().await.retain(|_, s| {
                s.database.as_deref().or(default_db.as_deref()) != Some(database)
            });
        }
        result
    }

    async fn rename_database(&self, database: &str, new_name: &NewDatabaseName) -> Result<(), DbError> {
        // Pula glowna (metadane, nowe sesje kart) laczy sie z baza domyslna polaczenia -
        // po zmianie jej nazwy polaczenie przestaloby dzialac
        if self.default_database() == Some(database) {
            return Err(rename::default_database_error(database));
        }
        let client = self.maintenance_client(database).await?;
        let sql = format!(
            "ALTER DATABASE {} RENAME TO {}",
            quote_ident(database),
            quote_ident(new_name.as_str())
        );
        // Wlasne polaczenia metadanych do tej bazy blokowalyby ALTER DATABASE. Zwalniane
        // tuz przed nim (po laczeniu). Wypozyczone polaczenie zamknietej puli konczy sie po
        // zwrocie - serwer czeka na takie do 5 s. Gdy rownolegle zapytanie drzewa zdazylo
        // otworzyc nowa pule, jest zamykana i proba powtarzana raz.
        self.close_db_pool(database).await;
        let mut result = client.batch_execute(&sql).await;
        if matches!(&result, Err(e) if e.code() == Some(&SqlState::OBJECT_IN_USE))
            && self.close_db_pool(database).await
        {
            result = client.batch_execute(&sql).await;
        }
        match result {
            Ok(()) => Ok(()),
            Err(e) if e.code() == Some(&SqlState::OBJECT_IN_USE) => {
                let own_tabs = self
                    .sessions
                    .lock()
                    .await
                    .values()
                    .filter(|s| !s.client.is_closed() && s.database.as_deref() == Some(database))
                    .count();
                Err(rename::database_in_use(map_query_error(e), Some(own_tabs)))
            }
            Err(e) => Err(map_query_error(e)),
        }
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

impl PostgresBackend {
    async fn drop_with_maintenance_client(&self, database: &str, force: bool) -> Result<(), DbError> {
        let client = self.maintenance_client(database).await?;
        let quoted = quote_ident(database);

        if !force {
            return client
                .batch_execute(&format!("DROP DATABASE {}", quoted))
                .await
                .map_err(map_query_error);
        }

        let version: i32 = client
            .query_one("SELECT current_setting('server_version_num')::int", &[])
            .await
            .map_err(map_query_error)?
            .get(0);
        if version >= 130000 {
            client
                .batch_execute(&format!("DROP DATABASE {} WITH (FORCE)", quoted))
                .await
                .map_err(map_query_error)
        } else {
            // < 13: bez WITH (FORCE) - konczymy backendy recznie i od razu DROP
            client
                .execute(
                    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity \
                     WHERE datname = $1 AND pid <> pg_backend_pid()",
                    &[&database],
                )
                .await
                .map_err(map_query_error)?;
            client
                .batch_execute(&format!("DROP DATABASE {}", quoted))
                .await
                .map_err(map_query_error)
        }
    }
}

fn map_pool_error(e: deadpool_postgres::PoolError) -> DbError {
    DbError {
        message: format!("Connection pool error: {}", error_chain(&e)),
        code: None,
    }
}

/// `Display` bledu + jego przyczyny ("error performing TLS handshake: certificate verify failed ...").
fn error_chain(e: &dyn std::error::Error) -> String {
    let mut msg = e.to_string();
    let mut source = e.source();
    while let Some(cause) = source {
        let text = cause.to_string();
        if !msg.contains(&text) {
            msg.push_str(": ");
            msg.push_str(&text);
        }
        source = cause.source();
    }
    msg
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
            message: error_chain(&e),
            code: e.code().map(|c| c.code().to_string()),
        }
    }
}

impl Session {
    /// Wynik instrukcji bez wierszy (DML/DDL): NOTICE, "(N rows affected)" dla DML, pusty wynik.
    fn push_command_result(
        &self,
        stmt: &str,
        affected: u64,
        stmt_line: u32,
        messages: &mut Vec<QueryMessage>,
        results: &mut Vec<QueryResult>,
    ) {
        self.take_notices(messages, stmt_line);
        if reports_row_count(stmt) {
            messages.push(QueryMessage::rows(rows_affected_text(affected), Some(stmt_line)));
        }
        results.push(QueryResult {
            columns: Vec::new(),
            rows: Vec::new(),
            row_count: affected as usize,
            execution_time_ms: 0,
            truncated: false,
        });
    }

    /// Stan transakcji z ostatniego ReadyForQuery (latka tokio-postgres, vendor/tokio-postgres/
    /// SUKUL_PATCH.md) — bez zapytania probnego, ktore pobieraloby snapshot transakcji (psuje
    /// `SET TRANSACTION ISOLATION LEVEL` po `BEGIN` i przesuwa snapshot REPEATABLE READ).
    /// `sync`: po bledzie albo porzuconym strumieniu ReadyForQuery moze byc jeszcze w drodze —
    /// pusty simple query czeka na nastepny (bez snapshotu, bez wpisu w logu serwera).
    /// Zamkniete polaczenie = `Idle` (serwer wycofal transakcje), `None` = nie wiadomo.
    async fn tx_status(&self, sync: bool) -> Option<TxStatus> {
        if sync {
            if let Err(e) = self.client.simple_query("").await {
                if self.client.is_closed() {
                    return Some(TxStatus::Idle);
                }
                log::warn!("PG transaction status sync failed: {}", e);
                return None;
            }
        }
        if self.client.is_closed() {
            return Some(TxStatus::Idle);
        }
        Some(match self.client.transaction_status() {
            tokio_postgres::TransactionStatus::Idle => TxStatus::Idle,
            tokio_postgres::TransactionStatus::InTransaction => TxStatus::Active,
            tokio_postgres::TransactionStatus::Failed => TxStatus::Failed,
        })
    }

    fn drain_notices(&self) {
        if let Ok(mut buffer) = self.notices.lock() {
            *buffer = NoticeBuffer::default();
        }
    }

    /// NOTICE zebrane od ostatniego odczytu → Messages (z linia instrukcji, ktora je wywolala).
    fn take_notices(&self, out: &mut Vec<QueryMessage>, line: u32) {
        let Ok(mut buffer) = self.notices.lock() else { return };
        let buffer = std::mem::take(&mut *buffer);
        for notice in &buffer.notices {
            let kind = match notice.severity() {
                "WARNING" => MessageKind::Warning,
                _ => MessageKind::Info,
            };
            out.push(pg_message(notice, kind, Some(line)));
        }
        if buffer.dropped > 0 {
            out.push(QueryMessage::new(
                MessageKind::Info,
                None,
                format!("... {} more notice(s) not shown", buffer.dropped),
                None,
            ));
        }
    }
}

/// NOTICE/WARNING/ERROR → wiersz Messages: naglowek "NOTICE" / "ERROR 42P01", tekst z DETAIL/HINT/CONTEXT.
fn pg_message(db: &tokio_postgres::error::DbError, kind: MessageKind, line: Option<u32>) -> QueryMessage {
    let code = db.code().code();
    let prefix = if code == "00000" {
        db.severity().to_string()
    } else {
        format!("{} {}", db.severity(), code)
    };
    let mut text = db.message().to_string();
    if let Some(detail) = db.detail() {
        text.push_str(&format!("\nDETAIL: {}", detail));
    }
    if let Some(hint) = db.hint() {
        text.push_str(&format!("\nHINT: {}", hint));
    }
    if let Some(where_) = db.where_() {
        text.push_str(&format!("\nCONTEXT: {}", where_));
    }
    QueryMessage::new(kind, Some(prefix), text, line)
}

/// Linia bledu w wyslanym SQL: `position` (znaki od 1, w tekscie instrukcji) albo poczatek instrukcji.
fn error_line(position: Option<u32>, stmt_text: &str, stmt_line: u32) -> u32 {
    let Some(pos) = position else { return stmt_line };
    let byte = stmt_text
        .char_indices()
        .nth((pos as usize).saturating_sub(1))
        .map(|(i, _)| i)
        .unwrap_or(stmt_text.len());
    stmt_line + line_at_offset(stmt_text, byte) - 1
}

/// Instrukcja bez kolumn, dla ktorej liczba wierszy ma sens ("(N rows affected)" takze dla 0).
/// DDL/SET/BEGIN tez zwracaja 0 — dla nich bez komunikatu. WITH bez kolumn = CTE z DML.
fn reports_row_count(stmt: &str) -> bool {
    matches!(first_keyword(stmt).as_str(), "INSERT" | "UPDATE" | "DELETE" | "MERGE" | "COPY" | "WITH")
}

/// Instrukcje, ktore nigdy nie zwracaja wierszy (bez RETURNING): wykonywane jedna runda
/// (nienazwany Parse + Bind + Execute + Sync) zamiast `prepare` + `execute` — skrypt z tysiacami
/// INSERT-ow to o polowe mniej rund do serwera. Zapytania z wynikiem zostaja przy `prepare`:
/// `query_typed` rozwiazuje nieznane typy kolumn (enum, PostGIS) zapytaniem w trakcie strumienia,
/// a przy duzym wyniku pelny kanal odpowiedzi zatrzymuje czytanie polaczenia (zakleszczenie).
/// Falszywe "nie" (RETURNING w literale/ciele funkcji) = tylko wolniejsza sciezka.
fn returns_no_rows(stmt: &str) -> bool {
    matches!(
        first_keyword(stmt).as_str(),
        "INSERT" | "UPDATE" | "DELETE" | "MERGE" | "CREATE" | "ALTER" | "DROP" | "TRUNCATE" | "GRANT"
            | "REVOKE" | "COMMENT" | "SET" | "RESET" | "BEGIN" | "START" | "COMMIT" | "END" | "ROLLBACK"
            | "ABORT" | "SAVEPOINT" | "RELEASE" | "DO" | "LOCK" | "REFRESH" | "VACUUM" | "ANALYZE"
            | "CLUSTER" | "REINDEX" | "DISCARD" | "NOTIFY" | "LISTEN" | "UNLISTEN"
    ) && !stmt
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .any(|w| w.eq_ignore_ascii_case("RETURNING"))
}

/// Pierwsze slowo instrukcji (wielkimi literami), po komentarzach na poczatku.
fn first_keyword(stmt: &str) -> String {
    let mut rest = stmt;
    loop {
        rest = rest.trim_start();
        if let Some(r) = rest.strip_prefix("--") {
            rest = r.split_once('\n').map(|(_, t)| t).unwrap_or("");
        } else if let Some(r) = rest.strip_prefix("/*") {
            rest = r.split_once("*/").map(|(_, t)| t).unwrap_or("");
        } else {
            break;
        }
    }
    rest.chars()
        .take_while(|c| c.is_ascii_alphabetic())
        .collect::<String>()
        .to_ascii_uppercase()
}

/// Converts .NET/ADO.NET style connection strings to tokio-postgres format.
/// Handles: Host→host, Port→port, Database→dbname, Username/User Id→user, Password→password
/// Also handles semicolon-separated key=value pairs.
pub(crate) fn normalize_connection_string(input: &str) -> String {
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
                // W cudzyslowie, zeby hasla ze spacjami/apostrofami przetrwaly
                let escaped = value.trim().replace('\\', "\\\\").replace('\'', "\\'");
                parts.push(format!("{}='{}'", pg_key, escaped));
            }
        }
        return parts.join(" ");
    }

    // Already in PG key-value format
    input.to_string()
}

/// Parsuje connection string w formacie key-value libpq (`host=x password='a b'`).
/// Klucze sa zwracane malymi literami.
pub(crate) fn parse_pg_kv(s: &str) -> Vec<(String, String)> {
    let chars: Vec<char> = s.chars().collect();
    let mut pairs = Vec::new();
    let mut i = 0;
    let skip_ws = |i: &mut usize| {
        while *i < chars.len() && chars[*i].is_whitespace() {
            *i += 1;
        }
    };
    loop {
        skip_ws(&mut i);
        if i >= chars.len() {
            break;
        }
        let key_start = i;
        while i < chars.len() && chars[i] != '=' && !chars[i].is_whitespace() {
            i += 1;
        }
        let key: String = chars[key_start..i].iter().collect::<String>().to_lowercase();
        skip_ws(&mut i);
        if i >= chars.len() || chars[i] != '=' {
            continue; // smiec bez '=' - pomijamy
        }
        i += 1;
        skip_ws(&mut i);
        let mut value = String::new();
        if i < chars.len() && chars[i] == '\'' {
            i += 1;
            while i < chars.len() && chars[i] != '\'' {
                if chars[i] == '\\' && i + 1 < chars.len() {
                    i += 1;
                }
                value.push(chars[i]);
                i += 1;
            }
            i += 1; // zamykajacy '
        } else {
            while i < chars.len() && !chars[i].is_whitespace() {
                if chars[i] == '\\' && i + 1 < chars.len() {
                    i += 1;
                }
                value.push(chars[i]);
                i += 1;
            }
        }
        pairs.push((key, value));
    }
    pairs
}

/// Odwrotnosc `parse_pg_kv` - kazda wartosc w cudzyslowie.
pub(crate) fn format_pg_kv(pairs: &[(String, String)]) -> String {
    pairs
        .iter()
        .map(|(k, v)| format!("{}='{}'", k, v.replace('\\', "\\\\").replace('\'', "\\'")))
        .collect::<Vec<_>>()
        .join(" ")
}

pub(crate) fn kv_get(pairs: &[(String, String)], key: &str) -> Option<String> {
    pairs.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v.clone())
}

/// Identyfikator PG w cudzyslowach, z escapowaniem `"` -> `""`.
fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// Parsuje connection string (URL, key-value albo .NET) i buduje konfiguracje TLS.
///
/// Semantyka `sslmode` jak w libpq:
/// - `disable` - bez TLS
/// - `allow`/`prefer` (domyslnie) - TLS jesli serwer obsluguje, bez weryfikacji certyfikatu
/// - `require` - TLS wymagany, bez weryfikacji certyfikatu
/// - `verify-ca` - TLS + weryfikacja lancucha (bez nazwy hosta)
/// - `verify-full` - TLS + weryfikacja lancucha i nazwy hosta
///
/// `sslrootcert=<plik PEM>` dodaje wlasne CA (np. Azure/RDS).
fn parse_pg_config(connection_string: &str) -> Result<(tokio_postgres::Config, MakeTlsConnector), DbError> {
    let normalized = normalize_connection_string(connection_string);
    let (stripped, sslmode, sslrootcert) = extract_tls_params(&normalized);

    let mut config: tokio_postgres::Config = stripped.parse().map_err(|e: tokio_postgres::Error| DbError {
        message: format!("Invalid connection string: {}", e),
        code: None,
    })?;

    // .NET (Npgsql) uzywa `VerifyFull`/`VerifyCA`, libpq `verify-full`/`verify-ca`
    let mode = sslmode.as_deref().map(|m| m.to_ascii_lowercase().replace(['-', '_'], ""));
    let (ssl_mode, verify_chain, verify_host) = match mode.as_deref() {
        None | Some("prefer") | Some("allow") => (SslMode::Prefer, false, false),
        Some("disable") => (SslMode::Disable, false, false),
        Some("require") => (SslMode::Require, false, false),
        Some("verifyca") => (SslMode::Require, true, false),
        Some("verifyfull") => (SslMode::Require, true, true),
        Some(other) => {
            return Err(DbError::from(format!(
                "Invalid sslmode '{}' (expected disable, allow, prefer, require, verify-ca, verify-full)",
                other
            )))
        }
    };
    config.ssl_mode(ssl_mode);

    let mut builder = native_tls::TlsConnector::builder();
    builder
        .danger_accept_invalid_certs(!verify_chain)
        .danger_accept_invalid_hostnames(!verify_host);
    if let Some(path) = sslrootcert {
        let pem = std::fs::read(&path)
            .map_err(|e| DbError::from(format!("Failed to read sslrootcert '{}': {}", path, e)))?;
        let cert = native_tls::Certificate::from_pem(&pem)
            .map_err(|e| DbError::from(format!("Invalid sslrootcert '{}': {}", path, e)))?;
        builder.add_root_certificate(cert);
    }
    let connector = builder
        .build()
        .map_err(|e| DbError::from(format!("Failed to initialize TLS: {}", e)))?;

    Ok((config, MakeTlsConnector::new(connector)))
}

/// Wycina `sslmode`/`sslrootcert` z connection stringa - tokio-postgres nie zna
/// `verify-ca`/`verify-full` ani `sslrootcert`, wiec obslugujemy je sami.
fn extract_tls_params(cs: &str) -> (String, Option<String>, Option<String>) {
    let mut sslmode = None;
    let mut sslrootcert = None;

    if cs.starts_with("postgres://") || cs.starts_with("postgresql://") {
        if let Ok(mut url) = url::Url::parse(cs) {
            let kept: Vec<(String, String)> = url
                .query_pairs()
                .filter_map(|(k, v)| match k.as_ref() {
                    "sslmode" => {
                        sslmode = Some(v.into_owned());
                        None
                    }
                    "sslrootcert" => {
                        sslrootcert = Some(v.into_owned());
                        None
                    }
                    _ => Some((k.into_owned(), v.into_owned())),
                })
                .collect();
            if kept.is_empty() {
                url.set_query(None);
            } else {
                url.query_pairs_mut().clear().extend_pairs(kept);
            }
            return (url.to_string(), sslmode, sslrootcert);
        }
        return (cs.to_string(), None, None);
    }

    let re = regex_lite::Regex::new(r#"(?i)\b(sslmode|sslrootcert)\s*=\s*('(?:[^'\\]|\\.)*'|\S+)"#).unwrap();
    for cap in re.captures_iter(cs) {
        let value = cap[2].trim_matches('\'').to_string();
        if cap[1].eq_ignore_ascii_case("sslmode") {
            sslmode = Some(value);
        } else {
            sslrootcert = Some(value);
        }
    }
    (re.replace_all(cs, "").trim().to_string(), sslmode, sslrootcert)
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
                // Single-quoted string: skip to closing '.
                // E'...' (escape string) dodatkowo pozwala na \' wewnatrz.
                let is_escape_string = i > 0
                    && matches!(bytes[i - 1], b'E' | b'e')
                    && (i < 2 || !(bytes[i - 2].is_ascii_alphanumeric() || bytes[i - 2] == b'_'));
                i += 1;
                while i < len {
                    if is_escape_string && bytes[i] == b'\\' {
                        i += 2;
                    } else if bytes[i] == b'\'' {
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
                let in_identifier = tag_start > 0
                    && (bytes[tag_start - 1].is_ascii_alphanumeric() || bytes[tag_start - 1] == b'_');
                if in_identifier || (i < len && bytes[i].is_ascii_digit()) {
                    continue; // `a$b` albo `$1` - nie dollar quote
                }
                while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                    i += 1;
                }
                if i < len && bytes[i] == b'$' {
                    let tag = &sql[tag_start..=i];
                    i += 1;
                    // Find closing tag
                    match sql[i..].find(tag) {
                        Some(pos) => i += pos + tag.len(),
                        // Unterminated dollar quote: reszta to jeden statement
                        None => i = len,
                    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn returns_no_rows_only_for_statements_without_result() {
        for stmt in [
            "INSERT INTO t VALUES (1)",
            "  -- c\n/* x */ update t set a = 1",
            "CREATE TABLE t (a int)",
            "begin",
            "SET search_path = x",
            "DO $$ BEGIN END $$",
        ] {
            assert!(returns_no_rows(stmt), "{stmt}");
        }
        for stmt in [
            "SELECT 1",
            "WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x",
            "INSERT INTO t VALUES (1) RETURNING id",
            "delete from t returning *",
            "MERGE INTO t USING s ON true WHEN MATCHED THEN DELETE RETURNING t.*",
            "SHOW search_path",
            "EXPLAIN ANALYZE INSERT INTO t VALUES (1)",
            "CALL p()",
            "VALUES (1)",
            "COPY t TO STDOUT",
        ] {
            assert!(!returns_no_rows(stmt), "{stmt}");
        }
        // Slowo czesciowe nie jest RETURNING
        assert!(returns_no_rows("INSERT INTO returning_log VALUES (1)"));
    }

    /// Latka tokio-postgres (vendor/tokio-postgres): status transakcji z ReadyForQuery.
    /// Atrapa serwera na `duplex` — startup, potem odpowiedzi z podanym statusem.
    #[tokio::test]
    async fn transaction_status_follows_ready_for_query() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio_postgres::TransactionStatus;

        fn msg(tag: u8, body: &[u8]) -> Vec<u8> {
            let mut m = vec![tag];
            m.extend_from_slice(&(body.len() as i32 + 4).to_be_bytes());
            m.extend_from_slice(body);
            m
        }
        async fn read_frontend(s: &mut tokio::io::DuplexStream, tagged: bool) {
            if tagged {
                s.read_u8().await.unwrap();
            }
            let len = s.read_i32().await.unwrap() as usize;
            let mut body = vec![0; len - 4];
            s.read_exact(&mut body).await.unwrap();
        }

        let (client_io, mut server) = tokio::io::duplex(4096);
        let server = tokio::spawn(async move {
            read_frontend(&mut server, false).await; // StartupMessage
            let mut out = msg(b'R', &0i32.to_be_bytes()); // AuthenticationOk
            out.extend(msg(b'K', &[0, 0, 0, 1, 0, 0, 0, 2]));
            out.extend(msg(b'Z', b"I"));
            server.write_all(&out).await.unwrap();
            for status in [b'T', b'E', b'I'] {
                read_frontend(&mut server, true).await; // Query
                let mut out = msg(b'I', b""); // EmptyQueryResponse
                out.extend(msg(b'Z', &[status]));
                server.write_all(&out).await.unwrap();
            }
        });

        let mut config = tokio_postgres::Config::new();
        config.user("test");
        let (client, connection) = config.connect_raw(client_io, tokio_postgres::NoTls).await.unwrap();
        tokio::spawn(connection);

        assert_eq!(client.transaction_status(), TransactionStatus::Idle);
        client.simple_query("").await.unwrap();
        assert_eq!(client.transaction_status(), TransactionStatus::InTransaction);
        client.simple_query("").await.unwrap();
        assert_eq!(client.transaction_status(), TransactionStatus::Failed);
        client.simple_query("").await.unwrap();
        assert_eq!(client.transaction_status(), TransactionStatus::Idle);
        server.await.unwrap();
    }

    #[test]
    fn row_count_only_for_dml() {
        assert!(reports_row_count("UPDATE t SET a = 1"));
        assert!(reports_row_count("  -- comment\n/* x */ delete from t"));
        assert!(reports_row_count("WITH d AS (DELETE FROM t RETURNING 1) INSERT INTO u SELECT 1"));
        assert!(!reports_row_count("CREATE TABLE t (a int)"));
        assert!(!reports_row_count("SET search_path = x"));
        assert!(!reports_row_count("-- only a comment"));
    }

    #[test]
    fn error_line_from_position() {
        let stmt = "SELECT 1,\n  źle FROM\n  nope";
        // position liczy znaki (nie bajty) od 1: "nope" zaczyna sie w 3. linii instrukcji
        let pos = stmt.chars().position(|c| c == 'n').unwrap() as u32 + 1;
        assert_eq!(error_line(Some(pos), stmt, 5), 7);
        assert_eq!(error_line(Some(1), stmt, 5), 5);
        assert_eq!(error_line(None, stmt, 5), 5);
        // poza tekstem (np. "unexpected end") — ostatnia linia
        assert_eq!(error_line(Some(10_000), stmt, 5), 7);
    }

    #[test]
    fn statement_line_from_slice_offset() {
        let sql = "SELECT 1;\n\n  SELECT 2;";
        let stmts = split_sql_statements(sql);
        let second = stmts.iter().map(|s| s.trim()).find(|s| s.starts_with("SELECT 2")).unwrap();
        let offset = second.as_ptr() as usize - sql.as_ptr() as usize;
        assert_eq!(line_at_offset(sql, offset), 3);
    }
}
