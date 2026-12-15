use crate::db::types::{DatabaseEngine, SavedConnectionConfig};
use aes::cipher::{BlockModeDecrypt, KeyIvInit};
use std::collections::HashMap;
use std::path::Path;

type Aes128CbcDec = cbc::Decryptor<aes::Aes128>;

// DBeaver's static AES-128-CBC key (public, in DBeaver source code)
const DBEAVER_KEY: [u8; 16] = [
    0xba, 0xbb, 0x4a, 0x9f, 0x77, 0x4a, 0xb8, 0x53,
    0xc9, 0x6c, 0x2d, 0x65, 0x3d, 0xfe, 0x54, 0x4a,
];
const DBEAVER_IV: [u8; 16] = [0u8; 16];

fn decrypt_dbeaver_credentials(encrypted_base64: &str) -> Option<String> {
    let data = base64_decode(encrypted_base64)?;
    if data.is_empty() {
        return None;
    }

    let mut buf = data;
    let decryptor = Aes128CbcDec::new(&DBEAVER_KEY.into(), &DBEAVER_IV.into());
    let decrypted = decryptor.decrypt_padded::<aes::cipher::block_padding::Pkcs7>(&mut buf).ok()?;
    String::from_utf8(decrypted.to_vec()).ok()
}

/// Simple base64 decoder (no external dep needed for this)
fn base64_decode(input: &str) -> Option<Vec<u8>> {
    let input = input.trim();
    if input.is_empty() {
        return Some(Vec::new());
    }

    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut lookup = [255u8; 256];
    for (i, &c) in TABLE.iter().enumerate() {
        lookup[c as usize] = i as u8;
    }

    let bytes: Vec<u8> = input.bytes().filter(|&b| b != b'\n' && b != b'\r' && b != b' ').collect();
    let len = bytes.len();
    if len % 4 != 0 {
        return None;
    }

    let mut output = Vec::with_capacity(len / 4 * 3);
    for chunk in bytes.chunks(4) {
        let mut vals = [0u8; 4];
        for (i, &b) in chunk.iter().enumerate() {
            if b == b'=' {
                vals[i] = 0;
            } else {
                let v = lookup[b as usize];
                if v == 255 {
                    return None;
                }
                vals[i] = v;
            }
        }
        output.push((vals[0] << 2) | (vals[1] >> 4));
        if chunk[2] != b'=' {
            output.push((vals[1] << 4) | (vals[2] >> 2));
        }
        if chunk[3] != b'=' {
            output.push((vals[2] << 6) | vals[3]);
        }
    }
    Some(output)
}

fn map_provider(provider: &str) -> Option<DatabaseEngine> {
    match provider {
        "postgresql" => Some(DatabaseEngine::Postgres),
        "mysql" => Some(DatabaseEngine::Mysql),
        "sqlserver" | "mssql" => Some(DatabaseEngine::Mssql),
        _ => None,
    }
}

fn url_encode_component(s: &str) -> String {
    let mut result = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                result.push(b as char);
            }
            _ => {
                result.push_str(&format!("%{:02X}", b));
            }
        }
    }
    result
}

fn escape_pg_value(s: &str) -> String {
    s.replace('\\', "\\\\").replace('\'', "\\'")
}

fn build_connection_string(
    engine: &DatabaseEngine,
    host: &str,
    port: &str,
    database: &str,
    user: &str,
    password: &str,
) -> String {
    match engine {
        DatabaseEngine::Postgres => {
            let mut parts = vec![
                format!("host={}", host),
                format!("port={}", port),
            ];
            if !database.is_empty() {
                parts.push(format!("dbname={}", database));
            }
            if !user.is_empty() {
                parts.push(format!("user='{}'", escape_pg_value(user)));
            }
            if !password.is_empty() {
                parts.push(format!("password='{}'", escape_pg_value(password)));
            }
            parts.join(" ")
        }
        DatabaseEngine::Mysql => {
            let user_part = if !user.is_empty() {
                if !password.is_empty() {
                    format!("{}:{}@", url_encode_component(user), url_encode_component(password))
                } else {
                    format!("{}@", url_encode_component(user))
                }
            } else {
                String::new()
            };
            let db_part = if !database.is_empty() {
                format!("/{}", url_encode_component(database))
            } else {
                String::new()
            };
            format!("mysql://{}{}:{}{}", user_part, host, port, db_part)
        }
        DatabaseEngine::Mssql => {
            let mut parts = vec![
                format!("Server=tcp:{},{}", host, port),
            ];
            if !database.is_empty() {
                parts.push(format!("Database={}", database));
            }
            if !user.is_empty() {
                parts.push(format!("User Id={}", user));
            }
            if !password.is_empty() {
                parts.push(format!("Password={}", password));
            }
            parts.join(";")
        }
    }
}

#[tauri::command]
pub async fn import_dbeaver(
    data_sources_path: String,
) -> Result<Vec<SavedConnectionConfig>, String> {
    let ds_path = Path::new(&data_sources_path);
    if !ds_path.exists() {
        return Err("data-sources.json not found".into());
    }

    // Read data-sources.json
    let ds_content = tokio::fs::read_to_string(&ds_path)
        .await
        .map_err(|e| format!("Failed to read data-sources.json: {}", e))?;

    let ds_json: serde_json::Value = serde_json::from_str(&ds_content)
        .map_err(|e| format!("Failed to parse data-sources.json: {}", e))?;

    // Try to read credentials from the same directory
    let credentials = load_credentials(ds_path.parent()).await;

    let mut results = Vec::new();

    // DBeaver structure: { "connections": { "conn_id": { ... } } }
    let connections = match ds_json.get("connections") {
        Some(serde_json::Value::Object(map)) => map,
        _ => return Ok(results),
    };

    for (conn_id, conn_val) in connections {
        let conn = match conn_val.as_object() {
            Some(c) => c,
            None => continue,
        };

        let provider = conn
            .get("provider")
            .and_then(|v| v.as_str())
            .unwrap_or("");

        let engine = match map_provider(provider) {
            Some(e) => e,
            None => {
                log::info!("Skipping unsupported DBeaver provider: {}", provider);
                continue;
            }
        };

        let config = match conn.get("configuration").and_then(|v| v.as_object()) {
            Some(c) => c,
            None => continue,
        };

        let host = config
            .get("host")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let port = config
            .get("port")
            .and_then(|v| match v {
                serde_json::Value::String(s) if !s.is_empty() => Some(s.clone()),
                serde_json::Value::Number(n) => Some(n.to_string()),
                _ => None,
            })
            .unwrap_or_else(|| match engine {
                DatabaseEngine::Postgres => "5432".into(),
                DatabaseEngine::Mysql => "3306".into(),
                DatabaseEngine::Mssql => "1433".into(),
            });
        let database = config
            .get("database")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        if host.is_empty() {
            continue;
        }

        // Typ polaczenia DBeavera (prod/test/dev) -> kolor
        let color = match config.get("type").and_then(|v| v.as_str()) {
            Some("prod") => Some("red".to_string()),
            Some("test") => Some("orange".to_string()),
            _ => None,
        };

        // Get display name
        let display_name = conn
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or(conn_id)
            .to_string();

        // Get credentials
        let (user, password) = credentials
            .as_ref()
            .and_then(|creds| creds.get(conn_id))
            .map(|(u, p)| (u.clone(), p.clone()))
            .unwrap_or_default();

        let connection_string = build_connection_string(
            &engine, &host, &port, &database, &user, &password,
        );

        results.push(SavedConnectionConfig {
            engine,
            connection_string,
            display_name,
            ssh_tunnel: None,
            color,
            secrets_in_keyring: false,
        });
    }

    Ok(results)
}

/// Load and decrypt DBeaver credentials from credentials-config.json
async fn load_credentials(
    dir: Option<&Path>,
) -> Option<HashMap<String, (String, String)>> {
    let dir = dir?;
    let creds_path = dir.join("credentials-config.json");
    if !creds_path.exists() {
        return None;
    }

    let encrypted = tokio::fs::read_to_string(&creds_path).await.ok()?;
    let decrypted = decrypt_dbeaver_credentials(encrypted.trim())?;
    let creds_json: serde_json::Value = serde_json::from_str(&decrypted).ok()?;

    let creds_map = creds_json.as_object()?;
    let mut result = HashMap::new();

    for (conn_id, val) in creds_map {
        let obj = match val.as_object() {
            Some(o) => o,
            None => continue,
        };
        let conn_section = obj
            .get("#connection")
            .and_then(|c| c.as_object());
        let user = conn_section
            .and_then(|c| c.get("user"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let password = conn_section
            .and_then(|c| c.get("password"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        result.insert(conn_id.clone(), (user, password));
    }

    Some(result)
}
