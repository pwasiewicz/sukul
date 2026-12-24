//! Monitor aktywnosci serwera (PPM serwer w drzewie → Activity Monitor).

use tauri::State;

use crate::db::activity::{ActivitySnapshot, EndSessionMode, EndSessionOutcome, SessionQuery, SessionRef};
use crate::db::types::DbError;
use crate::state::AppState;

#[tauri::command]
pub async fn server_activity(connection_id: String, state: State<'_, AppState>) -> Result<ActivitySnapshot, DbError> {
    state.backend(&connection_id).await?.server_activity().await
}

/// Pelny tekst zapytania sesji (migawka niesie tylko poczatek).
#[tauri::command]
pub async fn session_query(
    connection_id: String,
    target: SessionRef,
    state: State<'_, AppState>,
) -> Result<SessionQuery, DbError> {
    state.backend(&connection_id).await?.session_query(&target).await
}

/// Przerywa zapytanie albo zamyka sesje `target` (wskazana z migawki: id + znacznik).
#[tauri::command]
pub async fn end_server_session(
    connection_id: String,
    target: SessionRef,
    mode: EndSessionMode,
    state: State<'_, AppState>,
) -> Result<EndSessionOutcome, DbError> {
    log::info!("Activity monitor: {:?} session {} on {}", mode, target.id, connection_id);
    state.backend(&connection_id).await?.end_session(&target, mode).await
}

/// Okno monitora zamkniete. Polaczenie juz rozlaczone = nie ma czego zwalniac.
#[tauri::command]
pub async fn close_server_activity(connection_id: String, state: State<'_, AppState>) -> Result<(), DbError> {
    if let Some(backend) = state.try_backend(&connection_id).await {
        backend.close_activity().await;
    }
    Ok(())
}
