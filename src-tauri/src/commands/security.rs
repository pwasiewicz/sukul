//! Folder Security w drzewie i okno wlasciwosci konta/roli.

use std::sync::Arc;

use serde::Deserialize;
use tauri::State;

use crate::db::security::{
    alter_statements, drop_statements, script_text, PasswordChange, Principal, PrincipalEditor, PrincipalItem,
    MssqlUserType, PrincipalRef, ScriptOpts, Secret, SecurityFolder, Statement,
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
    state: State<'_, AppState>,
) -> Result<Vec<PrincipalItem>, DbError> {
    backend(&state, &connection_id).await?.security().list(&folder).await
}

#[tauri::command]
pub async fn security_load(
    connection_id: String,
    target: PrincipalRef,
    state: State<'_, AppState>,
) -> Result<PrincipalEditor, DbError> {
    backend(&state, &connection_id).await?.security().load(&target).await
}

/// Skrypt zmian - podglad i "Script" do nowej karty. Haslo nie przychodzi: `password_set`
/// = w skrypcie maska w miejscu hasla.
#[tauri::command]
pub fn security_script(original: Option<Principal>, desired: Principal, password_set: bool) -> Result<String, DbError> {
    let password = if password_set { PasswordChange::Masked } else { PasswordChange::Keep };
    Ok(script_text(&alter_statements(original.as_ref(), &desired, password, &ScriptOpts::default())?))
}

/// `original` - stan z okna (do wykrycia zmian w miedzyczasie); `password` - nowe haslo.
#[tauri::command]
pub async fn security_apply(
    connection_id: String,
    original: Option<Principal>,
    desired: Principal,
    password: Option<Secret>,
    state: State<'_, AppState>,
) -> Result<(), DbError> {
    backend(&state, &connection_id)
        .await?
        .security()
        .apply(original.as_ref(), &desired, password.as_ref())
        .await
}

#[tauri::command]
pub async fn security_drop(
    connection_id: String,
    target: PrincipalRef,
    state: State<'_, AppState>,
) -> Result<(), DbError> {
    backend(&state, &connection_id).await?.security().drop_principal(&target).await
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrincipalScriptAction {
    Create,
    Drop,
}

/// Script as CREATE (z aktualnego stanu serwera, haslo jako maska) albo DROP.
#[tauri::command]
pub async fn security_script_object(
    connection_id: String,
    target: PrincipalRef,
    action: PrincipalScriptAction,
    state: State<'_, AppState>,
) -> Result<String, DbError> {
    let statements = match action {
        PrincipalScriptAction::Create => {
            let mut principal = backend(&state, &connection_id).await?.security().load(&target).await?.principal;
            // Osierocony uzytkownik (np. baza odtworzona z innego serwera): SID nie pasuje do zadnego
            // loginu. Okno wymaga wyboru loginu, skrypt zaklada login o nazwie uzytkownika (jak po
            // przeniesieniu bazy) i mowi o tym w komentarzu.
            let mut notes = Vec::new();
            if let Principal::MssqlDbUser(u) = &mut principal {
                if u.user_type == MssqlUserType::Login && u.login.as_deref().is_none_or(str::is_empty) {
                    notes.push(Statement::from(format!(
                        "-- Orphaned user: no login on this server matches its SID. Assuming a login named {}.",
                        u.name
                    )));
                    u.login = Some(u.name.clone());
                }
            }
            // Hasla nie da sie odczytac - maska tylko tam, gdzie CREATE bez hasla nie przejdzie
            let password = if principal.requires_password() { PasswordChange::Masked } else { PasswordChange::Keep };
            notes.extend(alter_statements(None, &principal, password, &ScriptOpts::default())?);
            notes
        }
        PrincipalScriptAction::Drop => drop_statements(&target)?,
    };
    Ok(script_text(&statements))
}
