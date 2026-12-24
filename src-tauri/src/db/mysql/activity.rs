//! Monitor aktywnosci MySQL/MariaDB: lista watkow + transakcje InnoDB, blokady wg odmiany
//! serwera (MySQL 8: performance_schema, starsze i MariaDB: I_S).
//! Lista watkow: MySQL od 8.0.22 z `performance_schema.processlist` - bez globalnego mutexu
//! listy watkow, ktory bierze `information_schema.PROCESSLIST` (odpytywane co kilka sekund
//! obciazaloby zajety serwer). I_S zostaje dla starszych, MariaDB i wylaczonego P_S.
//! Bez uprawnienia PROCESS serwer pokazuje tylko watki wlasnego konta, a tabel InnoDB
//! nie da sie czytac - wtedy migawka bez transakcji i blokad, z uwaga.

use std::collections::HashMap;

use mysql_async::prelude::*;
use mysql_async::Row;

use super::details::{opt, opt_num};
use super::server::ServerInfo;
use super::{map_mysql_error, MysqlBackend};
use crate::db::activity::{
    affected_tabs, classify_origins, ended_error, non_empty, own_monitor_error, query_text, ActivitySnapshot,
    EndSessionMode, EndSessionOutcome, ServerSession, SessionOrigin, SessionQuery, SessionRef, SessionStamp,
    SessionState, TabSessions, LIST_QUERY_CHARS, MAX_QUERY_CHARS,
};
use crate::db::types::DbError;

/// Znacznik sesji: `user@host` (host z portem klienta). Id polaczen MySQL rosna, wiec znacznik
/// tylko potwierdza, ze pod id jest wciaz ten sam klient.
const STAMP: &str = "CONCAT(IFNULL(p.USER, ''), '@', IFNULL(p.HOST, ''))";

/// Skad lista watkow i czy z transakcjami InnoDB (wymaga PROCESS).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Source {
    perf_schema: bool,
    with_trx: bool,
}

/// Zrodla do sprawdzenia, od najlepszego. Wynik zapamietany na polaczenie (`activity_source`),
/// wiec kolejne odswiezenia to jedno zapytanie.
fn candidate_sources(info: &ServerInfo) -> Vec<Source> {
    let mut out = Vec::with_capacity(4);
    if info.is_mysql_at_least(8, 0, 22) {
        out.push(Source { perf_schema: true, with_trx: true });
        out.push(Source { perf_schema: true, with_trx: false });
    }
    out.push(Source { perf_schema: false, with_trx: true });
    out.push(Source { perf_schema: false, with_trx: false });
    out
}

fn sessions_sql(source: Source) -> String {
    let table = if source.perf_schema { "performance_schema.processlist" } else { "information_schema.PROCESSLIST" };
    let (trx_col, trx_join) = if source.with_trx {
        (
            "TIMESTAMPDIFF(MICROSECOND, t.trx_started, NOW(6)) DIV 1000",
            "LEFT JOIN information_schema.INNODB_TRX t ON t.trx_mysql_thread_id = p.ID",
        )
    } else {
        ("NULL", "")
    };
    format!(
        "SELECT p.ID, p.USER, p.HOST, p.DB, p.COMMAND, p.TIME, p.STATE, LEFT(p.INFO, {}), {trx_col}, {STAMP} \
         FROM {table} p {trx_join} ORDER BY p.ID",
        LIST_QUERY_CHARS + 1
    )
}

/// Pary (czekajacy, blokujacy). MySQL 8: blokady wierszy z `data_lock_waits` i blokady
/// metadanych (DDL czekajacy na transakcje) z `metadata_locks`.
const LOCK_WAITS_MYSQL8: &str = "\
    SELECT r.PROCESSLIST_ID, b.PROCESSLIST_ID \
    FROM performance_schema.data_lock_waits w \
    JOIN performance_schema.threads r ON r.THREAD_ID = w.REQUESTING_THREAD_ID \
    JOIN performance_schema.threads b ON b.THREAD_ID = w.BLOCKING_THREAD_ID \
    UNION \
    SELECT r.PROCESSLIST_ID, b.PROCESSLIST_ID \
    FROM performance_schema.metadata_locks pw \
    JOIN performance_schema.metadata_locks pb \
      ON pb.OBJECT_TYPE = pw.OBJECT_TYPE AND pb.OBJECT_SCHEMA <=> pw.OBJECT_SCHEMA \
     AND pb.OBJECT_NAME <=> pw.OBJECT_NAME AND pb.LOCK_STATUS = 'GRANTED' \
     AND pb.OWNER_THREAD_ID <> pw.OWNER_THREAD_ID \
    JOIN performance_schema.threads r ON r.THREAD_ID = pw.OWNER_THREAD_ID \
    JOIN performance_schema.threads b ON b.THREAD_ID = pb.OWNER_THREAD_ID \
    WHERE pw.LOCK_STATUS = 'PENDING' AND pw.OBJECT_TYPE IN ('TABLE', 'SCHEMA') \
      AND r.PROCESSLIST_ID IS NOT NULL AND b.PROCESSLIST_ID IS NOT NULL";

/// MySQL 5.7 i MariaDB.
const LOCK_WAITS_INNODB: &str = "\
    SELECT r.trx_mysql_thread_id, b.trx_mysql_thread_id \
    FROM information_schema.INNODB_LOCK_WAITS w \
    JOIN information_schema.INNODB_TRX r ON r.trx_id = w.requesting_trx_id \
    JOIN information_schema.INNODB_TRX b ON b.trx_id = w.blocking_trx_id";

/// Watki serwera, nie klientow.
fn is_background(user: Option<&str>, command: &str) -> bool {
    matches!(user, Some("system user") | Some("event_scheduler"))
        || matches!(command, "Daemon" | "Binlog Dump" | "Binlog Dump GTID" | "Slave_IO" | "Slave_SQL" | "Slave_worker")
}

fn session_state(command: &str, background: bool, in_transaction: bool) -> SessionState {
    match command {
        _ if background => SessionState::Background,
        "Sleep" if in_transaction => SessionState::IdleInTransaction,
        "Sleep" => SessionState::Idle,
        "Query" | "Execute" | "Fetch" | "Prepare" | "Long Data" => SessionState::Active,
        _ => SessionState::Other,
    }
}

fn to_session(r: &Row) -> Option<ServerSession> {
    let id = opt_num(r, 0)?;
    let user = non_empty(opt(r, 1));
    let command = opt(r, 4).unwrap_or_default();
    let transaction_ms = opt_num(r, 8);
    let background = is_background(user.as_deref(), &command);
    let state = session_state(&command, background, transaction_ms.is_some());
    // Stan watku (np. "Waiting for table metadata lock") ma sens tylko w trakcie pracy
    let thread_state = non_empty(opt(r, 6));
    let wait = if command == "Sleep" { None } else { thread_state };
    let (query, query_truncated) = query_text(opt(r, 7), LIST_QUERY_CHARS);
    Some(ServerSession {
        id,
        stamp: SessionStamp::new(opt(r, 9).unwrap_or_default()),
        origin: SessionOrigin::Other,
        state,
        state_label: command,
        user,
        database: non_empty(opt(r, 3)),
        client: non_empty(opt(r, 2)),
        application: None,
        wait,
        blocked_by: Vec::new(),
        query,
        query_truncated,
        state_ms: opt_num(r, 5).map(|s| s * 1000),
        transaction_ms,
        connected_ms: None,
        cpu_ms: None,
        reads: None,
        writes: None,
    })
}

fn is_access_denied(e: &mysql_async::Error) -> bool {
    // 1227: brak uprawnienia (PROCESS), 1142/1143: SELECT na tabeli/kolumnie
    matches!(e, mysql_async::Error::Server(s) if matches!(s.code, 1227 | 1142 | 1143))
}

fn connection_id(target: &SessionRef) -> Result<u32, DbError> {
    u32::try_from(target.id).map_err(|_| DbError::from(format!("Invalid session id {}", target.id)))
}

impl MysqlBackend {
    /// Id polaczen kart edytora (wolne sesje i zapytania w toku) → id karty.
    async fn tab_sessions(&self) -> TabSessions {
        let mut tabs = TabSessions::new();
        for (tab, slot) in self.sessions.lock().await.iter() {
            if let Ok(conn) = slot.try_lock() {
                if let Some(c) = conn.as_ref() {
                    tabs.insert(i64::from(c.id()), tab.clone());
                }
            }
        }
        for (tab, &id) in self.running_connection_ids.lock().await.iter() {
            tabs.insert(i64::from(id), tab.clone());
        }
        tabs
    }

    pub(super) async fn activity_snapshot(&self) -> Result<ActivitySnapshot, DbError> {
        let mut conn = self.pool_conn().await.map_err(map_mysql_error)?;
        let own_id = i64::from(conn.id());
        let info = self.server_info(&mut conn).await?.clone();

        let cached = *self.activity_source.lock().unwrap_or_else(|e| e.into_inner());
        let mut found: Option<(Vec<Row>, Source)> = None;
        let mut last_error = None;
        for source in cached.into_iter().chain(candidate_sources(&info)) {
            match conn.query::<Row, _>(sessions_sql(source)).await {
                // Wylaczony performance_schema: tabela pusta (wlasnego watku tez nie ma)
                Ok(rows) if source.perf_schema && rows.is_empty() => continue,
                Ok(rows) => {
                    found = Some((rows, source));
                    break;
                }
                // P_S niedostepny (uprawnienia, wersja) albo brak PROCESS - nastepne zrodlo
                Err(e) if source.perf_schema || is_access_denied(&e) => last_error = Some(e),
                Err(e) => return Err(map_mysql_error(e)),
            }
        }
        let Some((rows, source)) = found else {
            return Err(last_error.map(map_mysql_error).unwrap_or_else(|| DbError::from("No process list".to_string())));
        };
        *self.activity_source.lock().unwrap_or_else(|e| e.into_inner()) = Some(source);

        let mut notes = Vec::new();
        if !source.with_trx {
            notes.push(
                "Without the PROCESS privilege only this account's sessions are shown, without transactions and locks."
                    .to_string(),
            );
        }

        let mut blocked_by: HashMap<i64, Vec<i64>> = HashMap::new();
        if source.with_trx {
            let sql = if info.is_mysql_at_least(8, 0, 0) { LOCK_WAITS_MYSQL8 } else { LOCK_WAITS_INNODB };
            match conn.query::<(Option<i64>, Option<i64>), _>(sql).await {
                Ok(pairs) => {
                    for (waiting, blocking) in pairs {
                        if let (Some(w), Some(b)) = (waiting, blocking) {
                            let list = blocked_by.entry(w).or_default();
                            if !list.contains(&b) {
                                list.push(b);
                            }
                        }
                    }
                }
                Err(e) => {
                    log::warn!("MySQL lock waits unavailable: {}", e);
                    notes.push(format!("Lock information is unavailable: {}", map_mysql_error(e).message));
                }
            }
        }
        drop(conn);

        let mut sessions: Vec<ServerSession> = rows.iter().filter_map(to_session).collect();
        for s in &mut sessions {
            if let Some(mut b) = blocked_by.remove(&s.id) {
                b.sort_unstable();
                s.blocked_by = b;
            }
        }
        let tabs = self.tab_sessions().await;
        let app = self.app_connections.reconcile(&sessions);
        classify_origins(&mut sessions, Some(own_id), &tabs, &app);
        Ok(ActivitySnapshot { sessions, notes, can_cancel_query: true })
    }

    pub(super) async fn session_query_impl(&self, target: &SessionRef) -> Result<SessionQuery, DbError> {
        let id = connection_id(target)?;
        let sql = format!(
            "SELECT LEFT(p.INFO, {}) FROM information_schema.PROCESSLIST p WHERE p.ID = ? AND {STAMP} = ?",
            MAX_QUERY_CHARS + 1
        );
        let mut conn = self.pool_conn().await.map_err(map_mysql_error)?;
        let row: Option<Row> =
            conn.exec_first(sql, (id, target.stamp.as_str())).await.map_err(map_mysql_error)?;
        let Some(row) = row else { return Err(ended_error(target.id)) };
        let (text, truncated) = query_text(opt(&row, 0), MAX_QUERY_CHARS);
        Ok(SessionQuery { text, truncated })
    }

    /// `KILL QUERY` / `KILL` na polaczeniu z puli, gdy pod id jest wciaz ten sam klient
    /// (`user@host`). MySQL nie ma IF poza procedura - sprawdzenie i KILL to dwie instrukcje,
    /// ale id polaczen rosna, wiec miedzy nimi nie trafia do nowej sesji.
    pub(super) async fn end_session_impl(
        &self,
        target: &SessionRef,
        mode: EndSessionMode,
    ) -> Result<EndSessionOutcome, DbError> {
        let id = connection_id(target)?;
        let tabs = self.tab_sessions().await;
        let mut conn = self.pool_conn().await.map_err(map_mysql_error)?;
        if conn.id() == id {
            return Err(own_monitor_error());
        }
        let same: Option<i64> = conn
            .exec_first(
                format!("SELECT COUNT(*) FROM information_schema.PROCESSLIST p WHERE p.ID = ? AND {STAMP} = ?"),
                (id, target.stamp.as_str()),
            )
            .await
            .map_err(map_mysql_error)?;
        if same != Some(1) {
            return Err(ended_error(target.id));
        }
        let sql = match mode {
            EndSessionMode::CancelQuery => format!("KILL QUERY {id}"),
            EndSessionMode::Terminate => format!("KILL {id}"),
        };
        conn.query_drop(sql).await.map_err(|e| match &e {
            // 1094: Unknown thread id
            mysql_async::Error::Server(s) if s.code == 1094 => ended_error(target.id),
            _ => map_mysql_error(e),
        })?;
        drop(conn);

        let outcome = affected_tabs(&tabs, target.id);
        if mode == EndSessionMode::Terminate {
            for tab in &outcome.tabs {
                self.forget_tab_connection(tab).await;
            }
        }
        Ok(outcome)
    }

    /// Zabite polaczenie karty: nastepne zapytanie wezmie nowe, zamiast zglosic zerwane.
    /// Zajete (zapytanie w toku) - samo dostanie blad polaczenia i zacznie od nowa.
    async fn forget_tab_connection(&self, tab: &str) {
        let Some(slot) = self.sessions.lock().await.get(tab).cloned() else { return };
        let Ok(mut conn) = slot.try_lock() else { return };
        if let Some(dead) = conn.take() {
            // Nie do puli: polaczenie jest juz zamkniete po stronie serwera
            tokio::spawn(async move {
                let _ = dead.disconnect().await;
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn states_from_command() {
        assert_eq!(session_state("Sleep", false, false), SessionState::Idle);
        assert_eq!(session_state("Sleep", false, true), SessionState::IdleInTransaction);
        assert_eq!(session_state("Query", false, false), SessionState::Active);
        assert_eq!(session_state("Daemon", true, false), SessionState::Background);
        assert_eq!(session_state("Connect", false, false), SessionState::Other);
    }

    #[test]
    fn background_threads() {
        assert!(is_background(Some("event_scheduler"), "Daemon"));
        assert!(is_background(Some("system user"), "Connect"));
        assert!(is_background(Some("repl"), "Binlog Dump GTID"));
        assert!(!is_background(Some("app"), "Query"));
    }

    #[test]
    fn sources_by_server() {
        let mysql8 = candidate_sources(&ServerInfo::parse("8.0.36"));
        assert_eq!(mysql8.len(), 4);
        assert!(mysql8[0].perf_schema && mysql8[0].with_trx);
        // MariaDB i starszy MySQL: tylko I_S
        assert!(candidate_sources(&ServerInfo::parse("10.11.6-MariaDB")).iter().all(|s| !s.perf_schema));
        assert!(candidate_sources(&ServerInfo::parse("8.0.21")).iter().all(|s| !s.perf_schema));
    }

    #[test]
    fn query_by_source() {
        let ps = sessions_sql(Source { perf_schema: true, with_trx: true });
        assert!(ps.contains("performance_schema.processlist") && ps.contains("INNODB_TRX"));
        let is = sessions_sql(Source { perf_schema: false, with_trx: false });
        assert!(is.contains("information_schema.PROCESSLIST") && !is.contains("INNODB_TRX"));
    }
}
