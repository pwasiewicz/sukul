//! Komunikaty i bledy tiberius → wiersze Messages / `DbError`.

use crate::db::types::{rows_affected_text, DbError, MessageKind, QueryMessage};

/// Komunikat TDS → wiersz zakladki Messages w formacie SSMS. Linia tylko dla wsadu
/// (w procedurze liczona od poczatku jej tresci, nie mapuje sie na edytor).
pub(super) fn server_message(m: tiberius::ServerMessage) -> Option<QueryMessage> {
    use tiberius::ServerMessage as SM;
    let batch_line = |d: &tiberius::MessageDetails| {
        (d.procedure.is_empty() && d.line > 0).then_some(d.line)
    };
    match m {
        // 5701/5703: "Changed database context/language setting" — SSMS tez ich nie pokazuje
        SM::Info(d) if d.number == 5701 || d.number == 5703 => None,
        // PRINT, RAISERROR <= 10, STATISTICS IO/TIME, DBCC — sam tekst, jak w SSMS
        SM::Info(d) => {
            let line = batch_line(&d);
            Some(QueryMessage::new(MessageKind::Info, None, d.message, line))
        }
        SM::Error(d) => {
            let line = batch_line(&d);
            let mut prefix = format!("Msg {}, Level {}, State {}", d.number, d.class, d.state);
            if !d.procedure.is_empty() {
                prefix.push_str(&format!(", Procedure {}", d.procedure));
            }
            prefix.push_str(&format!(", Line {}", d.line));
            Some(QueryMessage::new(MessageKind::Error, Some(prefix), d.message, line))
        }
        SM::RowCount(n) => Some(QueryMessage::rows(rows_affected_text(n), None)),
    }
}

pub(super) fn map_tiberius_error(e: tiberius::error::Error) -> DbError {
    // Komunikat tiberius odsyla do API biblioteki (`Config::command_timeout`)
    if let tiberius::error::Error::Io { kind: std::io::ErrorKind::TimedOut, message } = &e {
        if message.contains("Config::command_timeout") {
            return DbError::from(
                "Command timed out: the server did not respond in time. For queries, the limit is \
                 Command timeout in the connection settings (empty or 0 = no limit)."
                    .to_string(),
            );
        }
    }
    DbError {
        message: format!("{}", e),
        code: None,
    }
}

pub(super) fn map_io_error(e: std::io::Error) -> DbError {
    DbError {
        message: format!("Connection error: {}", e),
        code: None,
    }
}

pub(super) fn is_connection_error(e: &tiberius::error::Error) -> bool {
    !matches!(e, tiberius::error::Error::Server(_))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn details(number: u32, class: u8, procedure: &str, line: u32) -> tiberius::MessageDetails {
        tiberius::MessageDetails {
            number,
            state: 1,
            class,
            message: "m".into(),
            server: "srv".into(),
            procedure: procedure.into(),
            line,
        }
    }

    #[test]
    fn server_messages_like_ssms() {
        use tiberius::ServerMessage as SM;
        let print = server_message(SM::Info(details(0, 0, "", 4))).unwrap();
        assert_eq!(print.kind, MessageKind::Info);
        assert_eq!(print.prefix, None);
        assert_eq!(print.line, Some(4));

        assert!(server_message(SM::Info(details(5701, 0, "", 1))).is_none());

        let err = server_message(SM::Error(details(208, 16, "", 3))).unwrap();
        assert_eq!(err.prefix.as_deref(), Some("Msg 208, Level 16, State 1, Line 3"));
        assert_eq!(err.line, Some(3));

        // Linia w procedurze nie mapuje sie na edytor
        let in_proc = server_message(SM::Error(details(50000, 16, "dbo.p", 7))).unwrap();
        assert_eq!(in_proc.prefix.as_deref(), Some("Msg 50000, Level 16, State 1, Procedure dbo.p, Line 7"));
        assert_eq!(in_proc.line, None);

        let rows = server_message(SM::RowCount(1)).unwrap();
        assert_eq!(rows.text, "(1 row affected)");
    }
}
