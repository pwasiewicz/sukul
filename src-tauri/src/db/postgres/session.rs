//! Sesja karty: dedykowane polaczenie, bufor NOTICE, stan transakcji.

use futures_util::StreamExt;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::Mutex;
use tokio_postgres::{AsyncMessage, Client};

use super::errors::{map_query_error, pg_message};
use super::statements::reports_row_count;
use super::PostgresBackend;
use crate::db::types::{rows_affected_text, DbError, EndTransactionResult, MessageKind, QueryMessage, QueryResult, TxStatus};

/// Dedykowane polaczenie jednej karty edytora. Dzieki temu `SET`, tabele tymczasowe
/// i otwarte transakcje zyja miedzy kolejnymi uruchomieniami w tej samej karcie
/// i nigdy nie przeciekaja do innych kart (jak przy wspolnej puli).
pub(super) struct Session {
    pub(super) database: Option<String>,
    pub(super) client: Client,
    /// Serializuje zapytania w obrebie karty.
    pub(super) exec_lock: Mutex<()>,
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

impl PostgresBackend {
    /// Sesja karty `query_id` dla bazy `database`. Zmiana bazy w karcie albo zerwane
    /// polaczenie = nowa sesja (stara jest zamykana).
    pub(super) async fn session_for(&self, query_id: &str, database: Option<&str>) -> Result<Arc<Session>, DbError> {
        let wanted = database.map(str::to_string);
        // Laczenie bez blokady `sessions` - wolny serwer w jednej karcie nie wstrzymuje innych
        let existing = self.sessions.lock().await.get(query_id).cloned();
        if let Some(existing) = existing {
            if existing.database == wanted && !existing.client.is_closed() {
                return Ok(existing);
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

        let ticket = self.begin_connecting(query_id);
        let mut config = self.base_config.clone();
        if let Some(db) = database {
            config.dbname(db);
        }
        let (client, mut connection) = config.connect(self.tls.clone()).await.map_err(|e| {
            self.finish_connecting(query_id, &ticket);
            map_query_error(e)
        })?;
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
        let mut sessions = self.sessions.lock().await;
        // Sprawdzane pod blokada `sessions`: pozniejsze `close_tab_session` usunie juz wpis
        if !self.finish_connecting(query_id, &ticket) {
            return Err(DbError::from("The tab was closed while connecting".to_string()));
        }
        sessions.insert(query_id.to_string(), session.clone());
        Ok(session)
    }

    fn begin_connecting(&self, query_id: &str) -> Arc<()> {
        let ticket = Arc::new(());
        self.connecting_map().insert(query_id.to_string(), ticket.clone());
        ticket
    }

    /// true = karta nadal czeka na to polaczenie.
    fn finish_connecting(&self, query_id: &str, ticket: &Arc<()>) -> bool {
        let mut map = self.connecting_map();
        let current = map.get(query_id).is_some_and(|t| Arc::ptr_eq(t, ticket));
        if current {
            map.remove(query_id);
        }
        current
    }

    /// Porzuca laczenie karty (`None` = wszystkich): gotowe polaczenie zostanie zamkniete.
    pub(super) fn cancel_connecting(&self, query_id: Option<&str>) {
        let mut map = self.connecting_map();
        match query_id {
            Some(id) => drop(map.remove(id)),
            None => map.clear(),
        }
    }

    fn connecting_map(&self) -> std::sync::MutexGuard<'_, HashMap<String, Arc<()>>> {
        self.connecting.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(super) async fn close_tab_session(&self, query_id: &str) {
        self.cancel_connecting(Some(query_id));
        self.sessions.lock().await.remove(query_id);
    }

    pub(super) async fn end_tab_transaction(&self, query_id: &str, commit: bool) -> Result<EndTransactionResult, DbError> {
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

    pub(super) async fn tab_transaction_status(&self, query_id: &str) -> Option<TxStatus> {
        let session = self.sessions.lock().await.get(query_id).cloned();
        let Some(session) = session else { return Some(TxStatus::Idle) };
        let _exec = session.exec_lock.lock().await;
        session.tx_status(false).await
    }
}

impl Session {
    /// Wynik instrukcji bez wierszy (DML/DDL): NOTICE, "(N rows affected)" dla DML, pusty wynik.
    pub(super) fn push_command_result(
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
    pub(super) async fn tx_status(&self, sync: bool) -> Option<TxStatus> {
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

    pub(super) fn drain_notices(&self) {
        if let Ok(mut buffer) = self.notices.lock() {
            *buffer = NoticeBuffer::default();
        }
    }

    /// NOTICE zebrane od ostatniego odczytu → Messages (z linia instrukcji, ktora je wywolala).
    pub(super) fn take_notices(&self, out: &mut Vec<QueryMessage>, line: u32) {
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

#[cfg(test)]
mod tests {
    use crate::db::postgres::PostgresBackend;
    use crate::db::DatabaseBackend;
    use std::sync::Arc;

    /// Serwer, ktory przyjmuje TCP i nigdy nie odpowiada; pula bez polaczen.
    async fn backend_with_silent_server() -> (Arc<PostgresBackend>, tokio::net::TcpListener) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cs = format!(
            "host=127.0.0.1 port={} user=u dbname=d sslmode=disable",
            listener.local_addr().unwrap().port()
        );
        (Arc::new(PostgresBackend::for_tests(&cs)), listener)
    }

    /// Laczenie jednej karty nie blokuje innych, a karta zamknieta w trakcie nie zostawia sesji.
    #[tokio::test]
    async fn connecting_tab_does_not_block_others() {
        let (b, listener) = backend_with_silent_server().await;
        let b2 = b.clone();
        let pending = tokio::spawn(async move { b2.session_for("a", None).await.map(|_| ()) });
        let (socket, _) = listener.accept().await.unwrap();

        let other = tokio::time::timeout(std::time::Duration::from_secs(1), b.close_session("b")).await;
        assert!(other.is_ok(), "sessions lock must not be held while connecting");

        b.close_session("a").await;
        assert!(b.connecting.lock().unwrap().is_empty());
        drop(socket);
        assert!(pending.await.unwrap().is_err());
        assert!(b.sessions.lock().await.is_empty());
    }

    #[tokio::test]
    async fn stale_connect_ticket_is_rejected() {
        let (b, _listener) = backend_with_silent_server().await;
        let old = b.begin_connecting("a");
        let new = b.begin_connecting("a");
        assert!(!b.finish_connecting("a", &old));
        assert!(b.finish_connecting("a", &new));
        let closed = b.begin_connecting("a");
        b.cancel_connecting(Some("a"));
        assert!(!b.finish_connecting("a", &closed));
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
            for status in *b"TEI" {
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
}
