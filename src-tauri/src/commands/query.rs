use tauri::State;

use std::sync::Arc;

use crate::db::types::{effective_max_rows, DbError, EndTransactionResult, ExplainResult, MultiQueryResult, TxStatus};
use crate::db::DatabaseBackend;
use crate::state::AppState;

async fn backend(state: &AppState, connection_id: &str) -> Result<Arc<dyn DatabaseBackend>, DbError> {
    state
        .connections
        .lock()
        .await
        .get(connection_id)
        .cloned()
        .ok_or_else(|| DbError::from(format!("No connection found with id: {}", connection_id)))
}

#[tauri::command]
pub async fn execute_query(
    connection_id: String,
    query_id: String,
    sql: String,
    database: Option<String>,
    max_rows: Option<u32>,
    state: State<'_, AppState>,
) -> Result<MultiQueryResult, DbError> {
    let backend = backend(&state, &connection_id).await?;

    backend
        .execute_query(&query_id, &sql, database.as_deref(), effective_max_rows(max_rows))
        .await
}

#[tauri::command]
pub async fn cancel_query(
    connection_id: String,
    query_id: String,
    state: State<'_, AppState>,
) -> Result<(), DbError> {
    let backend = backend(&state, &connection_id).await?;

    backend.cancel_query(&query_id).await
}

#[tauri::command]
pub async fn explain_query(
    connection_id: String,
    sql: String,
    database: Option<String>,
    state: State<'_, AppState>,
) -> Result<ExplainResult, DbError> {
    let backend = backend(&state, &connection_id).await?;

    backend.explain_query(&sql, database.as_deref()).await
}

#[tauri::command]
pub async fn close_query_session(
    connection_id: String,
    query_id: String,
    state: State<'_, AppState>,
) -> Result<(), DbError> {
    let backend = state.connections.lock().await.get(&connection_id).cloned();
    if let Some(backend) = backend {
        backend.close_session(&query_id).await;
    }
    Ok(())
}

/// COMMIT / ROLLBACK otwartej transakcji w sesji karty. Zwraca stan transakcji po operacji.
#[tauri::command]
pub async fn end_transaction(
    connection_id: String,
    query_id: String,
    commit: bool,
    state: State<'_, AppState>,
) -> Result<EndTransactionResult, DbError> {
    backend(&state, &connection_id).await?.end_transaction(&query_id, commit).await
}

/// Biezacy stan transakcji sesji karty (np. po bledzie polaczenia w `execute_query`).
/// Brak polaczenia albo sesji = `idle`, `null` = nie udalo sie ustalic.
#[tauri::command]
pub async fn get_transaction_status(
    connection_id: String,
    query_id: String,
    state: State<'_, AppState>,
) -> Result<Option<TxStatus>, DbError> {
    let backend = state.connections.lock().await.get(&connection_id).cloned();
    Ok(match backend {
        Some(backend) => backend.transaction_status(&query_id).await,
        None => Some(TxStatus::Idle),
    })
}
