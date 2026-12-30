//! Wykonanie wsadu na sesji karty, Stop (KILL bez wyscigu o SPID) i plan zapytania.

use futures_util::TryStreamExt;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Instant;
use tiberius::{xml::XmlData, QueryItem};
use tokio::sync::Mutex;

use super::messages::{map_tiberius_error, server_message};
use super::session::{session_tx_status, SessionConn};
use super::values::{mssql_type_to_string, mssql_value_to_json};
use super::{quote_ident, MssqlBackend};
use crate::db::progress::RowSink;
use crate::db::types::*;

/// Zapytanie w toku (karta albo restore), ktore mozna przerwac KILL-em.
pub(super) struct RunningQuery {
    pub(super) spid: i16,
    /// Trzymany przez cancel_query od sprawdzenia, ze zapytanie trwa, do wyslania KILL.
    /// Wykonujacy czeka na niego przed zwolnieniem polaczenia - inaczej SPID moglby
    /// trafic do cudzej sesji, zanim KILL dojdzie (laczenie trwa setki ms).
    pub(super) kill_lock: Arc<Mutex<()>>,
}

impl MssqlBackend {
    pub(super) async fn register_running(&self, query_id: &str, spid: i16) -> Arc<Mutex<()>> {
        let kill_lock = Arc::new(Mutex::new(()));
        self.running_spids
            .lock()
            .await
            .insert(query_id.to_string(), RunningQuery { spid, kill_lock: kill_lock.clone() });
        kill_lock
    }

    /// Wyrejestrowanie po zakonczeniu zapytania. Czeka na KILL, ktory juz jest w drodze,
    /// zeby polaczenie (a z nim SPID) zylo, dopoki KILL nie dotrze.
    pub(super) async fn finish_running(&self, query_id: &str, kill_lock: Option<Arc<Mutex<()>>>) {
        let Some(kill_lock) = kill_lock else { return };
        {
            let mut map = self.running_spids.lock().await;
            if map.get(query_id).is_some_and(|r| Arc::ptr_eq(&r.kill_lock, &kill_lock)) {
                map.remove(query_id);
            }
        }
        let _in_flight_kill = kill_lock.lock().await;
    }

    pub(super) async fn run_batch(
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
            let mut client = self.query_client().await?;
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
                // Zamkniecie od razu: po Command Timeout serwer dalej wykonuje zapytanie i trzyma blokady
                *slot = None;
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

    pub(super) async fn kill_running(&self, query_id: &str) -> Result<(), DbError> {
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

    pub(super) async fn explain(
        &self,
        sql: &str,
        database: Option<&str>,
    ) -> Result<ExplainResult, DbError> {
        // Osobne polaczenie: STATISTICS XML nie moze zostac w sesji karty
        let mut client = self.query_client().await?;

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
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::atomic::AtomicBool;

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
}
