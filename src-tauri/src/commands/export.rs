use crate::db::types::{ColumnMeta, DatabaseEngine, DbError};

#[tauri::command]
pub async fn write_file(path: String, content: String) -> Result<(), DbError> {
    tokio::fs::write(&path, content)
        .await
        .map_err(|e| DbError::from(format!("Failed to write file: {}", e)))
}

/// Zapis surowych bajtow (eksport CSV/JSON): tresc jako cialo IPC, bez serializacji
/// wielkiego stringa do JSON. Sciezka w naglowku `path` (URI-encoded).
#[tauri::command]
pub async fn write_file_raw(request: tauri::ipc::Request<'_>) -> Result<(), DbError> {
    let path = request
        .headers()
        .get("path")
        .and_then(|v| v.to_str().ok())
        .map(|v| percent_decode(v))
        .ok_or_else(|| DbError::from("Missing path header".to_string()))?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(DbError::from("Expected raw request body".to_string()));
    };
    tokio::fs::write(&path, bytes)
        .await
        .map_err(|e| DbError::from(format!("Failed to write file: {}", e)))
}

/// Dekodowanie `encodeURIComponent` (naglowki HTTP nie przeniosa znakow spoza ASCII).
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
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

/// Copy as INSERT: jeden INSERT na wiersz, literaly wg silnika i typu kolumny.
/// `async` — komendy synchroniczne Tauri wykonuje w watku glownym (blokowalyby UI przy duzym wyniku).
#[tauri::command]
pub async fn generate_insert_sql(
    engine: DatabaseEngine,
    table: String,
    columns: Vec<ColumnMeta>,
    rows: Vec<Vec<serde_json::Value>>,
) -> String {
    crate::sqlgen::insert_statements(&engine, &table, &columns, &rows)
}

/// Eksport wyniku do .xlsx: naglowek pogrubiony i zamrozony, liczby i bool jako typy Excela.
#[tauri::command]
pub async fn export_xlsx(
    path: String,
    columns: Vec<ColumnMeta>,
    rows: Vec<Vec<serde_json::Value>>,
) -> Result<(), DbError> {
    tokio::task::spawn_blocking(move || write_xlsx(&path, &columns, &rows))
        .await
        .map_err(|e| DbError::from(format!("Export failed: {}", e)))?
}

fn write_xlsx(path: &str, columns: &[ColumnMeta], rows: &[Vec<serde_json::Value>]) -> Result<(), DbError> {
    use rust_xlsxwriter::{Format, Workbook};
    use serde_json::Value;

    const MAX_CELL_LEN: usize = 32_767; // limit Excela
    let err = |e: rust_xlsxwriter::XlsxError| DbError::from(format!("Failed to write XLSX: {}", e));

    let mut workbook = Workbook::new();
    let sheet = workbook.add_worksheet();
    let bold = Format::new().set_bold();

    for (c, col) in columns.iter().enumerate() {
        sheet.write_string_with_format(0, c as u16, &col.name, &bold).map_err(err)?;
    }
    for (r, row) in rows.iter().enumerate() {
        let r = (r + 1) as u32;
        for (c, value) in row.iter().enumerate() {
            let c = c as u16;
            match value {
                Value::Null => {}
                Value::Bool(b) => { sheet.write_boolean(r, c, *b).map_err(err)?; }
                Value::Number(n) => match n.as_f64() {
                    Some(f) => { sheet.write_number(r, c, f).map_err(err)?; }
                    None => { sheet.write_string(r, c, n.to_string()).map_err(err)?; }
                },
                Value::String(s) => {
                    let s: String = s.chars().take(MAX_CELL_LEN).collect();
                    sheet.write_string(r, c, s).map_err(err)?;
                }
                other => {
                    let s: String = other.to_string().chars().take(MAX_CELL_LEN).collect();
                    sheet.write_string(r, c, s).map_err(err)?;
                }
            }
        }
    }
    sheet.set_freeze_panes(1, 0).map_err(err)?;
    sheet.autofit();
    workbook.save(path).map_err(err)?;
    Ok(())
}
