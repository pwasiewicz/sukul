use async_trait::async_trait;
use futures_util::TryStreamExt;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;
use tiberius::{Client, ColumnType, Config, QueryItem, Row, xml::XmlData};
use tokio::net::TcpStream;
use tokio::sync::{Mutex, MutexGuard};
use tokio_util::compat::{Compat, TokioAsyncWriteCompatExt};

use super::rename::{self, NewDatabaseName};
use super::types::*;
use super::progress::RowSink;
use super::DatabaseBackend;

mod activity;
mod details;
mod restore;
mod rows;
mod script;
mod security;
pub use restore::{build_restore_sql, BackupSet, BackupFile, DirListing, RestoreOptions, RestoreServerInfo, TargetInfo};

type MssqlClient = Client<Compat<TcpStream>>;

const MAINTENANCE_CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// Polaczenie jednej karty edytora (`USE`, `SET`, #temp i transakcje zostaja w karcie).
struct SessionConn {
    client: MssqlClient,
    spid: Option<i16>,
}

#[derive(Default)]
struct Session {
    conn: Mutex<Option<SessionConn>>,
    /// Ustawiane po KILL albo zerwanym polaczeniu - nastepne zapytanie laczy od nowa.
    needs_reconnect: AtomicBool,
}

/// Zapytanie w toku (karta albo restore), ktore mozna przerwac KILL-em.
struct RunningQuery {
    spid: i16,
    /// Trzymany przez cancel_query od sprawdzenia, ze zapytanie trwa, do wyslania KILL.
    /// Wykonujacy czeka na niego przed zwolnieniem polaczenia - inaczej SPID moglby
    /// trafic do cudzej sesji, zanim KILL dojdzie (laczenie trwa setki ms).
    kill_lock: Arc<Mutex<()>>,
}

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
    /// Nowe, osobne polaczenie (KILL, EXPLAIN).
    async fn fresh_client(&self) -> Result<MssqlClient, DbError> {
        open_client(&self.connection_string).await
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
            let mut client = self.fresh_client().await?;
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

    /// Po operacji, ktora rozlaczyla wszystkich w bazie (SINGLE_USER): karty, ktorych
    /// SPID byl na liscie, polacza sie od nowa zamiast zwracac blad zerwanego polaczenia.
    async fn mark_sessions_for_reconnect(&self, spids: &[i16]) {
        if spids.is_empty() {
            return;
        }
        for session in self.sessions.lock().await.values() {
            // Zajeta = zapytanie w toku; samo oznaczy needs_reconnect po bledzie polaczenia
            if let Ok(slot) = session.conn.try_lock() {
                if slot.as_ref().and_then(|c| c.spid).is_some_and(|s| spids.contains(&s)) {
                    session.needs_reconnect.store(true, Ordering::Relaxed);
                }
            }
        }
    }

    /// Ile kart tej aplikacji ma sesje w bazie `database`. None = nie wiadomo
    /// (sys.dm_exec_sessions bez VIEW SERVER STATE widzi tylko wlasna sesje).
    async fn own_sessions_in_database(&self, client: &mut MssqlClient, database: &str) -> Option<usize> {
        let in_db = sessions_in_database(client, database).await;
        if in_db.is_empty() {
            return None;
        }
        let mut own: Vec<i16> = Vec::new();
        for session in self.sessions.lock().await.values() {
            // Zajeta = zapytanie w toku; jej SPID jest w running_spids
            if let Ok(slot) = session.conn.try_lock() {
                own.extend(slot.as_ref().and_then(|c| c.spid));
            }
        }
        own.extend(self.running_spids.lock().await.values().map(|r| r.spid));
        own.sort_unstable();
        own.dedup();
        Some(own.iter().filter(|s| in_db.contains(s)).count())
    }

    async fn register_running(&self, query_id: &str, spid: i16) -> Arc<Mutex<()>> {
        let kill_lock = Arc::new(Mutex::new(()));
        self.running_spids
            .lock()
            .await
            .insert(query_id.to_string(), RunningQuery { spid, kill_lock: kill_lock.clone() });
        kill_lock
    }

    /// Wyrejestrowanie po zakonczeniu zapytania. Czeka na KILL, ktory juz jest w drodze,
    /// zeby polaczenie (a z nim SPID) zylo, dopoki KILL nie dotrze.
    async fn finish_running(&self, query_id: &str, kill_lock: Option<Arc<Mutex<()>>>) {
        let Some(kill_lock) = kill_lock else { return };
        {
            let mut map = self.running_spids.lock().await;
            if map.get(query_id).is_some_and(|r| Arc::ptr_eq(&r.kill_lock, &kill_lock)) {
                map.remove(query_id);
            }
        }
        let _in_flight_kill = kill_lock.lock().await;
    }

    async fn session(&self, query_id: &str) -> Arc<Session> {
        self.sessions
            .lock()
            .await
            .entry(query_id.to_string())
            .or_default()
            .clone()
    }
}

async fn open_client(connection_string: &str) -> Result<MssqlClient, DbError> {
    let config = parse_mssql_config(connection_string)?;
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

/// SPID-y sesji w bazie (sys.dm_exec_sessions wymaga VIEW SERVER STATE - bez tego pusto).
async fn sessions_in_database(client: &mut MssqlClient, database: &str) -> Vec<i16> {
    match client
        .query(
            "SELECT CAST(session_id AS smallint) FROM sys.dm_exec_sessions \
             WHERE database_id = DB_ID(@P1)",
            &[&database],
        )
        .await
    {
        Ok(stream) => stream
            .into_first_result()
            .await
            .map(|rows| rows.iter().filter_map(|r| r.get::<i16, _>(0)).collect())
            .unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

fn is_connection_error(e: &tiberius::error::Error) -> bool {
    !matches!(e, tiberius::error::Error::Server(_))
}

/// Stan transakcji sesji: @@TRANCOUNT (takze IMPLICIT_TRANSACTIONS) i XACT_STATE() = -1
/// (transakcja niezatwierdzalna po bledzie — zostaje tylko ROLLBACK). `Ok(None)` = odpowiedz
/// nieczytelna (stan nieznany — nie zgadujemy "brak transakcji").
async fn probe_tx(client: &mut MssqlClient) -> Result<Option<TxStatus>, tiberius::error::Error> {
    // Bez ENVCHANGE BeginTransaction (latka tiberius) transakcji nie ma — bez rundy do serwera.
    // XACT_STATE() = -1 wymaga otwartej transakcji, wiec "failed" tez nie wchodzi w gre
    if !client.transaction_open() {
        return Ok(Some(TxStatus::Idle));
    }
    let row = client
        .query("SELECT CAST(@@TRANCOUNT AS int), CAST(XACT_STATE() AS int)", &[])
        .await?
        .into_row()
        .await?;
    let get = |row: &Row, i: usize| row.try_get::<i32, _>(i).ok().flatten();
    let Some((Some(count), Some(state))) = row.map(|r| (get(&r, 0), get(&r, 1))) else {
        log::warn!("MSSQL transaction status probe: unexpected response");
        return Ok(None);
    };
    Ok(Some(match state {
        -1 => TxStatus::Failed,
        _ if count > 0 => TxStatus::Active,
        _ => TxStatus::Idle,
    }))
}

/// Probka stanu na sesji karty. Blad polaczenia = sesja do odtworzenia, a transakcji juz nie ma.
async fn session_tx_status(session: &Session, client: &mut MssqlClient) -> Option<TxStatus> {
    match probe_tx(client).await {
        Ok(status) => status,
        Err(e) if is_connection_error(&e) => {
            session.needs_reconnect.store(true, Ordering::Relaxed);
            Some(TxStatus::Idle)
        }
        Err(e) => {
            log::warn!("MSSQL transaction status probe failed: {}", e);
            None
        }
    }
}

#[async_trait]
impl DatabaseBackend for MssqlBackend {
    async fn test_connection(connection_string: &str) -> Result<(), DbError>
    where
        Self: Sized,
    {
        let mut client = open_client(connection_string).await?;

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
        let mut client = open_client(connection_string).await?;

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
        let session = self.sessions.lock().await.get(query_id).cloned();
        let Some(session) = session else { return Ok(EndTransactionResult::no_transaction()) };
        let mut slot = session.conn.lock().await;
        // Po KILL / zerwaniu transakcji juz nie ma (serwer ja wycofal)
        if session.needs_reconnect.load(Ordering::Relaxed) {
            return Ok(EndTransactionResult::no_transaction());
        }
        let Some(conn) = slot.as_mut() else { return Ok(EndTransactionResult::no_transaction()) };
        let client = &mut conn.client;

        let before = session_tx_status(&session, client).await;
        if let Some(early) = EndTransactionResult::precheck(before, commit) {
            return Ok(early);
        }
        // COMMIT zdejmuje jeden poziom zagniezdzenia — zatwierdzamy wszystkie (jak przy zamykaniu
        // karty w SSMS). Warunek XACT_STATE() chroni przed petla, gdyby COMMIT nie przeszedl
        let sql = if commit {
            "WHILE @@TRANCOUNT > 0 AND XACT_STATE() = 1 COMMIT TRANSACTION"
        } else {
            "IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION"
        };
        let error = match client.execute(sql, &[]).await {
            Ok(_) => None,
            Err(e) if is_connection_error(&e) => {
                // Wynik COMMIT nieznany; sesja i tak do odtworzenia
                session.needs_reconnect.store(true, Ordering::Relaxed);
                return Err(map_tiberius_error(e));
            }
            Err(e) => Some(map_tiberius_error(e)),
        };
        // Stan nieznany: ostroznie "trwa" — plakietka zostaje, uzytkownik moze ponowic
        let status = session_tx_status(&session, client).await.unwrap_or(TxStatus::Active);
        Ok(EndTransactionResult::finished(status, error))
    }

    async fn transaction_status(&self, query_id: &str) -> Option<TxStatus> {
        let session = self.sessions.lock().await.get(query_id).cloned();
        let Some(session) = session else { return Some(TxStatus::Idle) };
        let mut slot = session.conn.lock().await;
        if session.needs_reconnect.load(Ordering::Relaxed) {
            return Some(TxStatus::Idle);
        }
        let Some(conn) = slot.as_mut() else { return Some(TxStatus::Idle) };
        session_tx_status(&session, &mut conn.client).await
    }

    async fn execute_query(
        &self,
        query_id: &str,
        sql: &str,
        database: Option<&str>,
        sink: &RowSink<'_>,
    ) -> Result<MultiQueryResult, DbError> {
        let session = self.session(query_id).await;
        let mut slot = session.conn.lock().await;

        // Nowe polaczenie: pierwsze uzycie karty, po KILL z cancel_query albo po zerwaniu
        if session.needs_reconnect.swap(false, Ordering::Relaxed) || slot.is_none() {
            if slot.is_some() {
                log::info!("MSSQL: reconnecting session for tab '{}'", query_id);
            }
            *slot = None;
            let mut client = self.fresh_client().await?;
            let spid = client
                .query("SELECT CAST(@@SPID AS smallint)", &[])
                .await
                .map_err(map_tiberius_error)?
                .into_row()
                .await
                .map_err(map_tiberius_error)?
                .and_then(|row| row.try_get::<i16, _>(0).ok().flatten());
            *slot = Some(SessionConn { client, spid });
        }
        let conn = slot.as_mut().expect("session connection");

        let kill_lock = match conn.spid {
            Some(spid) => Some(self.register_running(query_id, spid).await),
            None => None,
        };

        let start = Instant::now();

        let client = &mut conn.client;
        let mut results: Vec<QueryResult> = Vec::new();
        let mut messages: Vec<QueryMessage> = Vec::new();

        let result: Result<(), tiberius::error::Error> = async {
            // Komunikaty zbiera polaczenie (latka tiberius, vendor/tiberius/SUKUL_PATCH.md):
            // query() przewija do pierwszego result setu, wiec PRINT/bledy przed nim zgubilby strumien.
            // Od USE — jego blad (brak bazy) tez trafia do Messages
            client.collect_messages(true);
            if let Some(db) = database {
                client.execute(format!("USE {}", quote_ident(db)), &[]).await?;
            }
            let mut stream = client.query(sql, &[]).await?;

            // Strumieniowo: Metadata otwiera nowy result set (takze pusty - kolumny
            // widac nawet przy 0 wierszy). Ponad limit wiersze sa tylko czytane
            // i odrzucane, bo TDS wymaga dociagniecia odpowiedzi do konca.
            while let Some(item) = stream.try_next().await? {
                match item {
                    QueryItem::Metadata(meta) => {
                        results.push(QueryResult {
                            columns: meta
                                .columns()
                                .iter()
                                .map(|c| ColumnMeta {
                                    name: c.name().to_string(),
                                    data_type: mssql_type_to_string(c.column_type()),
                                })
                                .collect(),
                            rows: Vec::new(),
                            row_count: 0,
                            execution_time_ms: 0,
                            truncated: false,
                        });
                    }
                    QueryItem::Row(row) => {
                        let Some(current) = results.last_mut() else { continue };
                        let col_count = current.columns.len();
                        sink.accept(&mut current.rows, &mut current.truncated, || {
                            (0..col_count).map(|i| mssql_value_to_json(&row, i)).collect()
                        });
                        current.row_count = current.rows.len();
                    }
                }
            }

            log::info!("MSSQL execute_query: {} result set(s)", results.len());
            Ok(())
        }
        .await;

        let (raw, dropped) = client.take_messages();
        client.collect_messages(false);
        messages.extend(raw.into_iter().filter_map(server_message));
        if dropped > 0 {
            messages.push(QueryMessage::new(
                MessageKind::Info,
                None,
                format!("... {} more message(s) not shown", dropped),
                None,
            ));
        }

        self.finish_running(query_id, kill_lock).await;

        let error = match result {
            Ok(()) => None,
            // Blad serwera: odpowiedz jest doczytana do konca (tiberius zwraca pierwszy blad
            // dopiero na EOF), polaczenie czyste. Wiele bledow nie przerywa wsadu — wyniki
            // i komunikaty innych instrukcji zostaja, jak w SSMS.
            Err(tiberius::error::Error::Server(token)) => {
                // Severity 20+ = blad krytyczny, serwer zamyka polaczenie
                if token.class() >= 20 {
                    session.needs_reconnect.store(true, Ordering::Relaxed);
                }
                Some(DbError {
                    message: token.message().to_string(),
                    code: Some(token.code().to_string()),
                })
            }
            Err(e) => {
                // Polaczenie w nieznanym stanie (zerwane, KILL, blad protokolu)
                session.needs_reconnect.store(true, Ordering::Relaxed);
                return Err(map_tiberius_error(e));
            }
        };

        // Po bledzie krytycznym polaczenie jest zamykane, a z nim transakcja
        let transaction = if session.needs_reconnect.load(Ordering::Relaxed) {
            Some(TxStatus::Idle)
        } else {
            session_tx_status(&session, client).await
        };

        Ok(MultiQueryResult {
            results,
            total_execution_time_ms: start.elapsed().as_millis() as u64,
            messages,
            error,
            transaction,
        })
    }

    async fn cancel_query(&self, query_id: &str) -> Result<(), DbError> {
        let (spid, kill_lock) = {
            let map = self.running_spids.lock().await;
            map.get(query_id).map(|r| (r.spid, r.kill_lock.clone()))
        }
        .ok_or_else(|| {
            DbError::from(format!(
                "No running SQL Server query to cancel for query_id '{}'",
                query_id
            ))
        })?;

        // Od tej chwili wykonujacy nie zwolni polaczenia. Jesli zapytanie skonczylo sie
        // w miedzyczasie (wpis zniknal), SPID moze juz nie byc nasz - nic nie zabijamy.
        let _guard = kill_lock.lock().await;
        let still_running = self
            .running_spids
            .lock()
            .await
            .get(query_id)
            .is_some_and(|r| Arc::ptr_eq(&r.kill_lock, &kill_lock));
        if !still_running {
            return Ok(());
        }

        log::info!("MSSQL: killing SPID {} for query_id '{}'", spid, query_id);

        // tiberius nie obsluguje ATTENTION, wiec KILL na osobnym polaczeniu.
        // Ginie tylko sesja tej karty (transakcja jest wycofywana).
        let mut kill_client = self.fresh_client().await?;
        kill_client
            .execute(format!("KILL {}", spid), &[])
            .await
            .map_err(map_tiberius_error)?;

        if let Some(session) = self.sessions.lock().await.get(query_id) {
            session.needs_reconnect.store(true, Ordering::Relaxed);
        }

        Ok(())
    }

    async fn get_databases(&self) -> Result<Vec<String>, DbError> {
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

    async fn get_schemas(&self, database: &str) -> Result<Vec<String>, DbError> {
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

    async fn get_tables(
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

        Ok(super::group_table_columns(rows.iter().map(|r| {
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

    async fn get_routines(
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

    async fn get_object_index(&self, database: &str) -> Result<Vec<ObjectInfo>, DbError> {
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

    async fn get_foreign_keys(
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
        Ok(super::group_foreign_keys(rows.iter().map(|r| {
            (s(r, 0), s(r, 1), s(r, 2), s(r, 3), s(r, 4), s(r, 5), s(r, 6))
        })))
    }

    async fn get_routine_definition(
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

    async fn explain_query(
        &self,
        sql: &str,
        database: Option<&str>,
    ) -> Result<ExplainResult, DbError> {
        // Osobne polaczenie: STATISTICS XML nie moze zostac w sesji karty
        let mut client = self.fresh_client().await?;

        if let Some(db) = database {
            client
                .execute(format!("USE {}", quote_ident(db)), &[])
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
        // Polaczenie metadanych zostaje: stoi w bazie domyslnej (inne bazy przez [db].sys.*),
        // a tej nazwy i tak nie zmieniamy (sprawdzenie nizej).

        // Nowe polaczenie startuje w bazie domyslnej (Database= albo domyslna loginu) -
        // po zmianie jej nazwy kolejne polaczenia by nie przeszly. Nazwy porownuje serwer
        // (DB_ID wg kolacji serwera, takze poza ASCII). Sprawdzenie i przejscie do master
        // jednym wsadem - literal zamiast parametru, bo USE w sp_executesql nie przetrwa wsadu.
        let mut client = self.quick_client().await?;
        let is_default: Option<i32> = client
            .simple_query(format!(
                "SELECT CASE WHEN DB_ID() = DB_ID({}) THEN 1 ELSE 0 END; USE [master];",
                sql_string(database)
            ))
            .await
            .map_err(map_tiberius_error)?
            .into_row()
            .await
            .map_err(map_tiberius_error)?
            .and_then(|r| r.get::<i32, _>(0));
        if is_default == Some(1) {
            return Err(rename::default_database_error(database));
        }
        let result = client
            .execute(
                format!(
                    "ALTER DATABASE {} MODIFY NAME = {}",
                    quote_ident(database),
                    quote_ident(new_name.as_str())
                ),
                &[],
            )
            .await;
        match result {
            Ok(_) => Ok(()),
            // 5030: "The database could not be exclusively locked" - ktos jest w tej bazie
            Err(e) if e.code() == Some(5030) => {
                let own_tabs = self.own_sessions_in_database(&mut client, database).await;
                Err(rename::database_in_use(map_tiberius_error(e), own_tabs))
            }
            Err(e) => Err(map_tiberius_error(e)),
        }
    }

    async fn drop_database(&self, database: &str, force: bool) -> Result<(), DbError> {
        // Polaczenie metadanych moze stac w tej bazie (Database= w connection stringu)
        *self.meta.lock().await = None;

        let mut client = self.maintenance_client().await?;
        let quoted = quote_ident(database);

        if !force {
            client
                .execute(format!("DROP DATABASE {}", quoted), &[])
                .await
                .map_err(map_tiberius_error)?;
            return Ok(());
        }

        // SPID-y naszych kart w tej bazie - po udanym DROP beda rozlaczone
        let spids = sessions_in_database(&mut client, database).await;

        // Jak SSMS "Close existing connections": SINGLE_USER wycofuje transakcje
        // i rozlacza wszystkich; DROP w tym samym batchu, zanim ktos zajmie jedyne miejsce.
        let result = client
            .execute(
                format!(
                    "ALTER DATABASE {q} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE {q};",
                    q = quoted
                ),
                &[],
            )
            .await;

        if let Err(e) = result {
            // Nie zostawiamy bazy w SINGLE_USER, jesli DROP sie nie udal. Po zerwanym
            // polaczeniu probujemy z nowego (jedyne miejsce zwolnilo sie razem z nim).
            let restore = format!(
                "IF DB_ID({lit}) IS NOT NULL ALTER DATABASE {q} SET MULTI_USER",
                lit = sql_string(database),
                q = quoted
            );
            let mut restored = !is_connection_error(&e)
                && client.execute(restore.as_str(), &[]).await.is_ok();
            if !restored {
                if let Ok(mut retry) = self.maintenance_client().await {
                    restored = retry.execute(restore.as_str(), &[]).await.is_ok();
                }
            }
            let mut err = map_tiberius_error(e);
            if !restored {
                err.message.push_str(&format!(
                    "\n\nThe database may have been left in SINGLE_USER mode. Restore it with:\nALTER DATABASE {} SET MULTI_USER",
                    quoted
                ));
            }
            return Err(err);
        }

        // Dopiero po sukcesie: nieudany DROP nie moze wycofac transakcji otwartych w kartach
        self.mark_sessions_for_reconnect(&spids).await;
        Ok(())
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

fn parse_mssql_config(input: &str) -> Result<Config, DbError> {
    // If it contains semicolons, it's ADO.NET format (tiberius native)
    if input.contains(';') {
        // Poza Windows tiberius (bez winauth/gssapi) po cichu zrobilby z tego logowanie SQL
        // z pustym loginem - lepiej od razu powiedziec, o co chodzi
        #[cfg(not(windows))]
        if uses_integrated_security(input) {
            return Err(DbError {
                message: "Windows authentication (Integrated Security) is only supported on Windows. \
                          Use SQL Server authentication (User Id/Password)."
                    .to_string(),
                code: None,
            });
        }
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

/// `Integrated Security` / `Trusted_Connection` = true|yes|sspi w stringu ADO.NET
#[cfg(not(windows))]
fn uses_integrated_security(input: &str) -> bool {
    input.split(';').any(|pair| {
        let Some((key, value)) = pair.split_once('=') else { return false };
        let key: String = key.chars().filter(|c| !c.is_whitespace() && *c != '_').collect();
        let value = value.trim().trim_matches(|c| c == '\'' || c == '"');
        matches!(key.to_lowercase().as_str(), "integratedsecurity" | "trustedconnection")
            && matches!(value.to_lowercase().as_str(), "true" | "yes" | "sspi")
    })
}

/// Komunikat TDS → wiersz zakladki Messages w formacie SSMS. Linia tylko dla wsadu
/// (w procedurze liczona od poczatku jej tresci, nie mapuje sie na edytor).
fn server_message(m: tiberius::ServerMessage) -> Option<QueryMessage> {
    use tiberius::ServerMessage as SM;
    let batch_line = |d: &tiberius::MessageDetails| {
        (d.procedure.is_empty() && d.line > 0).then_some(d.line)
    };
    match m {
        // 5701/5703: "Changed database context/language setting" — SSMS tez ich nie pokazuje
        SM::Info(d) if d.number == 5701 || d.number == 5703 => None,
        // PRINT, RAISERROR <= 10, STATISTICS IO/TIME, DBCC — sam tekst, jak w SSMS
        SM::Info(d) => {
            let line = batch_line(&d);
            Some(QueryMessage::new(MessageKind::Info, None, d.message, line))
        }
        SM::Error(d) => {
            let line = batch_line(&d);
            let mut prefix = format!("Msg {}, Level {}, State {}", d.number, d.class, d.state);
            if !d.procedure.is_empty() {
                prefix.push_str(&format!(", Procedure {}", d.procedure));
            }
            prefix.push_str(&format!(", Line {}", d.line));
            Some(QueryMessage::new(MessageKind::Error, Some(prefix), d.message, line))
        }
        SM::RowCount(n) => Some(QueryMessage::rows(rows_affected_text(n), None)),
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn details(number: u32, class: u8, procedure: &str, line: u32) -> tiberius::MessageDetails {
        tiberius::MessageDetails {
            number,
            state: 1,
            class,
            message: "m".into(),
            server: "srv".into(),
            procedure: procedure.into(),
            line,
        }
    }

    #[test]
    fn server_messages_like_ssms() {
        use tiberius::ServerMessage as SM;
        let print = server_message(SM::Info(details(0, 0, "", 4))).unwrap();
        assert_eq!(print.kind, MessageKind::Info);
        assert_eq!(print.prefix, None);
        assert_eq!(print.line, Some(4));

        assert!(server_message(SM::Info(details(5701, 0, "", 1))).is_none());

        let err = server_message(SM::Error(details(208, 16, "", 3))).unwrap();
        assert_eq!(err.prefix.as_deref(), Some("Msg 208, Level 16, State 1, Line 3"));
        assert_eq!(err.line, Some(3));

        // Linia w procedurze nie mapuje sie na edytor
        let in_proc = server_message(SM::Error(details(50000, 16, "dbo.p", 7))).unwrap();
        assert_eq!(in_proc.prefix.as_deref(), Some("Msg 50000, Level 16, State 1, Procedure dbo.p, Line 7"));
        assert_eq!(in_proc.line, None);

        let rows = server_message(SM::RowCount(1)).unwrap();
        assert_eq!(rows.text, "(1 row affected)");
    }

    fn backend() -> MssqlBackend {
        MssqlBackend {
            connection_string: String::new(),
            sessions: Mutex::new(HashMap::new()),
            running_spids: Mutex::new(HashMap::new()),
            meta: Mutex::new(None),
            meta_broken: AtomicBool::new(false),
            monitor: Mutex::new(None),
            monitor_identity: std::sync::Mutex::new(None),
            app_connections: Default::default(),
        }
    }

    /// Koniec zapytania czeka na KILL w drodze (polaczenie i SPID zyja do jego wyslania).
    #[tokio::test]
    async fn finish_running_waits_for_in_flight_kill() {
        let b = Arc::new(backend());
        let lock = b.register_running("q", 51).await;
        let in_flight_kill = lock.clone().lock_owned().await;

        let b2 = b.clone();
        let lock2 = lock.clone();
        let finished = tokio::spawn(async move { b2.finish_running("q", Some(lock2)).await });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(!finished.is_finished(), "finish must wait for the KILL");
        // Wpis zniknal od razu - nowy cancel juz go nie znajdzie
        assert!(b.running_spids.lock().await.get("q").is_none());

        drop(in_flight_kill);
        finished.await.unwrap();
    }

    /// Spozniony finish starego zapytania nie usuwa wpisu nowego z tym samym id.
    #[tokio::test]
    async fn finish_running_keeps_newer_entry() {
        let b = backend();
        let old = b.register_running("q", 51).await;
        let _new = b.register_running("q", 52).await;
        b.finish_running("q", Some(old)).await;
        assert_eq!(b.running_spids.lock().await.get("q").map(|r| r.spid), Some(52));
    }

    #[cfg(not(windows))]
    #[test]
    fn integrated_security_rejected_outside_windows() {
        for s in [
            "Server=tcp:h,1433;Integrated Security=true;",
            "Server=h;Trusted_Connection=yes;",
            "Server=h;IntegratedSecurity='SSPI';",
        ] {
            let err = parse_mssql_config(s).err().expect(s);
            assert!(err.message.contains("only supported on Windows"), "{s}");
        }
        assert!(parse_mssql_config("Server=h;Integrated Security=false;User Id=sa;Password=x;").is_ok());
        assert!(parse_mssql_config("Server=h;User Id=sa;Password=x;").is_ok());
    }
}
