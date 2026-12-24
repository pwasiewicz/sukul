//! Monitor aktywnosci SQL Server: `sys.dm_exec_sessions` + zadania, polaczenia, transakcje
//! i tekst zapytania jednym wsadem. Wlasne polaczenie monitora (`MssqlBackend.monitor`) -
//! odswiezanie co kilka sekund nie czeka na drzewo (`meta`) ani nie otwiera TCP za kazdym razem.
//! KILL na osobnym, nowym polaczeniu - nie czeka na migawke w toku (przeciazony serwer).
//! Bez VIEW SERVER STATE serwer pokazuje tylko wlasna sesje.

use std::sync::atomic::Ordering;
use std::time::Duration;

use tiberius::Row;
use tokio::sync::MutexGuard;
use tokio::time::error::Elapsed;

use super::rows::result_sets;
use super::{is_connection_error, map_tiberius_error, MssqlBackend, MssqlClient};
use crate::db::activity::{
    affected_tabs, classify_origins, ended_error, non_empty, own_monitor_error, query_text, ActivitySnapshot,
    EndSessionMode, EndSessionOutcome, ServerSession, SessionOrigin, SessionQuery, SessionRef, SessionStamp,
    SessionState, TabSessions, LIST_QUERY_CHARS, MAX_QUERY_CHARS,
};
use crate::db::types::DbError;

/// Migawka albo KILL dluzej = polaczenie monitora do wymiany (np. zawieszony serwer).
const MONITOR_TIMEOUT: Duration = Duration::from_secs(20);

/// Znacznik polaczenia: `login_time` z milisekundami (SPID wraca do uzycia po rozlaczeniu).
const STAMP: &str = "CONVERT(varchar(23), s.login_time, 121)";

/// Milisekundy od `expr` do teraz; DATEDIFF(MILLISECOND) przepelnia int po ~24 dniach.
fn ms_since(expr: &str) -> String {
    format!(
        "CASE WHEN {expr} IS NULL THEN NULL \
              WHEN DATEDIFF(DAY, {expr}, GETDATE()) < 20 THEN CAST(DATEDIFF(MILLISECOND, {expr}, GETDATE()) AS bigint) \
              ELSE CAST(DATEDIFF(SECOND, {expr}, GETDATE()) AS bigint) * 1000 END"
    )
}

/// Biezaca instrukcja zadania (offsety w bajtach UTF-16) albo ostatni wsad bezczynnej sesji,
/// najwyzej `chars` znakow.
fn query_expr(chars: usize) -> String {
    format!(
        "LEFT(CASE WHEN r.sql_handle IS NOT NULL AND r.statement_start_offset IS NOT NULL \
                   THEN SUBSTRING(t.text, r.statement_start_offset / 2 + 1, \
                        CASE WHEN r.statement_end_offset IS NULL OR r.statement_end_offset = -1 THEN 2147483647 \
                             ELSE (r.statement_end_offset - r.statement_start_offset) / 2 + 1 END) \
                   ELSE t.text END, {chars})"
    )
}

/// Zrodla sesji: zwykle zlaczenia z DMV materializowanymi raz (pierwsze zadanie sesji przez
/// ROW_NUMBER - MARS ma ich kilka), nie skorelowane APPLY skanujace DMV dla kazdej sesji.
/// APPLY tylko dla tekstu (funkcja z argumentem).
const SESSIONS_FROM: &str = "\
    WITH r AS (SELECT rq.*, ROW_NUMBER() OVER (PARTITION BY rq.session_id ORDER BY rq.request_id) AS rn \
               FROM sys.dm_exec_requests rq), \
         tx AS (SELECT st.session_id, MIN(atx.transaction_begin_time) AS begin_time \
                FROM sys.dm_tran_session_transactions st \
                JOIN sys.dm_tran_active_transactions atx ON atx.transaction_id = st.transaction_id \
                GROUP BY st.session_id) \
    SELECT {columns} \
    FROM sys.dm_exec_sessions s \
    LEFT JOIN r ON r.session_id = s.session_id AND r.rn = 1 \
    LEFT JOIN sys.dm_exec_connections c ON c.session_id = s.session_id AND c.parent_connection_id IS NULL \
    LEFT JOIN tx ON tx.session_id = s.session_id \
    OUTER APPLY sys.dm_exec_sql_text(COALESCE(r.sql_handle, c.most_recent_sql_handle)) t";

fn snapshot_sql() -> String {
    let columns = format!(
        "CAST(s.session_id AS int), {STAMP}, s.is_user_process, s.login_name, \
         DB_NAME(COALESCE(r.database_id, s.database_id)), \
         COALESCE(NULLIF(s.host_name, ''), c.client_net_address), s.program_name, \
         COALESCE(r.status, s.status), r.command, \
         r.wait_type + ISNULL(N' · ' + NULLIF(r.wait_resource, ''), ''), \
         CAST(CASE WHEN r.blocking_session_id > 0 THEN r.blocking_session_id END AS int), \
         CAST(s.open_transaction_count AS int), {}, {}, {}, {}, \
         CAST(s.cpu_time AS bigint), CAST(s.logical_reads AS bigint), CAST(s.writes AS bigint)",
        query_expr(LIST_QUERY_CHARS + 1),
        ms_since("COALESCE(r.start_time, s.last_request_end_time)"),
        ms_since("tx.begin_time"),
        ms_since("s.login_time"),
    );
    format!(
        "SET NOCOUNT ON; \
         SELECT CAST(@@SPID AS int), CAST(ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW SERVER STATE'), 0) AS int); \
         {} ORDER BY s.session_id",
        SESSIONS_FROM.replace("{columns}", &columns)
    )
}

/// Pelny tekst jednej sesji (SPID + znacznik jako parametry).
fn session_query_sql() -> String {
    format!(
        "{} WHERE s.session_id = @P1 AND {STAMP} = @P2",
        SESSIONS_FROM.replace("{columns}", &query_expr(MAX_QUERY_CHARS + 1))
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
    let (query, query_truncated) = query_text(s(r, 12), LIST_QUERY_CHARS);
    Some(ServerSession {
        id: i64::from(id),
        stamp: SessionStamp::new(s(r, 1).unwrap_or_default()),
        origin: SessionOrigin::Other,
        state,
        state_label,
        user: non_empty(s(r, 3)),
        database: non_empty(s(r, 4)),
        client: non_empty(s(r, 5)),
        application: non_empty(s(r, 6)),
        wait: non_empty(s(r, 9)),
        blocked_by: r.try_get::<i32, _>(10).ok().flatten().map(i64::from).into_iter().collect(),
        query,
        query_truncated,
        state_ms: n(r, 13),
        transaction_ms: n(r, 14),
        connected_ms: n(r, 15),
        cpu_ms: n(r, 16),
        reads: n(r, 17),
        writes: n(r, 18),
    })
}

/// SPID i znacznik wlasnej sesji polaczenia (wlasna sesja widoczna bez VIEW SERVER STATE).
async fn identify(client: &mut MssqlClient) -> Option<(i64, SessionStamp)> {
    let sql = format!("SELECT CAST(s.session_id AS int), {STAMP} FROM sys.dm_exec_sessions s WHERE s.session_id = @@SPID");
    let row = client.query(sql.as_str(), &[]).await.ok()?.into_row().await.ok().flatten()?;
    Some((i64::from(row.try_get::<i32, _>(0).ok().flatten()?), SessionStamp::new(s(&row, 1)?)))
}

impl MssqlBackend {
    /// Nowe polaczenie aplikacji poza kartami (`meta`) do rejestru - etykieta "app" w monitorze.
    pub(super) async fn register_app_connection(&self, client: &mut MssqlClient) {
        if let Some((spid, stamp)) = identify(client).await {
            self.app_connections.register(spid, Some(stamp));
        }
    }

    /// Polaczenie monitora (nawiazywane przy pierwszym uzyciu i po zerwaniu).
    async fn monitor_client(&self) -> Result<MutexGuard<'_, Option<MssqlClient>>, DbError> {
        let mut slot = self.monitor.lock().await;
        if slot.is_none() {
            let mut client = self.quick_client().await?;
            *self.monitor_identity.lock().unwrap_or_else(|e| e.into_inner()) = identify(&mut client).await;
            *slot = Some(client);
        }
        Ok(slot)
    }

    pub(super) fn drop_monitor(&self, slot: &mut Option<MssqlClient>) {
        *slot = None;
        *self.monitor_identity.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    /// Wynik pracy na polaczeniu monitora; zerwane albo porzucone w polowie (timeout) - do wymiany.
    fn monitor_outcome<T>(
        &self,
        slot: &mut Option<MssqlClient>,
        result: Result<Result<T, tiberius::error::Error>, Elapsed>,
    ) -> Result<T, DbError> {
        match result {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(e)) => {
                if is_connection_error(&e) {
                    self.drop_monitor(slot);
                }
                Err(map_tiberius_error(e))
            }
            Err(_) => {
                self.drop_monitor(slot);
                Err(timeout_error())
            }
        }
    }

    /// SPID-y kart edytora (wolne sesje i zapytania w toku) → id karty.
    async fn tab_sessions(&self) -> TabSessions {
        let mut tabs = TabSessions::new();
        for (tab, session) in self.sessions.lock().await.iter() {
            if session.needs_reconnect.load(Ordering::Relaxed) {
                continue;
            }
            if let Ok(slot) = session.conn.try_lock() {
                if let Some(spid) = slot.as_ref().and_then(|c| c.spid) {
                    tabs.insert(i64::from(spid), tab.clone());
                }
            }
        }
        for (tab, running) in self.running_spids.lock().await.iter() {
            tabs.insert(i64::from(running.spid), tab.clone());
        }
        tabs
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
            self.monitor_outcome(&mut slot, result)?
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

        let mut sessions: Vec<ServerSession> = rows.iter().filter_map(to_session).collect();
        let tabs = self.tab_sessions().await;
        let app = self.app_connections.reconcile(&sessions);
        classify_origins(&mut sessions, own_spid, &tabs, &app);
        Ok(ActivitySnapshot { sessions, notes, can_cancel_query: false })
    }

    pub(super) async fn session_query_impl(&self, target: &SessionRef) -> Result<SessionQuery, DbError> {
        let spid = spid(target)?;
        let sql = session_query_sql();
        let text = {
            let mut slot = self.monitor_client().await?;
            let client = slot.as_mut().expect("monitor connection");
            let result = tokio::time::timeout(MONITOR_TIMEOUT, async {
                let row = client
                    .query(sql.as_str(), &[&i32::from(spid), &target.stamp.as_str()])
                    .await?
                    .into_row()
                    .await?;
                Ok(row.map(|r| s(&r, 0)))
            })
            .await;
            self.monitor_outcome(&mut slot, result)?
        };
        let Some(text) = text else { return Err(ended_error(target.id)) };
        let (text, truncated) = query_text(text, MAX_QUERY_CHARS);
        Ok(SessionQuery { text, truncated })
    }

    /// KILL tylko, gdy pod SPID-em jest wciaz ta sama sesja (ten sam `login_time`) -
    /// sprawdzenie i KILL w jednym wsadzie, na nowym polaczeniu (nie czeka na migawke w toku).
    /// Samego zapytania nie da sie przerwac (tiberius nie wysyla ATTENTION do cudzej sesji,
    /// KILL zamyka cala sesje).
    pub(super) async fn end_session_impl(
        &self,
        target: &SessionRef,
        mode: EndSessionMode,
    ) -> Result<EndSessionOutcome, DbError> {
        if mode == EndSessionMode::CancelQuery {
            return Err(DbError::from(
                "SQL Server can only end the whole session (KILL); cancelling just the query is not possible.".to_string(),
            ));
        }
        let spid = spid(target)?;
        let monitor = self.monitor_identity.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if monitor.is_some_and(|(id, stamp)| id == target.id && stamp == target.stamp) {
            return Err(own_monitor_error());
        }
        let sql = format!(
            "IF EXISTS (SELECT 1 FROM sys.dm_exec_sessions s WHERE s.session_id = {spid} AND {STAMP} = @P1) \
             BEGIN KILL {spid}; SELECT 1 END \
             ELSE SELECT 0"
        );
        let tabs = self.tab_sessions().await;
        let killed = tokio::time::timeout(MONITOR_TIMEOUT, async {
            let mut client = self.quick_client().await?;
            let rows = client
                .query(sql.as_str(), &[&target.stamp.as_str()])
                .await
                .map_err(map_tiberius_error)?
                .into_first_result()
                .await
                .map_err(map_tiberius_error)?;
            Ok::<_, DbError>(rows.first().and_then(|r| r.try_get::<i32, _>(0).ok().flatten()) == Some(1))
        })
        .await
        .map_err(|_| timeout_error())??;
        if !killed {
            return Err(ended_error(target.id));
        }
        // Karta tej aplikacji polaczy sie od nowa zamiast zglaszac zerwane polaczenie
        self.mark_sessions_for_reconnect(&[spid]).await;
        Ok(affected_tabs(&tabs, target.id))
    }
}

fn spid(target: &SessionRef) -> Result<i16, DbError> {
    i16::try_from(target.id)
        .ok()
        .filter(|&s| s > 0)
        .ok_or_else(|| DbError::from(format!("Invalid session id {}", target.id)))
}

fn timeout_error() -> DbError {
    DbError::from(format!("The server did not answer within {} s", MONITOR_TIMEOUT.as_secs()))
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

    #[test]
    fn snapshot_joins_dmvs_once_and_limits_text() {
        let sql = snapshot_sql();
        assert!(!sql.contains("{columns}"));
        // Tekst tylko przez APPLY; zadania/polaczenia/transakcje zlaczeniami
        assert_eq!(sql.matches("OUTER APPLY").count(), 1);
        assert!(sql.contains(&format!("ELSE t.text END, {})", LIST_QUERY_CHARS + 1)));
        let one = session_query_sql();
        assert!(one.contains(&format!("ELSE t.text END, {})", MAX_QUERY_CHARS + 1)));
        assert!(one.ends_with("= @P2"));
    }
}
