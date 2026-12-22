use tauri::State;

use crate::db::rename::{self, NewDatabaseName};
use crate::db::types::*;
use crate::scriptgen::{
    batch_separator, delete_template, drop_statement, insert_template, select_template, update_template,
    ChildScriptAction, ScriptAction,
};
use crate::state::AppState;

#[tauri::command]
pub async fn get_databases(
    connection_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<String>, DbError> {
    let backend = {
        let connections = state.connections.lock().await;
        connections
            .get(&connection_id)
            .cloned()
            .ok_or_else(|| DbError::from(format!("No connection found: {}", connection_id)))?
    };
    backend.get_databases().await
}

#[tauri::command]
pub async fn get_schemas(
    connection_id: String,
    database: String,
    state: State<'_, AppState>,
) -> Result<Vec<String>, DbError> {
    let backend = {
        let connections = state.connections.lock().await;
        connections
            .get(&connection_id)
            .cloned()
            .ok_or_else(|| DbError::from(format!("No connection found: {}", connection_id)))?
    };
    backend.get_schemas(&database).await
}

#[tauri::command]
pub async fn get_tables(
    connection_id: String,
    database: String,
    schema: String,
    state: State<'_, AppState>,
) -> Result<Vec<TableInfo>, DbError> {
    let backend = {
        let connections = state.connections.lock().await;
        connections
            .get(&connection_id)
            .cloned()
            .ok_or_else(|| DbError::from(format!("No connection found: {}", connection_id)))?
    };
    backend
        .get_tables(&database, &schema)
        .await
}

#[tauri::command]
pub async fn build_select_query(
    connection_id: String,
    schema: String,
    table: String,
    limit: u32,
    state: State<'_, AppState>,
) -> Result<String, DbError> {
    let backend = {
        let connections = state.connections.lock().await;
        connections
            .get(&connection_id)
            .cloned()
            .ok_or_else(|| DbError::from(format!("No connection found: {}", connection_id)))?
    };
    Ok(backend.build_select_query(&schema, &table, limit))
}

#[tauri::command]
pub async fn get_routines(
    connection_id: String,
    database: String,
    schema: String,
    state: State<'_, AppState>,
) -> Result<Vec<RoutineInfo>, DbError> {
    let backend = {
        let connections = state.connections.lock().await;
        connections
            .get(&connection_id)
            .cloned()
            .ok_or_else(|| DbError::from(format!("No connection found: {}", connection_id)))?
    };
    backend.get_routines(&database, &schema).await
}

#[tauri::command]
pub async fn get_object_index(
    connection_id: String,
    database: String,
    state: State<'_, AppState>,
) -> Result<Vec<ObjectInfo>, DbError> {
    let backend = {
        let connections = state.connections.lock().await;
        connections
            .get(&connection_id)
            .cloned()
            .ok_or_else(|| DbError::from(format!("No connection found: {}", connection_id)))?
    };
    backend.get_object_index(&database).await
}

#[tauri::command]
pub async fn get_routine_definition(
    connection_id: String,
    database: String,
    schema: String,
    routine_name: String,
    state: State<'_, AppState>,
) -> Result<String, DbError> {
    let backend = {
        let connections = state.connections.lock().await;
        connections
            .get(&connection_id)
            .cloned()
            .ok_or_else(|| DbError::from(format!("No connection found: {}", connection_id)))?
    };
    backend
        .get_routine_definition(&database, &schema, &routine_name)
        .await
}

#[tauri::command]
pub async fn get_table_details(
    connection_id: String,
    database: String,
    schema: String,
    table: String,
    state: State<'_, AppState>,
) -> Result<TableDetails, DbError> {
    let backend = {
        let connections = state.connections.lock().await;
        connections
            .get(&connection_id)
            .cloned()
            .ok_or_else(|| DbError::from(format!("No connection found: {}", connection_id)))?
    };
    backend
        .get_table_details(&database, &schema, &table, false)
        .await
}

#[tauri::command]
pub async fn get_foreign_keys(
    connection_id: String,
    database: String,
    schema: String,
    state: State<'_, AppState>,
) -> Result<Vec<ForeignKeyInfo>, DbError> {
    let backend = {
        let connections = state.connections.lock().await;
        connections
            .get(&connection_id)
            .cloned()
            .ok_or_else(|| DbError::from(format!("No connection found: {}", connection_id)))?
    };
    backend.get_foreign_keys(&database, &schema).await
}

#[tauri::command]
pub async fn get_schema_columns(
    connection_id: String,
    database: String,
    schema: String,
    state: State<'_, AppState>,
) -> Result<Vec<TableColumns>, DbError> {
    let backend = {
        let connections = state.connections.lock().await;
        connections
            .get(&connection_id)
            .cloned()
            .ok_or_else(|| DbError::from(format!("No connection found: {}", connection_id)))?
    };
    backend.get_schema_columns(&database, &schema).await
}

/// Usuwa baze. `force` = tryb wylaczny (zamyka wszystkie polaczenia do bazy).
#[tauri::command]
pub async fn drop_database(
    connection_id: String,
    database: String,
    force: bool,
    state: State<'_, AppState>,
) -> Result<(), DbError> {
    let backend = {
        let connections = state.connections.lock().await;
        connections
            .get(&connection_id)
            .cloned()
            .ok_or_else(|| DbError::from(format!("No connection found: {}", connection_id)))?
    };
    log::info!("drop_database: {} (force: {})", database, force);
    backend.drop_database(&database, force).await
}

/// Zmienia nazwe bazy (F2 w drzewie).
#[tauri::command]
pub async fn rename_database(
    connection_id: String,
    database: String,
    new_name: String,
    state: State<'_, AppState>,
) -> Result<(), DbError> {
    let backend = {
        let connections = state.connections.lock().await;
        connections
            .get(&connection_id)
            .cloned()
            .ok_or_else(|| DbError::from(format!("No connection found: {}", connection_id)))?
    };
    let engine = backend.engine();
    if !rename::can_rename_database(&engine) {
        return Err(rename::unsupported(&engine));
    }
    let new_name = NewDatabaseName::parse(&engine, &new_name)?;
    if new_name.is_unchanged(&database) {
        return Ok(());
    }
    log::info!("rename_database: {} -> {}", database, new_name.as_str());
    backend.rename_database(&database, &new_name).await
}

/// "Script as" dla tabeli/widoku: CREATE z katalogu serwera, DROP, DROP + CREATE
/// i szablony SELECT/INSERT/UPDATE/DELETE z parametrami `:nazwa`.
#[tauri::command]
pub async fn script_object(
    connection_id: String,
    database: String,
    schema: String,
    name: String,
    is_view: bool,
    action: ScriptAction,
    state: State<'_, AppState>,
) -> Result<String, DbError> {
    let backend = {
        let connections = state.connections.lock().await;
        connections
            .get(&connection_id)
            .cloned()
            .ok_or_else(|| DbError::from(format!("No connection found: {}", connection_id)))?
    };
    let engine = backend.engine();
    let columns = if action.needs_columns() {
        backend.get_script_columns(&database, &schema, &name).await?
    } else {
        Vec::new()
    };
    Ok(match action {
        ScriptAction::Create => backend.get_create_script(&database, &schema, &name, is_view).await?,
        ScriptAction::Drop => drop_statement(&engine, &schema, &name, is_view),
        ScriptAction::DropCreate => format!(
            "{}{}{}",
            drop_statement(&engine, &schema, &name, is_view),
            batch_separator(&engine),
            backend.get_create_script(&database, &schema, &name, is_view).await?
        ),
        ScriptAction::Select => select_template(&engine, &schema, &name, &columns),
        ScriptAction::Insert => insert_template(&engine, &schema, &name, &columns),
        ScriptAction::Update => update_template(&engine, &schema, &name, &columns),
        ScriptAction::Delete => delete_template(&engine, &schema, &name, &columns),
    })
}

/// "Script as" dla klucza, ograniczenia, indeksu albo triggera tabeli. Skrypt z aktualnego
/// katalogu serwera (drzewo moze byc nieaktualne), z pelnymi definicjami (ciala triggerow).
#[tauri::command]
pub async fn script_table_child(
    connection_id: String,
    database: String,
    schema: String,
    table: String,
    kind: TableChildKind,
    name: String,
    action: ChildScriptAction,
    state: State<'_, AppState>,
) -> Result<String, DbError> {
    let backend = {
        let connections = state.connections.lock().await;
        connections
            .get(&connection_id)
            .cloned()
            .ok_or_else(|| DbError::from(format!("No connection found: {}", connection_id)))?
    };
    let details = backend.get_table_details(&database, &schema, &table, true).await?;
    let child = details.find(kind, &name).ok_or_else(|| {
        DbError::from(format!("\"{}\" no longer exists on {}.{} - refresh the tree", name, schema, table))
    })?;
    let create = || {
        child.script.create.clone().ok_or_else(|| {
            DbError::from(format!(
                "Script as CREATE is not available for \"{}\" (unsupported type, encrypted or definition not visible)",
                name
            ))
        })
    };
    Ok(match action {
        ChildScriptAction::Create => create()?,
        ChildScriptAction::Drop => child.script.drop.clone(),
        ChildScriptAction::DropCreate => {
            format!("{}{}{}", child.script.drop, batch_separator(&backend.engine()), create()?)
        }
    })
}
