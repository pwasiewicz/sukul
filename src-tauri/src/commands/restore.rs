//! Restore bazy SQL Server z pliku .bak (okno "Restore database").

use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::db::mssql::{
    build_restore_sql, BackupFile, BackupSet, DirListing, MssqlBackend, RestoreOptions, RestoreServerInfo, TargetInfo,
};
use crate::db::types::DbError;
use crate::db::DatabaseBackend;
use crate::state::AppState;

async fn backend(state: &State<'_, AppState>, connection_id: &str) -> Result<Arc<dyn DatabaseBackend>, DbError> {
    let connections = state.connections.lock().await;
    connections
        .get(connection_id)
        .cloned()
        .ok_or_else(|| DbError::from(format!("No connection found: {}", connection_id)))
}

fn mssql(backend: &Arc<dyn DatabaseBackend>) -> Result<&MssqlBackend, DbError> {
    backend
        .as_mssql()
        .ok_or_else(|| DbError::from("Restore from .bak is only supported for SQL Server".to_string()))
}

#[tauri::command]
pub async fn restore_server_info(
    connection_id: String,
    state: State<'_, AppState>,
) -> Result<RestoreServerInfo, DbError> {
    let b = backend(&state, &connection_id).await?;
    mssql(&b)?.restore_server_info().await
}

#[tauri::command]
pub async fn restore_list_dir(
    connection_id: String,
    path: String,
    all_files: bool,
    state: State<'_, AppState>,
) -> Result<DirListing, DbError> {
    let b = backend(&state, &connection_id).await?;
    mssql(&b)?.restore_list_dir(&path, all_files).await
}

#[tauri::command]
pub async fn restore_read_headers(
    connection_id: String,
    backup_path: String,
    state: State<'_, AppState>,
) -> Result<Vec<BackupSet>, DbError> {
    let b = backend(&state, &connection_id).await?;
    mssql(&b)?.restore_read_headers(&backup_path).await
}

#[tauri::command]
pub async fn restore_read_files(
    connection_id: String,
    backup_path: String,
    position: i32,
    state: State<'_, AppState>,
) -> Result<Vec<BackupFile>, DbError> {
    let b = backend(&state, &connection_id).await?;
    mssql(&b)?.restore_read_files(&backup_path, position).await
}

#[tauri::command]
pub async fn restore_target_info(
    connection_id: String,
    database: String,
    state: State<'_, AppState>,
) -> Result<TargetInfo, DbError> {
    let b = backend(&state, &connection_id).await?;
    mssql(&b)?.restore_target_info(&database).await
}

#[tauri::command]
pub fn build_restore_script(options: RestoreOptions) -> String {
    build_restore_sql(&options)
}

#[derive(Clone, Serialize)]
struct RestoreProgressEvent {
    restore_id: String,
    percent: f64,
    eta_ms: Option<i64>,
}

/// Wykonuje restore. Postep jako zdarzenie `restore-progress`; przerwanie przez
/// `cancel_query(connection_id, restore_id)`.
#[tauri::command]
pub async fn restore_database(
    connection_id: String,
    restore_id: String,
    options: RestoreOptions,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), DbError> {
    let b = backend(&state, &connection_id).await?;
    let id = restore_id.clone();
    mssql(&b)?
        .restore_database(&restore_id, &options, move |p| {
            let _ = app.emit(
                "restore-progress",
                RestoreProgressEvent { restore_id: id.clone(), percent: p.percent, eta_ms: p.eta_ms },
            );
        })
        .await
}
