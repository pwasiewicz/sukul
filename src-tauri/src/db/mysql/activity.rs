//! Monitor aktywnosci MySQL/MariaDB: `information_schema.PROCESSLIST` + transakcje InnoDB,
//! blokady wg odmiany serwera (MySQL 8: performance_schema, starsze i MariaDB: I_S).
//! Bez uprawnienia PROCESS serwer pokazuje tylko watki wlasnego konta, a tabel InnoDB
//! nie da sie czytac - wtedy migawka bez transakcji i blokad, z uwaga.

use std::collections::HashMap;

use mysql_async::prelude::*;
use mysql_async::{Conn, Row};

use super::details::{opt, opt_num};
use super::{map_mysql_error, MysqlBackend};
use crate::db::activity::{
    non_empty, own_monitor_error, query_text, ActivitySnapshot, EndSessionMode, ServerSession, SessionOrigin,
    SessionRef, SessionState, MAX_QUERY_CHARS,
};
use crate::db::types::DbError;

fn sessions_sql(with_trx: bool) -> String {
    let (trx_col, trx_join) = if with_trx {
        (
            "TIMESTAMPDIFF(MICROSECOND, t.trx_started, NOW(6)) DIV 1000",
            "LEFT JOIN information_schema.INNODB_TRX t ON t.trx_mysql_thread_id = p.ID",
        )
    } else {
        ("NULL", "")
    };
    format!(
        "SELECT p.ID, p.USER, p.HOST, p.DB, p.COMMAND, p.TIME, p.STATE, LEFT(p.INFO, {MAX_QUERY_CHARS}), {trx_col} \
         FROM information_schema.PROCESSLIST p {trx_join} ORDER BY p.ID"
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

/// MySQL 8/9 (MariaDB numeruje od 10, MySQL 5.7 nie ma `data_lock_waits`).
fn has_performance_schema_locks(conn: &Conn) -> bool {
    matches!(conn.server_version().0, 8 | 9)
}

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
    Some(ServerSession {
        id,
        started: None,
        origin: SessionOrigin::Other,
        state,
        state_label: command,
        user,
        database: non_empty(opt(r, 3)),
        client: non_empty(opt(r, 2)),
        application: None,
        wait,
        blocked_by: Vec::new(),
        query: query_text(opt(r, 7)),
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

impl MysqlBackend {
    /// Id polaczen kart edytora (wolne sesje i zapytania w toku).
    async fn tab_connection_ids(&self) -> Vec<i64> {
        let mut ids: Vec<i64> = Vec::new();
        for slot in self.sessions.lock().await.values() {
            if let Ok(conn) = slot.try_lock() {
                ids.extend(conn.as_ref().map(|c| c.id() as i64));
            }
        }
        ids.extend(self.running_connection_ids.lock().await.values().map(|&id| id as i64));
        ids
    }

    pub(super) async fn activity_snapshot(&self) -> Result<ActivitySnapshot, DbError> {
        let mut conn = self.pool.get_conn().await.map_err(map_mysql_error)?;
        let own_id = conn.id() as i64;
        let mut notes = Vec::new();

        let (rows, with_trx): (Vec<Row>, bool) = match conn.query(sessions_sql(true)).await {
            Ok(rows) => (rows, true),
            Err(e) if is_access_denied(&e) => {
                notes.push(
                    "Without the PROCESS privilege only this account's sessions are shown, without transactions and locks."
                        .to_string(),
                );
                (conn.query(sessions_sql(false)).await.map_err(map_mysql_error)?, false)
            }
            Err(e) => return Err(map_mysql_error(e)),
        };

        let mut blocked_by: HashMap<i64, Vec<i64>> = HashMap::new();
        if with_trx {
            let sql = if has_performance_schema_locks(&conn) { LOCK_WAITS_MYSQL8 } else { LOCK_WAITS_INNODB };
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

        let tabs = self.tab_connection_ids().await;
        let sessions = rows
            .iter()
            .filter_map(to_session)
            .map(|mut s| {
                s.origin = if s.id == own_id {
                    SessionOrigin::Monitor
                } else if tabs.contains(&s.id) {
                    SessionOrigin::Tab
                } else {
                    SessionOrigin::Other
                };
                if let Some(mut b) = blocked_by.remove(&s.id) {
                    b.sort_unstable();
                    s.blocked_by = b;
                }
                s
            })
            .collect();
        Ok(ActivitySnapshot { sessions, notes, can_cancel_query: true })
    }

    /// `KILL QUERY` / `KILL` na polaczeniu z puli. Id polaczen MySQL rosna (nie wracaja
    /// szybko do uzycia) - bez dodatkowej weryfikacji, jak w kliencie mysql.
    pub(super) async fn end_session_impl(&self, target: &SessionRef, mode: EndSessionMode) -> Result<(), DbError> {
        let id = u64::try_from(target.id).map_err(|_| DbError::from(format!("Invalid session id {}", target.id)))?;
        let mut conn = self.pool.get_conn().await.map_err(map_mysql_error)?;
        if conn.id() as u64 == id {
            return Err(own_monitor_error());
        }
        let sql = match mode {
            EndSessionMode::CancelQuery => format!("KILL QUERY {id}"),
            EndSessionMode::Terminate => format!("KILL {id}"),
        };
        conn.query_drop(sql).await.map_err(|e| match &e {
            // 1094: Unknown thread id
            mysql_async::Error::Server(s) if s.code == 1094 => crate::db::activity::ended_error(target.id),
            _ => map_mysql_error(e),
        })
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
    fn trx_join_only_with_privilege() {
        assert!(sessions_sql(true).contains("INNODB_TRX"));
        assert!(!sessions_sql(false).contains("INNODB_TRX"));
    }
}
