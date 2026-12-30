//! Bledy i komunikaty serwera PostgreSQL → `DbError` / wiersze Messages.

use crate::db::types::{DbError, MessageKind, QueryMessage};

pub(super) fn map_pool_error(e: deadpool_postgres::PoolError) -> DbError {
    DbError {
        message: format!("Connection pool error: {}", error_chain(&e)),
        code: None,
    }
}

/// `Display` bledu + jego przyczyny ("error performing TLS handshake: certificate verify failed ...").
pub(super) fn error_chain(e: &dyn std::error::Error) -> String {
    let mut msg = e.to_string();
    let mut source = e.source();
    while let Some(cause) = source {
        let text = cause.to_string();
        if !msg.contains(&text) {
            msg.push_str(": ");
            msg.push_str(&text);
        }
        source = cause.source();
    }
    msg
}

/// Dopisuje DETAIL/HINT/CONTEXT (o ile serwer je podal).
fn push_details(out: &mut String, db: &tokio_postgres::error::DbError) {
    for (label, value) in [("DETAIL", db.detail()), ("HINT", db.hint()), ("CONTEXT", db.where_())] {
        if let Some(value) = value {
            out.push_str(&format!("\n{}: {}", label, value));
        }
    }
}

pub(super) fn map_query_error(e: tokio_postgres::Error) -> DbError {
    if let Some(db_err) = e.as_db_error() {
        let code = db_err.code().code().to_string();
        let severity = db_err.severity();

        let mut msg = format!("{}: {} - {}", severity, code, db_err.message());

        push_details(&mut msg, db_err);
        if let Some(schema) = db_err.schema() {
            msg.push_str(&format!("\nSCHEMA: {}", schema));
        }
        if let Some(table) = db_err.table() {
            msg.push_str(&format!("\nTABLE: {}", table));
        }
        if let Some(column) = db_err.column() {
            msg.push_str(&format!("\nCOLUMN: {}", column));
        }
        if let Some(constraint) = db_err.constraint() {
            msg.push_str(&format!("\nCONSTRAINT: {}", constraint));
        }
        if let Some(pos) = db_err.position() {
            match pos {
                tokio_postgres::error::ErrorPosition::Original(p) => {
                    msg.push_str(&format!("\nPOSITION: {}", p));
                }
                tokio_postgres::error::ErrorPosition::Internal { position, query } => {
                    msg.push_str(&format!("\nINTERNAL POSITION: {} in query: {}", position, query));
                }
            }
        }

        DbError {
            message: msg,
            code: Some(code),
        }
    } else {
        DbError {
            message: error_chain(&e),
            code: e.code().map(|c| c.code().to_string()),
        }
    }
}

/// NOTICE/WARNING/ERROR → wiersz Messages: naglowek "NOTICE" / "ERROR 42P01", tekst z DETAIL/HINT/CONTEXT.
pub(super) fn pg_message(db: &tokio_postgres::error::DbError, kind: MessageKind, line: Option<u32>) -> QueryMessage {
    let code = db.code().code();
    let prefix = if code == "00000" {
        db.severity().to_string()
    } else {
        format!("{} {}", db.severity(), code)
    };
    let mut text = db.message().to_string();
    push_details(&mut text, db);
    QueryMessage::new(kind, Some(prefix), text, line)
}
