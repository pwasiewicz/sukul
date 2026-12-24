//! Monitor aktywnosci serwera (PPM serwer w drzewie → Activity Monitor).

use tauri::State;

use crate::db::activity::{ActivitySnapshot, EndSessionMode, SessionRef};
use crate::db::types::DbError;
use crate::state::AppState;

#[tauri::command]
pub async fn server_activity(connection_id: String, state: State<'_, AppState>) -> Result<ActivitySnapshot, DbError> {
    state.backend(&connection_id).await?.server_activity().await
}

/// Przerywa zapytanie albo zamyka sesje `target` (wskazana z migawki: id + znacznik polaczenia).
#[tauri::command]
pub async fn end_server_session(
    connection_id: String,
    target: SessionRef,
    mode: EndSessionMode,
    state: State<'_, AppState>,
) -> Result<(), DbError> {
    log::info!("Activity monitor: {:?} session {} on {}", mode, target.id, connection_id);
    state.backend(&connection_id).await?.end_session(&target, mode).await
}
