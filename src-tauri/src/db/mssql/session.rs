//! Sesja karty: dedykowane polaczenie i stan jej transakcji.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tiberius::Row;
use tokio::sync::Mutex;

use super::messages::{is_connection_error, map_tiberius_error};
use super::{MssqlBackend, MssqlClient};
use crate::db::types::{DbError, EndTransactionResult, TxStatus};

/// Polaczenie jednej karty edytora (`USE`, `SET`, #temp i transakcje zostaja w karcie).
pub(super) struct SessionConn {
    pub(super) client: MssqlClient,
    pub(super) spid: Option<i16>,
}

#[derive(Default)]
pub(super) struct Session {
    pub(super) conn: Mutex<Option<SessionConn>>,
    /// Ustawiane po KILL albo zerwanym polaczeniu - nastepne zapytanie laczy od nowa.
    pub(super) needs_reconnect: AtomicBool,
}

impl MssqlBackend {
    pub(super) async fn session(&self, query_id: &str) -> Arc<Session> {
        self.sessions
            .lock()
            .await
            .entry(query_id.to_string())
            .or_default()
            .clone()
    }

    pub(super) async fn end_tab_transaction(&self, query_id: &str, commit: bool) -> Result<EndTransactionResult, DbError> {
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

    pub(super) async fn tab_transaction_status(&self, query_id: &str) -> Option<TxStatus> {
        let session = self.sessions.lock().await.get(query_id).cloned();
        let Some(session) = session else { return Some(TxStatus::Idle) };
        let mut slot = session.conn.lock().await;
        if session.needs_reconnect.load(Ordering::Relaxed) {
            return Some(TxStatus::Idle);
        }
        let Some(conn) = slot.as_mut() else { return Some(TxStatus::Idle) };
        session_tx_status(&session, &mut conn.client).await
    }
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
pub(super) async fn session_tx_status(session: &Session, client: &mut MssqlClient) -> Option<TxStatus> {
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
