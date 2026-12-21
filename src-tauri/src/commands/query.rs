use tauri::State;

use crate::db::types::{effective_max_rows, DbError, ExplainResult, EndTransactionResult, MultiQueryResult};
use crate::state::AppState;

#[tauri::command]
pub async fn execute_query(
    connection_id: String,
    query_id: String,
    sql: String,
    database: Option<String>,
    max_rows: Option<u32>,
    state: State<'_, AppState>,
) -> Result<MultiQueryResult, DbError> {
    let backend = {
        let connections = state.connections.lock().await;
        connections
            .get(&connection_id)
            .cloned()
            .ok_or_else(|| DbError::from(format!("No connection found with id: {}", connection_id)))?
    };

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
    let backend = {
        let connections = state.connections.lock().await;
        connections
            .get(&connection_id)
            .cloned()
            .ok_or_else(|| DbError::from(format!("No connection found with id: {}", connection_id)))?
    };

    backend.cancel_query(&query_id).await
}

#[tauri::command]
pub async fn explain_query(
    connection_id: String,
    sql: String,
    database: Option<String>,
    state: State<'_, AppState>,
) -> Result<ExplainResult, DbError> {
    let backend = {
        let connections = state.connections.lock().await;
        connections
            .get(&connection_id)
            .cloned()
            .ok_or_else(|| DbError::from(format!("No connection found with id: {}", connection_id)))?
    };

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
    let backend = state
        .connections
        .lock()
        .await
        .get(&connection_id)
        .cloned()
        .ok_or_else(|| DbError::from(format!("No connection found with id: {}", connection_id)))?;
    backend.end_transaction(&query_id, commit).await
}
