use tokio::fs;
use tauri::Manager;
use crate::db::types::{DbError, Workspace};

async fn workspace_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, DbError> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| DbError::from(format!("Failed to get app data dir: {}", e)))?;
    fs::create_dir_all(&dir)
        .await
        .map_err(|e| DbError::from(format!("Failed to create app data dir: {}", e)))?;
    Ok(dir.join("workspace.json"))
}

#[tauri::command]
pub async fn load_workspace(app: tauri::AppHandle) -> Result<Workspace, DbError> {
    let path = workspace_path(&app).await?;
    if !path.exists() {
        return Ok(Workspace::default());
    }
    let data = fs::read_to_string(&path)
        .await
        .map_err(|e| DbError::from(format!("Failed to read workspace: {}", e)))?;
    serde_json::from_str(&data)
        .map_err(|e| DbError::from(format!("Failed to parse workspace: {}", e)))
}

#[tauri::command]
pub async fn save_workspace(app: tauri::AppHandle, workspace: Workspace) -> Result<(), DbError> {
    let path = workspace_path(&app).await?;
    let data = serde_json::to_string_pretty(&workspace)
        .map_err(|e| DbError::from(format!("Failed to serialize workspace: {}", e)))?;
    fs::write(&path, data)
        .await
        .map_err(|e| DbError::from(format!("Failed to write workspace: {}", e)))
}
