use crate::db::types::DbError;

#[tauri::command]
pub async fn write_file(path: String, content: String) -> Result<(), DbError> {
    tokio::fs::write(&path, content)
        .await
        .map_err(|e| DbError::from(format!("Failed to write file: {}", e)))
}

#[tauri::command]
pub async fn read_file(path: String) -> Result<String, DbError> {
    tokio::fs::read_to_string(&path)
        .await
        .map_err(|e| DbError::from(format!("Failed to read file: {}", e)))
}

/// Raw bytes read — bypasses JSON serialization for large files.
/// JS receives ArrayBuffer instead of JSON-encoded string.
#[tauri::command]
pub async fn read_file_raw(path: String) -> Result<tauri::ipc::Response, DbError> {
    let bytes = tokio::fs::read(&path)
        .await
        .map_err(|e| DbError::from(format!("Failed to read file: {}", e)))?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn file_size(path: String) -> Result<u64, DbError> {
    tokio::fs::metadata(&path)
        .await
        .map(|m| m.len())
        .map_err(|e| DbError::from(format!("Failed to read file info: {}", e)))
}
