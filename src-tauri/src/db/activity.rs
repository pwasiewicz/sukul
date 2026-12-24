//! Monitor aktywnosci serwera: sesje, ich stan, blokady i konczenie sesji. Model wspolny dla
//! silnikow; zapytania w `db/<silnik>/activity.rs`. Bez polaczenia - tylko typy i reguly.

use serde::{Deserialize, Serialize};

use super::types::DbError;

/// Najdluzszy tekst zapytania w migawce (znaki) - wiecej tnie juz serwer.
pub const MAX_QUERY_CHARS: usize = 65_536;

/// Jedna migawka aktywnosci serwera.
#[derive(Debug, Clone, Serialize)]
pub struct ActivitySnapshot {
    pub sessions: Vec<ServerSession>,
    /// Ograniczenia widoku (brak uprawnien, niedostepne informacje o blokadach).
    pub notes: Vec<String>,
    /// Silnik umie przerwac samo zapytanie bez zamykania sesji (MSSQL - tylko KILL).
    pub can_cancel_query: bool,
}

/// Skad sesja: obca, polaczenie monitora (tej migawki) albo karta edytora tej aplikacji.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionOrigin {
    Other,
    Monitor,
    Tab,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionState {
    /// Wykonuje zapytanie (takze czeka na blokade/IO w trakcie zapytania).
    Active,
    Idle,
    /// Bezczynna z otwarta transakcja - trzyma blokady.
    IdleInTransaction,
    /// PG: transakcja po bledzie, czeka na ROLLBACK.
    AbortedTransaction,
    /// Proces serwera (autovacuum, checkpointer, watki tla).
    Background,
    Other,
}

#[derive(Debug, Clone, Serialize)]
pub struct ServerSession {
    /// PID (PG), SPID (MSSQL), id polaczenia (MySQL).
    pub id: i64,
    /// Chwila polaczenia jako znacznik silnika - id bywa uzywane ponownie (PG: PID systemu,
    /// MSSQL: SPID), wiec konczenie sesji sprawdza tez ten znacznik. MySQL: brak (id rosna).
    pub started: Option<String>,
    pub origin: SessionOrigin,
    pub state: SessionState,
    /// Stan tak, jak podaje go serwer (`idle in transaction`, `suspended`, `Query`...).
    pub state_label: String,
    pub user: Option<String>,
    pub database: Option<String>,
    /// Adres klienta (host:port albo nazwa hosta).
    pub client: Option<String>,
    pub application: Option<String>,
    /// Na co czeka (PG `Lock: transactionid`, MSSQL `LCK_M_X`, MySQL stan watku).
    pub wait: Option<String>,
    /// Sesje, na ktore czeka (blokady).
    pub blocked_by: Vec<i64>,
    /// Biezace zapytanie (aktywna) albo ostatnie (bezczynna).
    pub query: Option<String>,
    /// Jak dlugo w biezacym stanie: aktywna - czas zapytania, bezczynna - czas bezczynnosci.
    pub state_ms: Option<i64>,
    pub transaction_ms: Option<i64>,
    pub connected_ms: Option<i64>,
    /// MSSQL: CPU (ms) i odczyty/zapisy stron sesji.
    pub cpu_ms: Option<i64>,
    pub reads: Option<i64>,
    pub writes: Option<i64>,
}

/// Sesja wskazana w oknie: id + znacznik polaczenia z migawki.
#[derive(Debug, Clone, Deserialize)]
pub struct SessionRef {
    pub id: i64,
    pub started: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EndSessionMode {
    /// Przerywa biezace zapytanie, sesja zostaje (PG `pg_cancel_backend`, MySQL `KILL QUERY`).
    CancelQuery,
    /// Zamyka sesje; otwarta transakcja jest wycofywana.
    Terminate,
}

pub fn ended_error(id: i64) -> DbError {
    DbError::from(format!("Session {} has already ended (or its id now belongs to a new session).", id))
}

pub fn own_monitor_error() -> DbError {
    DbError::from("This is the activity monitor's own connection.".to_string())
}

/// Tekst zapytania do migawki: bez pustego, przyciety do `MAX_QUERY_CHARS` znakow.
pub fn query_text(text: Option<String>) -> Option<String> {
    let text = text?;
    if text.trim().is_empty() {
        return None;
    }
    Some(match text.char_indices().nth(MAX_QUERY_CHARS) {
        Some((cut, _)) => format!("{}…", &text[..cut]),
        None => text,
    })
}

/// Pole tekstowe bez pustych wartosci.
pub fn non_empty(text: Option<String>) -> Option<String> {
    text.map(|t| t.trim().to_string()).filter(|t| !t.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_text_trims_empty_and_long() {
        assert_eq!(query_text(Some("  \n".into())), None);
        assert_eq!(query_text(None), None);
        assert_eq!(query_text(Some("SELECT 1".into())).as_deref(), Some("SELECT 1"));
        let long = "ż".repeat(MAX_QUERY_CHARS + 5);
        let cut = query_text(Some(long)).unwrap();
        assert_eq!(cut.chars().count(), MAX_QUERY_CHARS + 1);
        assert!(cut.ends_with('…'));
    }

    #[test]
    fn non_empty_drops_blank() {
        assert_eq!(non_empty(Some("  ".into())), None);
        assert_eq!(non_empty(Some(" app ".into())).as_deref(), Some("app"));
    }
}
