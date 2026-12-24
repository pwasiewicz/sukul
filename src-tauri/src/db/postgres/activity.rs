//! Monitor aktywnosci PostgreSQL: `pg_stat_activity` calego klastra (pula metadanych).
//! Blokady z `pg_blocking_pids` - tylko dla sesji czekajacych na blokade (funkcja bierze
//! blokady menedzera blokad, wiec nie wolamy jej dla kazdego procesu co odswiezenie).

use std::collections::HashSet;

use super::{map_pool_error, map_query_error, PostgresBackend};
use crate::db::activity::{
    affected_tabs, classify_origins, ended_error, non_empty, own_monitor_error, query_text, ActivitySnapshot,
    AppConnections, EndSessionMode, EndSessionOutcome, ServerSession, SessionOrigin, SessionQuery, SessionRef,
    SessionStamp, SessionState, TabSessions, LIST_QUERY_CHARS, MAX_QUERY_CHARS,
};
use crate::db::types::DbError;

/// Znacznik polaczenia: `backend_start` w mikrosekundach (niezalezny od DateStyle/TimeZone).
/// Cudza sesja bez pg_read_all_stats: NULL → pusty znacznik (porownanie dalej dziala - pusty
/// pasuje tylko do sesji, ktorej szczegolow nadal nie widac).
const STAMP: &str = "COALESCE((extract(epoch from a.backend_start) * 1000000)::bigint::text, '')";

fn ms_since(column: &str) -> String {
    format!("(extract(epoch from clock_timestamp() - a.{column}) * 1000)::bigint")
}

/// Sesje + (w kazdym wierszu) pid polaczenia monitora i to, czy konto widzi zapytania innych
/// (superuser albo pg_read_all_stats - rola od PG 10). Jedno zapytanie = jedna runda.
fn sessions_sql(version: i32) -> String {
    // backend_type od 10; wczesniej pg_stat_activity ma tylko procesy klientow
    let (backend_type, sees_all) = if version >= 100000 {
        (
            "a.backend_type",
            "(SELECT rolsuper FROM pg_roles WHERE rolname = current_user) OR pg_has_role('pg_read_all_stats', 'MEMBER')",
        )
    } else {
        ("'client backend'::text", "(SELECT rolsuper FROM pg_roles WHERE rolname = current_user)")
    };
    format!(
        "SELECT a.pid, {STAMP}, {backend_type}, a.usename::text, a.datname::text, \
           CASE WHEN a.client_addr IS NOT NULL THEN host(a.client_addr) || ':' || a.client_port \
                WHEN a.client_port = -1 THEN 'local socket' END, \
           a.application_name, a.state, \
           CASE WHEN a.wait_event IS NOT NULL THEN a.wait_event_type || ': ' || a.wait_event END, \
           CASE WHEN a.wait_event_type = 'Lock' THEN pg_blocking_pids(a.pid) END, \
           left(a.query, {}), {}, {}, {}, v.own, v.sees_all \
         FROM pg_stat_activity a \
         CROSS JOIN (SELECT pg_backend_pid() AS own, {sees_all} AS sees_all) v \
         ORDER BY a.pid",
        LIST_QUERY_CHARS + 1,
        ms_since("state_change"),
        ms_since("xact_start"),
        ms_since("backend_start"),
    )
}

fn session_state(state: Option<&str>, background: bool) -> SessionState {
    match state {
        Some("active") | Some("fastpath function call") => SessionState::Active,
        Some("idle") => SessionState::Idle,
        Some("idle in transaction") => SessionState::IdleInTransaction,
        Some("idle in transaction (aborted)") => SessionState::AbortedTransaction,
        _ if background => SessionState::Background,
        _ => SessionState::Other,
    }
}

fn to_session(r: &tokio_postgres::Row) -> ServerSession {
    let backend_type: Option<String> = r.get(2);
    let state_label: Option<String> = r.get(7);
    let background = backend_type.as_deref().is_some_and(|t| t != "client backend");
    let state = session_state(state_label.as_deref(), background);
    let blocked_by: Option<Vec<i32>> = r.get(9);
    let (query, query_truncated) = query_text(r.get(10), LIST_QUERY_CHARS);
    ServerSession {
        id: i64::from(r.get::<_, i32>(0)),
        stamp: SessionStamp::new(r.get::<_, String>(1)),
        origin: SessionOrigin::Other,
        state,
        // Proces tla bez stanu: jego rodzaj (autovacuum launcher, checkpointer...)
        state_label: state_label.or(if background { backend_type.clone() } else { None }).unwrap_or_default(),
        user: non_empty(r.get(3)),
        database: non_empty(r.get(4)),
        client: r.get(5),
        application: non_empty(r.get(6)).or(if background { backend_type } else { None }),
        wait: r.get(8),
        blocked_by: blocked_by.unwrap_or_default().into_iter().map(i64::from).collect(),
        query,
        query_truncated,
        state_ms: r.get(11),
        transaction_ms: r.get(12),
        connected_ms: r.get(13),
        cpu_ms: None,
        reads: None,
        writes: None,
    }
}

/// Nowe polaczenie puli do rejestru polaczen aplikacji (hook `post_create`). Znacznik odczytany
/// od razu - jedna runda na nowe polaczenie puli (rzadko); blad = znacznik z pierwszej migawki.
pub(super) async fn register_app_connection(client: &tokio_postgres::Client, app: &AppConnections) {
    let stamp = client
        .query_opt(&format!("SELECT {STAMP} FROM pg_stat_activity a WHERE a.pid = pg_backend_pid()"), &[])
        .await
        .ok()
        .flatten()
        .map(|row| SessionStamp::new(row.get::<_, String>(0)));
    app.register(i64::from(client.backend_pid()), stamp);
}

impl PostgresBackend {
    /// PID-y polaczen kart edytora → id karty.
    async fn tab_sessions(&self) -> TabSessions {
        self.sessions
            .lock()
            .await
            .iter()
            .filter(|(_, s)| !s.client.is_closed())
            .map(|(tab, s)| (i64::from(s.client.backend_pid()), tab.clone()))
            .collect()
    }

    pub(super) async fn activity_snapshot(&self) -> Result<ActivitySnapshot, DbError> {
        let client = self.pool.get().await.map_err(map_pool_error)?;
        let version = self.server_version(&client).await?;
        if version < 90600 {
            return Err(DbError::from("The activity monitor requires PostgreSQL 9.6 or later.".to_string()));
        }
        // Przygotowane raz na polaczenie puli - kolejne odswiezenia to jedna runda
        let statement = client.prepare_cached(&sessions_sql(version)).await.map_err(map_query_error)?;
        let rows = client.query(&statement, &[]).await.map_err(map_query_error)?;
        drop(client);

        let own_pid = rows.first().map(|r| i64::from(r.get::<_, i32>(14)));
        let sees_all = rows.first().and_then(|r| r.get::<_, Option<bool>>(15));
        let mut notes = Vec::new();
        if sees_all != Some(true) {
            notes.push(
                "Queries and details of other users' sessions are hidden: this needs superuser or the pg_read_all_stats role."
                    .to_string(),
            );
        }

        let mut sessions: Vec<ServerSession> = rows.iter().map(to_session).collect();
        let tabs = self.tab_sessions().await;
        let app: HashSet<i64> = self.app_connections.reconcile(&sessions);
        classify_origins(&mut sessions, own_pid, &tabs, &app);
        Ok(ActivitySnapshot { sessions, notes, can_cancel_query: true })
    }

    pub(super) async fn session_query_impl(&self, target: &SessionRef) -> Result<SessionQuery, DbError> {
        let pid = pid(target)?;
        let sql = format!(
            "SELECT left(a.query, {}) FROM pg_stat_activity a WHERE a.pid = $1 AND {STAMP} = $2",
            MAX_QUERY_CHARS + 1
        );
        let client = self.pool.get().await.map_err(map_pool_error)?;
        let row = client.query_opt(&sql, &[&pid, &target.stamp.as_str()]).await.map_err(map_query_error)?;
        let Some(row) = row else { return Err(ended_error(target.id)) };
        let (text, truncated) = query_text(row.get(0), MAX_QUERY_CHARS);
        Ok(SessionQuery { text, truncated })
    }

    /// Sygnal tylko, gdy pod tym PID-em jest wciaz ta sama sesja (ten sam `backend_start`) -
    /// sprawdzenie i sygnal w jednym zapytaniu.
    pub(super) async fn end_session_impl(
        &self,
        target: &SessionRef,
        mode: EndSessionMode,
    ) -> Result<EndSessionOutcome, DbError> {
        let pid = pid(target)?;
        let function = match mode {
            EndSessionMode::CancelQuery => "pg_cancel_backend",
            EndSessionMode::Terminate => "pg_terminate_backend",
        };
        let sql = format!(
            "SELECT a.pid = pg_backend_pid(), CASE WHEN a.pid <> pg_backend_pid() THEN {function}(a.pid) END \
             FROM pg_stat_activity a WHERE a.pid = $1 AND {STAMP} = $2"
        );
        let tabs = self.tab_sessions().await;
        let client = self.pool.get().await.map_err(map_pool_error)?;
        let row = client.query_opt(&sql, &[&pid, &target.stamp.as_str()]).await.map_err(map_query_error)?;
        let Some(row) = row else { return Err(ended_error(target.id)) };
        if row.get::<_, bool>(0) {
            return Err(own_monitor_error());
        }
        match row.get::<_, Option<bool>>(1) {
            Some(true) => Ok(affected_tabs(&tabs, target.id)),
            // false: proces zniknal miedzy odczytem a sygnalem albo to nie jest backend
            _ => Err(ended_error(target.id)),
        }
    }
}

fn pid(target: &SessionRef) -> Result<i32, DbError> {
    i32::try_from(target.id).map_err(|_| DbError::from(format!("Invalid process id {}", target.id)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn states() {
        assert_eq!(session_state(Some("active"), false), SessionState::Active);
        assert_eq!(session_state(Some("idle in transaction"), false), SessionState::IdleInTransaction);
        assert_eq!(session_state(Some("idle in transaction (aborted)"), false), SessionState::AbortedTransaction);
        assert_eq!(session_state(None, true), SessionState::Background);
        // Cudza sesja bez uprawnien: state NULL, ale to proces klienta
        assert_eq!(session_state(None, false), SessionState::Other);
    }

    #[test]
    fn version_dependent_columns() {
        assert!(sessions_sql(100000).contains("a.backend_type"));
        assert!(!sessions_sql(90600).contains("a.backend_type"));
        assert!(sessions_sql(100000).contains("pg_read_all_stats"));
        assert!(!sessions_sql(90600).contains("pg_read_all_stats"));
    }

    #[test]
    fn snapshot_reads_one_char_more_than_it_keeps() {
        assert!(sessions_sql(100000).contains(&format!("left(a.query, {})", LIST_QUERY_CHARS + 1)));
    }
}
