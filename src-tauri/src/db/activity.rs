//! Monitor aktywnosci serwera: sesje, ich stan, blokady i konczenie sesji. Model wspolny dla
//! silnikow; zapytania w `db/<silnik>/activity.rs`. Bez polaczenia - tylko typy i reguly.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use super::types::DbError;

/// Najdluzszy pelny tekst zapytania (znaki), dociagany na zadanie (`session_query`).
pub const MAX_QUERY_CHARS: usize = 65_536;
/// Tekst zapytania w migawce: siatka pokazuje jedna linie, a pelny tekst potrzebny jest tylko
/// dla wybranej sesji - migawka co kilka sekund nie przenosi megabajtow wsadow ORM.
pub const LIST_QUERY_CHARS: usize = 2_048;

/// Kod bledu: sesji juz nie ma (albo jej id nalezy do nowej sesji) - cel i tak osiagniety.
pub const SESSION_ENDED: &str = "session_ended";
/// Kod bledu: proba zakonczenia polaczenia, przez ktore pyta sam monitor.
pub const OWN_CONNECTION: &str = "own_connection";

/// Znacznik tozsamosci sesji obok id - id wraca do uzycia (PG: PID systemu, MSSQL: SPID),
/// wiec konczenie sesji sprawdza id i znacznik w tym samym zapytaniu co sygnal/KILL.
/// Nieprzezroczysty, zalezny od silnika: PG `backend_start` w µs, MSSQL `login_time`,
/// MySQL `user@host` (id rosna - znacznik tylko pilnuje, ze to wciaz ten sam klient).
/// Pusty = serwer go nie pokazuje (brak uprawnien do szczegolow cudzej sesji).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct SessionStamp(String);

impl SessionStamp {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn is_known(&self) -> bool {
        !self.0.is_empty()
    }
}

/// Jedna migawka aktywnosci serwera.
#[derive(Debug, Clone, Serialize)]
pub struct ActivitySnapshot {
    pub sessions: Vec<ServerSession>,
    /// Ograniczenia widoku (brak uprawnien, niedostepne informacje o blokadach).
    pub notes: Vec<String>,
    /// Silnik umie przerwac samo zapytanie bez zamykania sesji (MSSQL - tylko KILL).
    pub can_cancel_query: bool,
}

/// Skad sesja.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionOrigin {
    Other,
    /// Polaczenie, przez ktore przyszla ta migawka.
    Monitor,
    /// Sesja karty edytora tej aplikacji.
    Tab,
    /// Inne polaczenie tej aplikacji (pula metadanych drzewa/podpowiedzi).
    App,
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
    pub stamp: SessionStamp,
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
    /// Biezace zapytanie (aktywna) albo ostatnie (bezczynna), najwyzej `LIST_QUERY_CHARS`.
    pub query: Option<String>,
    /// Tekst przyciety - pelny przez `session_query`.
    pub query_truncated: bool,
    /// Jak dlugo w biezacym stanie: aktywna - czas zapytania, bezczynna - czas bezczynnosci.
    pub state_ms: Option<i64>,
    pub transaction_ms: Option<i64>,
    pub connected_ms: Option<i64>,
    /// MSSQL: CPU (ms) i odczyty/zapisy stron sesji.
    pub cpu_ms: Option<i64>,
    pub reads: Option<i64>,
    pub writes: Option<i64>,
}

/// Sesja wskazana w oknie: id + znacznik z migawki.
#[derive(Debug, Clone, Deserialize)]
pub struct SessionRef {
    pub id: i64,
    pub stamp: SessionStamp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EndSessionMode {
    /// Przerywa biezace zapytanie, sesja zostaje (PG `pg_cancel_backend`, MySQL `KILL QUERY`).
    CancelQuery,
    /// Zamyka sesje; otwarta transakcja jest wycofywana.
    Terminate,
}

/// Skutek zakonczenia sesji dla tej aplikacji.
#[derive(Debug, Clone, Default, Serialize)]
pub struct EndSessionOutcome {
    /// Karty edytora, ktorych sesje to byla - ich stan transakcji trzeba odswiezyc.
    pub tabs: Vec<String>,
}

/// Pelny tekst zapytania sesji (`None` - sesja bez tekstu albo juz jej nie ma).
#[derive(Debug, Clone, Serialize)]
pub struct SessionQuery {
    pub text: Option<String>,
    pub truncated: bool,
}

pub fn ended_error(id: i64) -> DbError {
    DbError {
        message: format!("Session {} has already ended (or its id now belongs to a new session).", id),
        code: Some(SESSION_ENDED.to_string()),
    }
}

pub fn own_monitor_error() -> DbError {
    DbError {
        message: "This is the activity monitor's own connection.".to_string(),
        code: Some(OWN_CONNECTION.to_string()),
    }
}

/// Tekst zapytania: bez pustego, przyciety do `limit` znakow (+ czy przyciety). Zapytania
/// pobieraja `limit + 1` znakow, zeby bylo wiadomo, czy serwer mial wiecej.
pub fn query_text(text: Option<String>, limit: usize) -> (Option<String>, bool) {
    let Some(text) = text.filter(|t| !t.trim().is_empty()) else { return (None, false) };
    match text.char_indices().nth(limit) {
        Some((cut, _)) => (Some(text[..cut].to_string()), true),
        None => (Some(text), false),
    }
}

/// Pole tekstowe bez pustych wartosci.
pub fn non_empty(text: Option<String>) -> Option<String> {
    text.map(|t| t.trim().to_string()).filter(|t| !t.is_empty())
}

/// Sesje kart edytora: id sesji serwera → id karty.
pub type TabSessions = HashMap<i64, String>;

/// Pochodzenie sesji migawki: polaczenie monitora, karta, inne polaczenie aplikacji, obca.
pub fn classify_origins(sessions: &mut [ServerSession], own: Option<i64>, tabs: &TabSessions, app: &HashSet<i64>) {
    for s in sessions {
        s.origin = if Some(s.id) == own {
            SessionOrigin::Monitor
        } else if tabs.contains_key(&s.id) {
            SessionOrigin::Tab
        } else if app.contains(&s.id) {
            SessionOrigin::App
        } else {
            SessionOrigin::Other
        };
    }
}

/// Karty, ktorych dotyczy zakonczenie sesji `id`.
pub fn affected_tabs(tabs: &TabSessions, id: i64) -> EndSessionOutcome {
    EndSessionOutcome { tabs: tabs.get(&id).cloned().into_iter().collect() }
}

/// Polaczenia aplikacji poza kartami (pule metadanych, polaczenie monitora), rejestrowane przy
/// nawiazaniu. Znacznik nieznany przy rejestracji (MySQL, nieudany odczyt) jest uzupelniany
/// przy pierwszym zobaczeniu w migawce. Wpis znika, gdy sesji nie ma w migawce albo ma inny
/// znacznik (polaczenie zamkniete, id uzyte ponownie) - etykieta "app" nie trafi do obcej sesji.
#[derive(Debug, Default)]
pub struct AppConnections(std::sync::Mutex<HashMap<i64, Option<SessionStamp>>>);

impl AppConnections {
    pub fn register(&self, id: i64, stamp: Option<SessionStamp>) {
        let stamp = stamp.filter(SessionStamp::is_known);
        self.0.lock().unwrap_or_else(|e| e.into_inner()).insert(id, stamp);
    }

    /// Id sesji migawki nalezacych do aplikacji; porzadkuje rejestr wg migawki.
    pub fn reconcile(&self, sessions: &[ServerSession]) -> HashSet<i64> {
        let seen: HashMap<i64, &SessionStamp> = sessions.iter().map(|s| (s.id, &s.stamp)).collect();
        let mut map = self.0.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|id, stamp| match (seen.get(id), stamp.as_ref()) {
            (None, _) => false,
            (Some(now), Some(known)) => *now == known,
            (Some(now), None) => {
                if now.is_known() {
                    *stamp = Some((*now).clone());
                }
                true
            }
        });
        map.keys().copied().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(id: i64, stamp: &str) -> ServerSession {
        ServerSession {
            id,
            stamp: SessionStamp::new(stamp),
            origin: SessionOrigin::Other,
            state: SessionState::Idle,
            state_label: String::new(),
            user: None,
            database: None,
            client: None,
            application: None,
            wait: None,
            blocked_by: Vec::new(),
            query: None,
            query_truncated: false,
            state_ms: None,
            transaction_ms: None,
            connected_ms: None,
            cpu_ms: None,
            reads: None,
            writes: None,
        }
    }

    #[test]
    fn query_text_trims_empty_and_long() {
        assert_eq!(query_text(Some("  \n".into()), 10), (None, false));
        assert_eq!(query_text(None, 10), (None, false));
        assert_eq!(query_text(Some("SELECT 1".into()), 10), (Some("SELECT 1".into()), false));
        let (cut, truncated) = query_text(Some("ż".repeat(15)), 10);
        assert_eq!(cut.unwrap().chars().count(), 10);
        assert!(truncated);
        // Dokladnie limit = nie przyciety
        assert_eq!(query_text(Some("ż".repeat(10)), 10).1, false);
    }

    #[test]
    fn non_empty_drops_blank() {
        assert_eq!(non_empty(Some("  ".into())), None);
        assert_eq!(non_empty(Some(" app ".into())).as_deref(), Some("app"));
    }

    #[test]
    fn origins_prefer_monitor_then_tab_then_app() {
        let mut sessions = vec![session(1, "a"), session(2, "b"), session(3, "c"), session(4, "d")];
        let tabs = TabSessions::from([(2, "tab-1".to_string())]);
        let app = HashSet::from([1, 3]);
        classify_origins(&mut sessions, Some(1), &tabs, &app);
        let origins: Vec<_> = sessions.iter().map(|s| s.origin).collect();
        assert_eq!(origins, [SessionOrigin::Monitor, SessionOrigin::Tab, SessionOrigin::App, SessionOrigin::Other]);
        assert_eq!(affected_tabs(&tabs, 2).tabs, ["tab-1"]);
        assert!(affected_tabs(&tabs, 3).tabs.is_empty());
    }

    #[test]
    fn app_connections_forget_closed_and_reused_ids() {
        let app = AppConnections::default();
        app.register(10, Some(SessionStamp::new("t1")));
        app.register(11, None);
        app.register(12, Some(SessionStamp::new("t3")));
        // 10: ta sama sesja, 11: znacznik z pierwszej migawki, 12: id uzyte przez nowa sesje
        let first = app.reconcile(&[session(10, "t1"), session(11, "x"), session(12, "other")]);
        assert_eq!(first, HashSet::from([10, 11]));
        // 11 pod innym znacznikiem = juz nie nasza; 10 zniknela
        let second = app.reconcile(&[session(11, "y")]);
        assert!(second.is_empty());
    }
}
