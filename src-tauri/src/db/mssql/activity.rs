//! Monitor aktywnosci SQL Server: `sys.dm_exec_sessions` + zadania, polaczenia, transakcje
//! i tekst zapytania jednym wsadem. Wlasne polaczenie monitora (`MssqlBackend.monitor`) -
//! odswiezanie co kilka sekund nie czeka na drzewo (`meta`) ani nie otwiera TCP za kazdym razem.
//! Bez VIEW SERVER STATE serwer pokazuje tylko wlasna sesje.

use std::sync::atomic::Ordering;
use std::time::Duration;

use tiberius::Row;
use tokio::sync::MutexGuard;
use tokio::time::error::Elapsed;

use super::rows::result_sets;
use super::{is_connection_error, map_tiberius_error, MssqlBackend, MssqlClient};
use crate::db::activity::{
    ended_error, non_empty, own_monitor_error, query_text, ActivitySnapshot, EndSessionMode, ServerSession,
    SessionOrigin, SessionRef, SessionState, MAX_QUERY_CHARS,
};
use crate::db::types::DbError;

/// Migawka albo KILL dluzej = polaczenie monitora do wymiany (np. zawieszony serwer).
const MONITOR_TIMEOUT: Duration = Duration::from_secs(20);

/// Znacznik polaczenia: `login_time` z milisekundami (SPID wraca do uzycia po rozlaczeniu).
const STARTED: &str = "CONVERT(varchar(23), s.login_time, 121)";

/// Milisekundy od `expr` do teraz; DATEDIFF(MILLISECOND) przepelnia int po ~24 dniach.
fn ms_since(expr: &str) -> String {
    format!(
        "CASE WHEN {expr} IS NULL THEN NULL \
              WHEN DATEDIFF(DAY, {expr}, GETDATE()) < 20 THEN CAST(DATEDIFF(MILLISECOND, {expr}, GETDATE()) AS bigint) \
              ELSE CAST(DATEDIFF(SECOND, {expr}, GETDATE()) AS bigint) * 1000 END"
    )
}

fn snapshot_sql() -> String {
    format!(
        "SET NOCOUNT ON; \
         SELECT CAST(@@SPID AS int), CAST(ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW SERVER STATE'), 0) AS int); \
         SELECT CAST(s.session_id AS int), {STARTED}, s.is_user_process, s.login_name, \
           DB_NAME(COALESCE(r.database_id, s.database_id)), \
           COALESCE(NULLIF(s.host_name, ''), c.client_net_address), s.program_name, \
           COALESCE(r.status, s.status), r.command, \
           r.wait_type + ISNULL(N' · ' + NULLIF(r.wait_resource, ''), ''), \
           CAST(CASE WHEN r.blocking_session_id > 0 THEN r.blocking_session_id END AS int), \
           CAST(s.open_transaction_count AS int), \
           LEFT(CASE WHEN r.sql_handle IS NOT NULL AND r.statement_start_offset IS NOT NULL \
                     THEN SUBSTRING(t.text, r.statement_start_offset / 2 + 1, \
                          CASE WHEN r.statement_end_offset IS NULL OR r.statement_end_offset = -1 THEN 2147483647 \
                               ELSE (r.statement_end_offset - r.statement_start_offset) / 2 + 1 END) \
                     ELSE t.text END, {MAX_QUERY_CHARS}), \
           {}, {}, {}, \
           CAST(s.cpu_time AS bigint), CAST(s.logical_reads AS bigint), CAST(s.writes AS bigint) \
         FROM sys.dm_exec_sessions s \
         OUTER APPLY (SELECT TOP (1) * FROM sys.dm_exec_requests rq \
                      WHERE rq.session_id = s.session_id ORDER BY rq.request_id) r \
         OUTER APPLY (SELECT TOP (1) * FROM sys.dm_exec_connections cn \
                      WHERE cn.session_id = s.session_id AND cn.parent_connection_id IS NULL) c \
         OUTER APPLY (SELECT MIN(atx.transaction_begin_time) AS begin_time \
                      FROM sys.dm_tran_session_transactions st \
                      JOIN sys.dm_tran_active_transactions atx ON atx.transaction_id = st.transaction_id \
                      WHERE st.session_id = s.session_id) tx \
         OUTER APPLY sys.dm_exec_sql_text(COALESCE(r.sql_handle, c.most_recent_sql_handle)) t \
         ORDER BY s.session_id",
        ms_since("COALESCE(r.start_time, s.last_request_end_time)"),
        ms_since("tx.begin_time"),
        ms_since("s.login_time"),
    )
}

fn session_state(status: &str, user_process: bool, has_request: bool, open_transactions: i32) -> SessionState {
    match status {
        _ if !user_process || status == "background" => SessionState::Background,
        "running" | "runnable" | "suspended" | "pending" | "rollback" => SessionState::Active,
        "sleeping" | "dormant" if open_transactions > 0 => SessionState::IdleInTransaction,
        "sleeping" | "dormant" => SessionState::Idle,
        _ if has_request => SessionState::Active,
        _ => SessionState::Other,
    }
}

/// Wynik pracy na polaczeniu monitora; zerwane albo porzucone w polowie (timeout) - do wymiany.
fn monitor_outcome<T>(
    slot: &mut Option<MssqlClient>,
    result: Result<Result<T, tiberius::error::Error>, Elapsed>,
) -> Result<T, DbError> {
    match result {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(e)) => {
            if is_connection_error(&e) {
                *slot = None;
            }
            Err(map_tiberius_error(e))
        }
        Err(_) => {
            *slot = None;
            Err(DbError::from(format!("The server did not answer within {} s", MONITOR_TIMEOUT.as_secs())))
        }
    }
}

fn s(r: &Row, i: usize) -> Option<String> {
    r.try_get::<&str, _>(i).ok().flatten().map(str::to_string)
}

fn n(r: &Row, i: usize) -> Option<i64> {
    r.try_get::<i64, _>(i).ok().flatten()
}

fn to_session(r: &Row) -> Option<ServerSession> {
    let id = r.try_get::<i32, _>(0).ok().flatten()?;
    let user_process = r.try_get::<bool, _>(2).ok().flatten().unwrap_or(true);
    let status = s(r, 7).unwrap_or_default();
    let command = non_empty(s(r, 8));
    let open_transactions = r.try_get::<i32, _>(11).ok().flatten().unwrap_or(0);
    let state = session_state(&status, user_process, command.is_some(), open_transactions);
    let state_label = match (&command, state) {
        // Zadanie w toku: status zadania + polecenie ("suspended · UPDATE")
        (Some(cmd), SessionState::Active | SessionState::Background) => format!("{status} · {cmd}"),
        _ => status,
    };
    Some(ServerSession {
        id: i64::from(id),
        started: s(r, 1),
        origin: SessionOrigin::Other,
        state,
        state_label,
        user: non_empty(s(r, 3)),
        database: non_empty(s(r, 4)),
        client: non_empty(s(r, 5)),
        application: non_empty(s(r, 6)),
        wait: non_empty(s(r, 9)),
        blocked_by: r.try_get::<i32, _>(10).ok().flatten().map(i64::from).into_iter().collect(),
        query: query_text(s(r, 12)),
        state_ms: n(r, 13),
        transaction_ms: n(r, 14),
        connected_ms: n(r, 15),
        cpu_ms: n(r, 16),
        reads: n(r, 17),
        writes: n(r, 18),
    })
}

impl MssqlBackend {
    /// Polaczenie monitora (nawiazywane przy pierwszym uzyciu i po zerwaniu).
    async fn monitor_client(&self) -> Result<MutexGuard<'_, Option<MssqlClient>>, DbError> {
        let mut slot = self.monitor.lock().await;
        if slot.is_none() {
            *slot = Some(self.quick_client().await?);
        }
        Ok(slot)
    }

    /// SPID-y kart edytora (wolne sesje i zapytania w toku).
    async fn tab_spids(&self) -> Vec<i64> {
        let mut spids: Vec<i64> = Vec::new();
        for session in self.sessions.lock().await.values() {
            if session.needs_reconnect.load(Ordering::Relaxed) {
                continue;
            }
            if let Ok(slot) = session.conn.try_lock() {
                spids.extend(slot.as_ref().and_then(|c| c.spid).map(i64::from));
            }
        }
        spids.extend(self.running_spids.lock().await.values().map(|r| i64::from(r.spid)));
        spids
    }

    pub(super) async fn activity_snapshot(&self) -> Result<ActivitySnapshot, DbError> {
        let sql = snapshot_sql();
        let sets = {
            let mut slot = self.monitor_client().await?;
            let client = slot.as_mut().expect("monitor connection");
            let result = tokio::time::timeout(MONITOR_TIMEOUT, async {
                result_sets(client.query(sql.as_str(), &[]).await?).await
            })
            .await;
            monitor_outcome(&mut slot, result)?
        };
        let mut sets = sets.into_iter();
        let viewer = sets.next().unwrap_or_default();
        let rows = sets.next().unwrap_or_default();

        let own_spid = viewer.first().and_then(|r| r.try_get::<i32, _>(0).ok().flatten()).map(i64::from);
        let sees_all = viewer.first().and_then(|r| r.try_get::<i32, _>(1).ok().flatten()) == Some(1);
        let mut notes = Vec::new();
        if !sees_all {
            notes.push("Without the VIEW SERVER STATE permission the list may show only the monitor's own session.".to_string());
        }

        let tabs = self.tab_spids().await;
        let sessions = rows
            .iter()
            .filter_map(to_session)
            .map(|mut s| {
                s.origin = if Some(s.id) == own_spid {
                    SessionOrigin::Monitor
                } else if tabs.contains(&s.id) {
                    SessionOrigin::Tab
                } else {
                    SessionOrigin::Other
                };
                s
            })
            .collect();
        Ok(ActivitySnapshot { sessions, notes, can_cancel_query: false })
    }

    /// KILL tylko, gdy pod SPID-em jest wciaz ta sama sesja (ten sam `login_time`) -
    /// sprawdzenie i KILL w jednym wsadzie. Samego zapytania nie da sie przerwac (tiberius
    /// nie wysyla ATTENTION do cudzej sesji, KILL zamyka cala sesje).
    pub(super) async fn end_session_impl(&self, target: &SessionRef, mode: EndSessionMode) -> Result<(), DbError> {
        if mode == EndSessionMode::CancelQuery {
            return Err(DbError::from(
                "SQL Server can only end the whole session (KILL); cancelling just the query is not possible.".to_string(),
            ));
        }
        let spid = i16::try_from(target.id)
            .ok()
            .filter(|&s| s > 0)
            .ok_or_else(|| DbError::from(format!("Invalid session id {}", target.id)))?;
        let started = target
            .started
            .as_deref()
            .ok_or_else(|| DbError::from("Missing session login time - refresh the list.".to_string()))?;
        let sql = format!(
            "IF @@SPID = {spid} SELECT 2 \
             ELSE IF EXISTS (SELECT 1 FROM sys.dm_exec_sessions s WHERE s.session_id = {spid} AND {STARTED} = @P1) \
             BEGIN KILL {spid}; SELECT 1 END \
             ELSE SELECT 0"
        );
        let outcome = {
            let mut slot = self.monitor_client().await?;
            let client = slot.as_mut().expect("monitor connection");
            let result = tokio::time::timeout(MONITOR_TIMEOUT, async {
                let rows = client.query(sql.as_str(), &[&started]).await?.into_first_result().await?;
                Ok(rows.first().and_then(|r| r.try_get::<i32, _>(0).ok().flatten()).unwrap_or(0))
            })
            .await;
            monitor_outcome(&mut slot, result)?
        };
        match outcome {
            1 => {
                // Karta tej aplikacji polaczy sie od nowa zamiast zglaszac zerwane polaczenie
                self.mark_sessions_for_reconnect(&[spid]).await;
                Ok(())
            }
            2 => Err(own_monitor_error()),
            _ => Err(ended_error(target.id)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn states() {
        assert_eq!(session_state("sleeping", true, false, 0), SessionState::Idle);
        assert_eq!(session_state("sleeping", true, false, 2), SessionState::IdleInTransaction);
        assert_eq!(session_state("suspended", true, true, 1), SessionState::Active);
        assert_eq!(session_state("running", false, true, 0), SessionState::Background);
        assert_eq!(session_state("background", true, true, 0), SessionState::Background);
        assert_eq!(session_state("preconnect", true, false, 0), SessionState::Other);
    }

    #[test]
    fn durations_do_not_overflow_int() {
        let sql = ms_since("x");
        assert!(sql.contains("DATEDIFF(SECOND, x, GETDATE()) AS bigint) * 1000"));
    }
}
