use crate::db::postgres::format_pg_kv;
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

/// `credentials-config.json` to plik binarny: 16 bajtow IV + JSON zaszyfrowany AES-128-CBC (PKCS#7)
/// stalym kluczem DBeavera (`ContentEncrypter`: IV zapisywany przed szyfrogramem).
fn decrypt_dbeaver_credentials(data: &[u8]) -> Option<String> {
    if data.len() < 32 || !data.len().is_multiple_of(16) {
        return None;
    }
    let (iv, ciphertext) = data.split_at(16);
    let iv: [u8; 16] = iv.try_into().ok()?;
    let mut buf = ciphertext.to_vec();
    let decryptor = Aes128CbcDec::new(&DBEAVER_KEY.into(), &iv.into());
    let decrypted = decryptor.decrypt_padded::<aes::cipher::block_padding::Pkcs7>(&mut buf).ok()?;
    String::from_utf8(decrypted.to_vec()).ok()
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

/// Wartosc ADO.NET: ze znakami specjalnymi w '...' z podwojonym ' (jak `adoQuote` w connectionParams.ts).
fn ado_quote(v: &str) -> String {
    if v.chars().any(|c| matches!(c, ';' | '\'' | '"' | '=' | '{' | '}') || c.is_whitespace()) {
        format!("'{}'", v.replace('\'', "''"))
    } else {
        v.to_string()
    }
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
            // Backend czyta kazdy string PG z ';' jako format .NET - wtedy URL
            if [host, port, database, user, password].iter().any(|v| v.contains(';')) {
                let auth = match (user.is_empty(), password.is_empty()) {
                    (true, true) => String::new(),
                    (_, true) => format!("{}@", url_encode_component(user)),
                    _ => format!("{}:{}@", url_encode_component(user), url_encode_component(password)),
                };
                return format!("postgresql://{}{}:{}/{}", auth, host, port, url_encode_component(database));
            }
            let mut pairs = vec![("host".to_string(), host.to_string()), ("port".to_string(), port.to_string())];
            for (key, value) in [("dbname", database), ("user", user), ("password", password)] {
                if !value.is_empty() {
                    pairs.push((key.to_string(), value.to_string()));
                }
            }
            format_pg_kv(&pairs)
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
            let mut parts = vec![format!("Server=tcp:{},{}", host, port)];
            for (key, value) in [("Database", database), ("User Id", user), ("Password", password)] {
                if !value.is_empty() {
                    parts.push(format!("{}={}", key, ado_quote(value)));
                }
            }
            parts.join(";") + ";"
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

    let encrypted = tokio::fs::read(&creds_path).await.ok()?;
    let decrypted = decrypt_dbeaver_credentials(&encrypted)?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use aes::cipher::BlockModeEncrypt;
    use crate::db::postgres::{kv_get, parse_pg_kv};

    /// Plik w formacie DBeavera: IV + AES-128-CBC(PKCS#7) stalym kluczem.
    fn encrypt_like_dbeaver(plain: &str, iv: [u8; 16]) -> Vec<u8> {
        let mut buf = plain.as_bytes().to_vec();
        let len = buf.len();
        buf.resize(len + 16, 0);
        let enc = cbc::Encryptor::<aes::Aes128>::new(&DBEAVER_KEY.into(), &iv.into());
        let ciphertext = enc.encrypt_padded::<aes::cipher::block_padding::Pkcs7>(&mut buf, len).unwrap().to_vec();
        [iv.to_vec(), ciphertext].concat()
    }

    #[test]
    fn decrypts_credentials_file() {
        let json = r##"{"postgres-jdbc-1":{"#connection":{"user":"app","password":"s3cr3t"}}}"##;
        let file = encrypt_like_dbeaver(json, *b"0123456789abcdef");
        assert_eq!(decrypt_dbeaver_credentials(&file).as_deref(), Some(json));
    }

    #[test]
    fn rejects_garbage() {
        assert_eq!(decrypt_dbeaver_credentials(b""), None);
        assert_eq!(decrypt_dbeaver_credentials(&[0u8; 20]), None);
        assert_eq!(decrypt_dbeaver_credentials(&[7u8; 48]), None); // zly padding
    }

    #[test]
    fn maps_providers() {
        assert!(matches!(map_provider("postgresql"), Some(DatabaseEngine::Postgres)));
        assert!(matches!(map_provider("mssql"), Some(DatabaseEngine::Mssql)));
        assert!(matches!(map_provider("sqlserver"), Some(DatabaseEngine::Mssql)));
        assert!(matches!(map_provider("mysql"), Some(DatabaseEngine::Mysql)));
        assert!(map_provider("oracle").is_none());
    }

    #[test]
    fn postgres_connection_string_quotes_values() {
        let cs = build_connection_string(&DatabaseEngine::Postgres, "h", "5432", "my db", "u", "p a'ss\\");
        let pairs = parse_pg_kv(&cs);
        assert_eq!(kv_get(&pairs, "dbname").as_deref(), Some("my db"));
        assert_eq!(kv_get(&pairs, "password").as_deref(), Some("p a'ss\\"));
        assert_eq!(kv_get(&pairs, "host").as_deref(), Some("h"));
    }

    #[test]
    fn postgres_connection_string_with_semicolon_is_a_url() {
        let cs = build_connection_string(&DatabaseEngine::Postgres, "h", "5432", "db", "u", "a;b");
        assert_eq!(cs, "postgresql://u:a%3Bb@h:5432/db");
        let cfg: tokio_postgres::Config = cs.parse().unwrap();
        assert_eq!(cfg.get_password(), Some(&b"a;b"[..]));
    }

    #[test]
    fn mssql_connection_string_quotes_values() {
        let cs = build_connection_string(&DatabaseEngine::Mssql, "sql", "1433", "db", "u", "a;b'c");
        assert_eq!(cs, "Server=tcp:sql,1433;Database=db;User Id=u;Password='a;b''c';");
        let cfg = tiberius::Config::from_ado_string(&cs).unwrap();
        assert_eq!(cfg.get_addr(), "sql:1433");
    }

    #[test]
    fn mysql_connection_string_encodes_credentials() {
        let cs = build_connection_string(&DatabaseEngine::Mysql, "h", "3306", "my db", "u@x", "p:w/");
        assert_eq!(cs, "mysql://u%40x:p%3Aw%2F@h:3306/my%20db");
        let opts = mysql_async::Opts::from_url(&cs).unwrap();
        assert_eq!(opts.pass(), Some("p:w/"));
        assert_eq!(opts.user(), Some("u@x"));
    }

    #[tokio::test]
    async fn imports_connections_with_credentials() {
        let dir = std::env::temp_dir().join(format!("sukul-dbeaver-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let data_sources = r#"{
            "connections": {
                "pg-1": { "provider": "postgresql", "name": "Prod PG",
                          "configuration": { "host": "db", "port": "5433", "database": "app", "type": "prod" } },
                "ms-1": { "provider": "sqlserver",
                          "configuration": { "host": "sql", "database": "crm", "type": "test" } },
                "ora-1": { "provider": "oracle", "configuration": { "host": "ora" } },
                "no-host": { "provider": "mysql", "configuration": { "database": "x" } }
            }
        }"#;
        std::fs::write(dir.join("data-sources.json"), data_sources).unwrap();
        let creds = r##"{"pg-1":{"#connection":{"user":"app","password":"pw"}}}"##;
        std::fs::write(dir.join("credentials-config.json"), encrypt_like_dbeaver(creds, [9u8; 16])).unwrap();

        let result = import_dbeaver(dir.join("data-sources.json").to_string_lossy().into_owned()).await.unwrap();
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(result.len(), 2);
        let by_name = |name: &str| result.iter().find(|c| c.display_name == name).unwrap();
        let ms = by_name("ms-1"); // bez nazwy = id polaczenia
        assert_eq!(ms.connection_string, "Server=tcp:sql,1433;Database=crm;");
        assert_eq!(ms.color.as_deref(), Some("orange"));
        let pg = by_name("Prod PG");
        assert_eq!(pg.color.as_deref(), Some("red"));
        let pairs = parse_pg_kv(&pg.connection_string);
        assert_eq!(kv_get(&pairs, "port").as_deref(), Some("5433"));
        assert_eq!(kv_get(&pairs, "user").as_deref(), Some("app"));
        assert_eq!(kv_get(&pairs, "password").as_deref(), Some("pw"));
    }
}
