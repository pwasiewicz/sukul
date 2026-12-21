//! Folder Security w drzewie i okno wlasciwosci konta/roli.

use std::sync::Arc;

use tauri::State;

use crate::db::security::{
    alter_statements, drop_statements, script_text, Principal, PrincipalEditor, PrincipalItem, PrincipalRef,
    ScriptOpts, SecurityFolder,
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

#[tauri::command]
pub async fn security_list(
    connection_id: String,
    folder: SecurityFolder,
    database: Option<String>,
    state: State<'_, AppState>,
) -> Result<Vec<PrincipalItem>, DbError> {
    backend(&state, &connection_id).await?.security_list(folder, database.as_deref()).await
}

#[tauri::command]
pub async fn security_load(
    connection_id: String,
    target: PrincipalRef,
    state: State<'_, AppState>,
) -> Result<PrincipalEditor, DbError> {
    backend(&state, &connection_id).await?.security_load(&target).await
}

/// Skrypt zmian (hasla zamaskowane) - podglad i "Script" do nowej karty.
#[tauri::command]
pub fn security_script(original: Option<Principal>, desired: Principal) -> Result<String, DbError> {
    Ok(script_text(&alter_statements(original.as_ref(), &desired, &ScriptOpts::script())?))
}

#[tauri::command]
pub async fn security_apply(
    connection_id: String,
    original: Option<Principal>,
    desired: Principal,
    state: State<'_, AppState>,
) -> Result<(), DbError> {
    backend(&state, &connection_id).await?.security_apply(original.as_ref(), &desired).await
}

#[tauri::command]
pub async fn security_drop(
    connection_id: String,
    target: PrincipalRef,
    state: State<'_, AppState>,
) -> Result<(), DbError> {
    backend(&state, &connection_id).await?.security_drop(&target).await
}

/// Script as CREATE (z aktualnego stanu serwera, haslo zamaskowane) albo DROP.
#[tauri::command]
pub async fn security_script_object(
    connection_id: String,
    target: PrincipalRef,
    action: String,
    state: State<'_, AppState>,
) -> Result<String, DbError> {
    let statements = match action.as_str() {
        "create" => {
            let editor = backend(&state, &connection_id).await?.security_load(&target).await?;
            alter_statements(None, &editor.principal, &ScriptOpts::script())?
        }
        "drop" => drop_statements(&target)?,
        other => return Err(DbError::from(format!("Unknown script action: {other}"))),
    };
    Ok(script_text(&statements))
}
