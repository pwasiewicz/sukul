//! Monitor aktywnosci PostgreSQL: `pg_stat_activity` calego klastra (pula metadanych).
//! Blokady z `pg_blocking_pids` - tylko dla sesji czekajacych na blokade (funkcja bierze
//! blokady menedzera blokad, wiec nie wolamy jej dla kazdego procesu co odswiezenie).

use futures_util::future::try_join;

use super::{map_pool_error, map_query_error, PostgresBackend};
use crate::db::activity::{
    ended_error, non_empty, own_monitor_error, query_text, ActivitySnapshot, EndSessionMode, ServerSession,
    SessionOrigin, SessionRef, SessionState, MAX_QUERY_CHARS,
};
use crate::db::types::DbError;

/// Znacznik polaczenia: `backend_start` w mikrosekundach (niezalezny od DateStyle/TimeZone).
const STARTED: &str = "(extract(epoch from a.backend_start) * 1000000)::bigint::text";

fn ms_since(column: &str) -> String {
    format!("(extract(epoch from clock_timestamp() - a.{column}) * 1000)::bigint")
}

fn sessions_sql(version: i32) -> String {
    // backend_type od 10; wczesniej pg_stat_activity ma tylko procesy klientow
    let backend_type = if version >= 100000 { "a.backend_type" } else { "'client backend'" };
    format!(
        "SELECT a.pid, {STARTED}, {backend_type}, a.usename::text, a.datname::text, \
           CASE WHEN a.client_addr IS NOT NULL THEN host(a.client_addr) || ':' || a.client_port \
                WHEN a.client_port = -1 THEN 'local socket' END, \
           a.application_name, a.state, \
           CASE WHEN a.wait_event IS NOT NULL THEN a.wait_event_type || ': ' || a.wait_event END, \
           CASE WHEN a.wait_event_type = 'Lock' THEN pg_blocking_pids(a.pid) END, \
           left(a.query, {MAX_QUERY_CHARS}), {}, {}, {} \
         FROM pg_stat_activity a ORDER BY a.pid",
        ms_since("state_change"),
        ms_since("xact_start"),
        ms_since("backend_start"),
    )
}

/// Pid polaczenia monitora i to, czy konto widzi zapytania innych (superuser albo
/// pg_read_all_stats - rola od PG 10).
fn viewer_sql(version: i32) -> &'static str {
    if version >= 100000 {
        "SELECT pg_backend_pid(), \
           (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) OR pg_has_role('pg_read_all_stats', 'MEMBER')"
    } else {
        "SELECT pg_backend_pid(), (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)"
    }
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
    ServerSession {
        id: i64::from(r.get::<_, i32>(0)),
        started: r.get(1),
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
        query: query_text(r.get(10)),
        state_ms: r.get(11),
        transaction_ms: r.get(12),
        connected_ms: r.get(13),
        cpu_ms: None,
        reads: None,
        writes: None,
    }
}

impl PostgresBackend {
    /// PID-y polaczen kart edytora.
    async fn tab_pids(&self) -> Vec<i64> {
        self.sessions
            .lock()
            .await
            .values()
            .filter(|s| !s.client.is_closed())
            .map(|s| i64::from(s.client.backend_pid()))
            .collect()
    }

    pub(super) async fn activity_snapshot(&self) -> Result<ActivitySnapshot, DbError> {
        let client = self.pool.get().await.map_err(map_pool_error)?;
        let version = self.server_version(&client).await?;
        if version < 90600 {
            return Err(DbError::from("The activity monitor requires PostgreSQL 9.6 or later.".to_string()));
        }
        let sql = sessions_sql(version);
        let (rows, viewer) = try_join(client.query(&sql, &[]), client.query_one(viewer_sql(version), &[]))
            .await
            .map_err(map_query_error)?;
        drop(client);

        let own_pid = i64::from(viewer.get::<_, i32>(0));
        let sees_all: Option<bool> = viewer.get(1);
        let mut notes = Vec::new();
        if sees_all != Some(true) {
            notes.push(
                "Queries and details of other users' sessions are hidden: this needs superuser or the pg_read_all_stats role."
                    .to_string(),
            );
        }

        let tabs = self.tab_pids().await;
        let sessions = rows
            .iter()
            .map(to_session)
            .map(|mut s| {
                s.origin = if s.id == own_pid {
                    SessionOrigin::Monitor
                } else if tabs.contains(&s.id) {
                    SessionOrigin::Tab
                } else {
                    SessionOrigin::Other
                };
                s
            })
            .collect();
        Ok(ActivitySnapshot { sessions, notes, can_cancel_query: true })
    }

    /// Sygnal tylko, gdy pod tym PID-em jest wciaz ta sama sesja (ten sam `backend_start`) -
    /// sprawdzenie i sygnal w jednym zapytaniu.
    pub(super) async fn end_session_impl(&self, target: &SessionRef, mode: EndSessionMode) -> Result<(), DbError> {
        let pid = i32::try_from(target.id).map_err(|_| DbError::from(format!("Invalid process id {}", target.id)))?;
        let started = target
            .started
            .as_deref()
            .ok_or_else(|| DbError::from("Missing session start time - refresh the list.".to_string()))?;
        let function = match mode {
            EndSessionMode::CancelQuery => "pg_cancel_backend",
            EndSessionMode::Terminate => "pg_terminate_backend",
        };
        let sql = format!(
            "SELECT a.pid = pg_backend_pid(), CASE WHEN a.pid <> pg_backend_pid() THEN {function}(a.pid) END \
             FROM pg_stat_activity a WHERE a.pid = $1 AND {STARTED} = $2"
        );
        let client = self.pool.get().await.map_err(map_pool_error)?;
        let row = client.query_opt(&sql, &[&pid, &started]).await.map_err(map_query_error)?;
        let Some(row) = row else { return Err(ended_error(target.id)) };
        if row.get::<_, bool>(0) {
            return Err(own_monitor_error());
        }
        match row.get::<_, Option<bool>>(1) {
            Some(true) => Ok(()),
            // false: proces zniknal miedzy odczytem a sygnalem albo to nie jest backend
            _ => Err(ended_error(target.id)),
        }
    }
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
    fn backend_type_only_from_pg10() {
        assert!(sessions_sql(100000).contains("a.backend_type"));
        assert!(!sessions_sql(90600).contains("a.backend_type"));
        assert!(viewer_sql(100000).contains("pg_read_all_stats"));
        assert!(!viewer_sql(90600).contains("pg_read_all_stats"));
    }
}
