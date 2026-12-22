use tauri::{AppHandle, Emitter, State};

use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;

use crate::db::progress::{QueryProgress, RowSink, QUERY_PROGRESS_EVENT};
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
    run_id: u64,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<MultiQueryResult, DbError> {
    let backend = backend(&state, &connection_id).await?;

    let progress = Arc::new(QueryProgress::default());
    // Ticker konczy sie razem z komenda — takze przy panice silnika (Drop)
    let _ticker = AbortOnDrop(tauri::async_runtime::spawn(report_progress(
        app,
        query_id.clone(),
        run_id,
        progress.clone(),
    )));
    let sink = RowSink::new(effective_max_rows(max_rows), &progress);
    backend
        .execute_query(&query_id, &sql, database.as_deref(), &sink)
        .await
}

/// Przerywa task przy dropie.
struct AbortOnDrop(tauri::async_runtime::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[derive(Clone, Serialize)]
struct QueryProgressEvent {
    query_id: String,
    /// Uruchomienie nadane przez frontend — zdarzenie poprzedniego uruchomienia tej samej
    /// karty (spoznione albo rownolegly EXPLAIN) nie trafi do biezacego licznika
    run_id: u64,
    rows: u64,
}

/// Co `PROGRESS_INTERVAL` wysyla `QUERY_PROGRESS_EVENT` z liczba odebranych wierszy — tylko
/// gdy sie zmienila (zapytanie bez wierszy nie generuje zdarzen). Przerywane przez `abort()`.
async fn report_progress(app: AppHandle, query_id: String, run_id: u64, progress: Arc<QueryProgress>) {
    const PROGRESS_INTERVAL: Duration = Duration::from_millis(250);
    let mut sent = 0;
    loop {
        tokio::time::sleep(PROGRESS_INTERVAL).await;
        let rows = progress.rows();
        if rows != sent {
            sent = rows;
            let event = QueryProgressEvent { query_id: query_id.clone(), run_id, rows };
            let _ = app.emit(QUERY_PROGRESS_EVENT, event);
        }
    }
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
