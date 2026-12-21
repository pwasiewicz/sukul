use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use serde::{Deserialize, Serialize};
use tauri::Manager;
use tokio::fs;

use crate::db::postgres::{format_pg_kv, parse_pg_kv};
use crate::db::types::{DbError, SavedConnectionConfig, SshAuthMethod, Workspace, WorkspaceItem};

const KEYRING_SERVICE: &str = "com.sukul.app";

/// Sekrety jednego polaczenia - trzymane w keyringu pod kluczem `workspaceId`.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Secrets {
    connection_string: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ssh_password: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ssh_passphrase: Option<String>,
}

/// Co aktualnie lezy w keyringu (workspaceId -> zserializowane Secrets).
/// Zapis workspace leci co 500 ms, wiec piszemy do keyringa tylko zmiany.
static KEYRING_CACHE: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Default::default);

async fn workspace_path(app: &tauri::AppHandle) -> Result<PathBuf, DbError> {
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
    let workspace: Workspace = serde_json::from_str(&data)
        .map_err(|e| DbError::from(format!("Failed to parse workspace: {}", e)))?;

    let (workspace, needs_migration) = tokio::task::spawn_blocking(move || hydrate_secrets(workspace))
        .await
        .map_err(|e| DbError::from(format!("Keyring task failed: {}", e)))?;

    // Stary workspace z haslami jawnym tekstem - od razu przenosimy je do keyringa
    if needs_migration {
        log::info!("Migrating plaintext passwords from workspace.json to the system keyring");
        if let Err(e) = persist(&path, workspace.clone()).await {
            log::warn!("Password migration failed: {}", e);
        }
    }

    Ok(workspace)
}

#[tauri::command]
pub async fn save_workspace(app: tauri::AppHandle, workspace: Workspace) -> Result<(), DbError> {
    let path = workspace_path(&app).await?;
    persist(&path, workspace).await
}

async fn persist(path: &Path, workspace: Workspace) -> Result<(), DbError> {
    let redacted = tokio::task::spawn_blocking(move || store_secrets(workspace))
        .await
        .map_err(|e| DbError::from(format!("Keyring task failed: {}", e)))?;
    let data = serde_json::to_string_pretty(&redacted)
        .map_err(|e| DbError::from(format!("Failed to serialize workspace: {}", e)))?;
    write_atomic(path, data.as_bytes()).await
}

/// Zapis przez plik tymczasowy + fsync + rename: crash w trakcie zapisu
/// zostawia stary albo nowy plik, nigdy uciety.
async fn write_atomic(path: &Path, data: &[u8]) -> Result<(), DbError> {
    let tmp = path.with_extension("json.tmp");
    let err = |e: std::io::Error| DbError::from(format!("Failed to write workspace: {}", e));
    {
        let mut file = fs::File::create(&tmp).await.map_err(err)?;
        tokio::io::AsyncWriteExt::write_all(&mut file, data).await.map_err(err)?;
        file.sync_all().await.map_err(err)?;
    }
    fs::rename(&tmp, path).await.map_err(err)
}

fn for_each_connection(items: &mut [WorkspaceItem], f: &mut impl FnMut(&str, &mut SavedConnectionConfig)) {
    for item in items {
        match item {
            WorkspaceItem::Folder { children, .. } => for_each_connection(children, f),
            WorkspaceItem::Connection { id, config } => f(id, config),
        }
    }
}

fn keyring_entry(id: &str) -> keyring::Result<keyring::Entry> {
    keyring::Entry::new(KEYRING_SERVICE, id)
}

/// Przenosi sekrety do keyringa i zwraca kopie workspace do zapisu na dysk
/// (bez hasel). Gdy keyring jest niedostepny, dane zostaja w pliku jak dawniej -
/// lepiej jawne haslo niz utrata polaczen.
fn store_secrets(mut workspace: Workspace) -> Workspace {
    let mut cache = KEYRING_CACHE.lock().unwrap();
    let mut seen = Vec::new();

    for_each_connection(&mut workspace.items, &mut |id, config| {
        let secrets = extract_secrets(config);
        let serialized = serde_json::to_string(&secrets).expect("secrets serialize");

        let stored = if cache.get(id) == Some(&serialized) {
            true
        } else {
            match keyring_entry(id).and_then(|e| e.set_password(&serialized)) {
                Ok(()) => {
                    cache.insert(id.to_string(), serialized);
                    true
                }
                Err(e) => {
                    log::warn!("Keyring unavailable, keeping password for '{}' in workspace.json: {}", id, e);
                    false
                }
            }
        };

        if stored {
            redact(config);
            config.secrets_in_keyring = true;
        } else {
            config.secrets_in_keyring = false;
        }
        seen.push(id.to_string());
    });

    // Polaczenia usuniete z workspace - sprzatamy keyring
    let removed: Vec<String> = cache.keys().filter(|id| !seen.contains(id)).cloned().collect();
    for id in removed {
        match keyring_entry(&id).and_then(|e| e.delete_credential()) {
            Ok(()) | Err(keyring::Error::NoEntry) => {
                cache.remove(&id);
            }
            Err(e) => log::warn!("Failed to delete keyring entry '{}': {}", id, e),
        }
    }

    workspace
}

/// Odtwarza hasla z keyringa. Zwraca tez, czy w pliku byly jeszcze jawne hasla.
fn hydrate_secrets(mut workspace: Workspace) -> (Workspace, bool) {
    let mut cache = KEYRING_CACHE.lock().unwrap();
    let mut needs_migration = false;

    for_each_connection(&mut workspace.items, &mut |id, config| {
        if !config.secrets_in_keyring {
            needs_migration |= has_secrets(config);
            return;
        }
        config.secrets_in_keyring = false;

        let loaded = keyring_entry(id).and_then(|e| e.get_password());
        match loaded {
            Ok(serialized) => match serde_json::from_str::<Secrets>(&serialized) {
                Ok(secrets) => {
                    apply_secrets(config, secrets);
                    cache.insert(id.to_string(), serialized);
                }
                Err(e) => log::warn!("Corrupted keyring entry for '{}': {}", id, e),
            },
            // Bez hasla polaczenie zostaje w wersji bez sekretow - user wpisze haslo ponownie.
            // Wersje bez sekretow wpisujemy do cache jako "juz zapisana": dopoki user nic
            // nie zmieni, autozapis nie nadpisze keyringa (np. chwilowo zablokowanego).
            Err(e) => {
                log::warn!("No keyring entry for '{}': {}", id, e);
                let unchanged = serde_json::to_string(&extract_secrets(config)).expect("secrets serialize");
                cache.insert(id.to_string(), unchanged);
            }
        }
    });

    (workspace, needs_migration)
}

fn extract_secrets(config: &SavedConnectionConfig) -> Secrets {
    let (ssh_password, ssh_passphrase) = match config.ssh_tunnel.as_ref().map(|t| &t.auth_method) {
        Some(SshAuthMethod::Password { password }) => (Some(password.clone()), None),
        Some(SshAuthMethod::KeyFile { passphrase, .. }) => (None, passphrase.clone()),
        None => (None, None),
    };
    Secrets {
        connection_string: config.connection_string.clone(),
        ssh_password,
        ssh_passphrase,
    }
}

fn apply_secrets(config: &mut SavedConnectionConfig, secrets: Secrets) {
    config.connection_string = secrets.connection_string;
    if let Some(tunnel) = config.ssh_tunnel.as_mut() {
        match &mut tunnel.auth_method {
            SshAuthMethod::Password { password } => *password = secrets.ssh_password.unwrap_or_default(),
            SshAuthMethod::KeyFile { passphrase, .. } => *passphrase = secrets.ssh_passphrase,
        }
    }
}

fn has_secrets(config: &SavedConnectionConfig) -> bool {
    let mut probe = config.clone();
    redact(&mut probe);
    probe.connection_string != config.connection_string
        || match &config.ssh_tunnel.as_ref().map(|t| &t.auth_method) {
            Some(SshAuthMethod::Password { password }) => !password.is_empty(),
            Some(SshAuthMethod::KeyFile { passphrase, .. }) => passphrase.as_deref().is_some_and(|p| !p.is_empty()),
            None => false,
        }
}

/// Wycina hasla z konfiguracji (connection string w kazdym obslugiwanym formacie + SSH).
fn redact(config: &mut SavedConnectionConfig) {
    config.connection_string = redact_connection_string(&config.connection_string);
    if let Some(tunnel) = config.ssh_tunnel.as_mut() {
        match &mut tunnel.auth_method {
            SshAuthMethod::Password { password } => password.clear(),
            SshAuthMethod::KeyFile { passphrase, .. } => *passphrase = None,
        }
    }
}

fn redact_connection_string(cs: &str) -> String {
    // URL: postgres://user:pass@host/db, mysql://...
    if cs.contains("://") {
        if let Ok(mut url) = url::Url::parse(cs) {
            if url.password().is_some() {
                let _ = url.set_password(None);
            }
            let kept: Vec<(String, String)> = url
                .query_pairs()
                .filter(|(k, _)| !is_password_key(k))
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect();
            if url.query().is_some() {
                if kept.is_empty() {
                    url.set_query(None);
                } else {
                    url.query_pairs_mut().clear().extend_pairs(kept);
                }
            }
            return url.to_string();
        }
        return cs.to_string();
    }
    // ADO.NET: Server=x;Password=y; (wartosci w '...'/"..." moga zawierac ';')
    if cs.contains(';') {
        let parts: Vec<&str> = split_ado_pairs(cs)
            .into_iter()
            .filter(|part| {
                part.split_once('=')
                    .map_or(true, |(k, _)| !is_password_key(k.trim()))
            })
            .collect();
        return parts.join(";");
    }
    // libpq key-value: host=x password='y'
    let pairs = parse_pg_kv(cs);
    if pairs.iter().any(|(k, _)| is_password_key(k)) {
        let kept: Vec<(String, String)> = pairs.into_iter().filter(|(k, _)| !is_password_key(k)).collect();
        return format_pg_kv(&kept);
    }
    cs.to_string()
}

/// Dzieli ADO.NET po `;` poza cudzyslowami. Cudzyslow otwiera sie tylko na poczatku wartosci
/// (zaraz po `=`), podwojony znak cudzyslowu w srodku to literal - jak w tiberius/ADO.NET.
pub(crate) fn split_ado_pairs(cs: &str) -> Vec<&str> {
    let bytes = cs.as_bytes();
    let mut parts = Vec::new();
    let mut start = 0;
    let mut quote: Option<u8> = None;
    let mut value_start = false; // ostatni nie-bialy znak to '='
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i];
        match quote {
            Some(q) => {
                if c == q {
                    if bytes.get(i + 1) == Some(&q) {
                        i += 1; // podwojony cudzyslow = literal
                    } else {
                        quote = None;
                    }
                }
            }
            None => match c {
                b';' => {
                    parts.push(&cs[start..i]);
                    start = i + 1;
                    value_start = false;
                }
                b'\'' | b'"' if value_start => {
                    quote = Some(c);
                    value_start = false;
                }
                b'=' => value_start = true,
                b' ' | b'\t' => {}
                _ => value_start = false,
            },
        }
        i += 1;
    }
    parts.push(&cs[start..]);
    parts
}

fn is_password_key(key: &str) -> bool {
    matches!(key.to_ascii_lowercase().as_str(), "password" | "pwd" | "pass")
}

#[cfg(test)]
mod redact_tests {
    use super::redact_connection_string;

    #[test]
    fn ado_quoted_password_with_semicolon_is_fully_removed() {
        let cs = "Server=tcp:h,1433;User Id=sa;Password='a;b''c';TrustServerCertificate=true;";
        assert_eq!(redact_connection_string(cs), "Server=tcp:h,1433;User Id=sa;TrustServerCertificate=true;");
        let cs = "Server=h;Pwd=\"x;y\"\"z\";Database=d";
        assert_eq!(redact_connection_string(cs), "Server=h;Database=d");
    }

    #[test]
    fn ado_plain_password_is_removed() {
        let cs = "Server=h;Password=secret;Database=d;";
        assert_eq!(redact_connection_string(cs), "Server=h;Database=d;");
    }

    #[test]
    fn url_and_kv_passwords_are_removed() {
        assert_eq!(redact_connection_string("mysql://u:p%3Bx@h:3306/db"), "mysql://u@h:3306/db");
        assert_eq!(redact_connection_string("host=h user=u password='a b' dbname=d"), "host='h' user='u' dbname='d'");
    }
}
