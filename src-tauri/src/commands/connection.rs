use std::sync::Arc;
use tauri::{Manager, State};
use uuid::Uuid;

use crate::db::mssql::MssqlBackend;
use crate::db::mysql::MysqlBackend;
use crate::db::postgres::{format_pg_kv, kv_get, normalize_connection_string, parse_pg_kv, PostgresBackend};
use crate::db::types::{DbError, SshTunnelConfig, DatabaseEngine};
use crate::db::DatabaseBackend;
use crate::ssh_tunnel::SshTunnel;
use crate::state::AppState;

/// Startuje tunel SSH (jesli skonfigurowany) i zwraca connection string
/// przepisany na lokalny koniec tunelu.
async fn open_tunnel(
    app: &tauri::AppHandle,
    engine: &str,
    connection_string: &str,
    ssh_tunnel: Option<&SshTunnelConfig>,
) -> Result<(String, Option<SshTunnel>), DbError> {
    let Some(ssh_config) = ssh_tunnel else {
        return Ok((connection_string.to_string(), None));
    };
    let engine_enum = parse_engine(engine)?;
    let (remote_host, remote_port) = extract_host_port(connection_string, &engine_enum)?;
    let known_hosts = app
        .path()
        .app_data_dir()
        .map_err(|e| DbError::from(format!("Failed to get app data dir: {}", e)))?
        .join("known_hosts");
    let tunnel = SshTunnel::start(ssh_config, &remote_host, remote_port, &known_hosts).await?;
    let new_cs = rewrite_connection_string(connection_string, &engine_enum, "127.0.0.1", tunnel.local_port);
    Ok((new_cs, Some(tunnel)))
}

async fn connect_backend(engine: &str, connection_string: &str) -> Result<Box<dyn DatabaseBackend>, DbError> {
    match engine {
        "postgres" => PostgresBackend::connect(connection_string).await,
        "mssql" => MssqlBackend::connect(connection_string).await,
        "mysql" => MysqlBackend::connect(connection_string).await,
        _ => Err(DbError::from(format!("Unsupported engine: {}", engine))),
    }
}

#[tauri::command]
pub async fn test_connection(
    app: tauri::AppHandle,
    engine: String,
    connection_string: String,
    ssh_tunnel: Option<SshTunnelConfig>,
) -> Result<(), DbError> {
    // Tunel (jesli jest) zamyka sie przy dropie na koncu funkcji
    let (effective_cs, _tunnel) = open_tunnel(&app, &engine, &connection_string, ssh_tunnel.as_ref()).await?;

    match engine.as_str() {
        "postgres" => PostgresBackend::test_connection(&effective_cs).await,
        "mssql" => MssqlBackend::test_connection(&effective_cs).await,
        "mysql" => MysqlBackend::test_connection(&effective_cs).await,
        _ => Err(DbError::from(format!("Unsupported engine: {}", engine))),
    }
}

#[tauri::command]
pub async fn connect(
    app: tauri::AppHandle,
    engine: String,
    connection_string: String,
    ssh_tunnel: Option<SshTunnelConfig>,
    state: State<'_, AppState>,
) -> Result<String, DbError> {
    let connection_id = Uuid::new_v4().to_string();

    // Przy bledzie polaczenia tunel jest dropowany (i zamykany) razem z `?`
    let (effective_cs, tunnel) = open_tunnel(&app, &engine, &connection_string, ssh_tunnel.as_ref()).await?;
    let backend: Arc<dyn DatabaseBackend> = connect_backend(&engine, &effective_cs).await?.into();

    state.connections.lock().await.insert(connection_id.clone(), backend);
    if let Some(t) = tunnel {
        state.tunnels.lock().await.insert(connection_id.clone(), t);
    }

    Ok(connection_id)
}

#[tauri::command]
pub async fn disconnect(
    connection_id: String,
    state: State<'_, AppState>,
) -> Result<(), DbError> {
    let backend = state.connections.lock().await.remove(&connection_id);
    let disconnect_result = match backend {
        Some(backend) => backend.disconnect().await,
        None => Ok(()),
    };

    // Tunel zamykamy zawsze, nawet gdy disconnect backendu zwrocil blad
    if let Some(tunnel) = state.tunnels.lock().await.remove(&connection_id) {
        tunnel.stop();
    }

    disconnect_result
}

fn parse_engine(engine: &str) -> Result<DatabaseEngine, DbError> {
    match engine {
        "postgres" => Ok(DatabaseEngine::Postgres),
        "mssql" => Ok(DatabaseEngine::Mssql),
        "mysql" => Ok(DatabaseEngine::Mysql),
        _ => Err(DbError::from(format!("Unsupported engine: {}", engine))),
    }
}

/// Extract remote host and port from connection string based on engine type
fn extract_host_port(connection_string: &str, engine: &DatabaseEngine) -> Result<(String, u16), DbError> {
    match engine {
        DatabaseEngine::Postgres => {
            // URL format: postgresql://user:pass@host:port/db
            if connection_string.starts_with("postgresql://") || connection_string.starts_with("postgres://") {
                let url = url::Url::parse(connection_string)
                    .map_err(|e| DbError::from(format!("Invalid PostgreSQL URL: {}", e)))?;
                let host = url.host_str().unwrap_or("localhost").to_string();
                let port = url.port().unwrap_or(5432);
                return Ok((host, port));
            }
            // Key-value (`host=x port=5432`) albo .NET (`Host=x;Port=5432`)
            let pairs = parse_pg_kv(&normalize_connection_string(connection_string));
            let host = kv_get(&pairs, "host").unwrap_or_else(|| "localhost".to_string());
            let port = kv_get(&pairs, "port")
                .and_then(|p| p.parse::<u16>().ok())
                .unwrap_or(5432);
            Ok((host, port))
        }
        DatabaseEngine::Mssql => {
            // ADO.NET: Server=tcp:host,port or Server=host,port or Server=host
            let server = extract_ado_param(connection_string, "Server")
                .or_else(|| extract_ado_param(connection_string, "Data Source"))
                .unwrap_or("localhost".to_string());
            let server = server.trim_start_matches("tcp:").to_string();
            if let Some((host, port_str)) = server.rsplit_once(',') {
                let port = port_str.trim().parse::<u16>().unwrap_or(1433);
                Ok((host.to_string(), port))
            } else {
                Ok((server, 1433))
            }
        }
        DatabaseEngine::Mysql => {
            // URL format: mysql://user:pass@host:port/db
            if connection_string.contains("://") {
                let url = url::Url::parse(connection_string)
                    .map_err(|e| DbError::from(format!("Invalid MySQL URL: {}", e)))?;
                let host = url.host_str().unwrap_or("localhost").to_string();
                let port = url.port().unwrap_or(3306);
                return Ok((host, port));
            }
            // .NET: Server=x;Port=3306
            let host = extract_ado_param(connection_string, "Server")
                .or_else(|| extract_ado_param(connection_string, "Host"))
                .or_else(|| extract_ado_param(connection_string, "Data Source"))
                .unwrap_or_else(|| "localhost".to_string());
            let port = extract_ado_param(connection_string, "Port")
                .and_then(|p| p.parse::<u16>().ok())
                .unwrap_or(3306);
            Ok((host, port))
        }
    }
}

/// Rewrite connection string to point to localhost:tunnel_port
fn rewrite_connection_string(
    connection_string: &str,
    engine: &DatabaseEngine,
    new_host: &str,
    new_port: u16,
) -> String {
    match engine {
        DatabaseEngine::Postgres => {
            if connection_string.starts_with("postgresql://") || connection_string.starts_with("postgres://") {
                if let Ok(mut url) = url::Url::parse(connection_string) {
                    let _ = url.set_host(Some(new_host));
                    let _ = url.set_port(Some(new_port));
                    return url.to_string();
                }
            }
            // Key-value / .NET: normalizacja do key-value i podmiana host/port
            let mut pairs = parse_pg_kv(&normalize_connection_string(connection_string));
            pairs.retain(|(k, _)| !matches!(k.as_str(), "host" | "hostaddr" | "port"));
            pairs.push(("host".to_string(), new_host.to_string()));
            pairs.push(("port".to_string(), new_port.to_string()));
            format_pg_kv(&pairs)
        }
        DatabaseEngine::Mssql => replace_ado_params(
            connection_string,
            &["server", "data source", "address", "addr", "network address"],
            &[("Server", format!("tcp:{},{}", new_host, new_port))],
        ),
        DatabaseEngine::Mysql => {
            if let Ok(mut url) = url::Url::parse(connection_string) {
                let _ = url.set_host(Some(new_host));
                let _ = url.set_port(Some(new_port));
                return url.to_string();
            }
            // .NET fallback
            replace_ado_params(
                connection_string,
                &["server", "host", "data source", "port"],
                &[("Server", new_host.to_string()), ("Port", new_port.to_string())],
            )
        }
    }
}

/// Extract an ADO.NET parameter (semicolon-delimited, key=value)
fn extract_ado_param(s: &str, key: &str) -> Option<String> {
    let lower_key = key.to_lowercase();
    for part in s.split(';') {
        let part = part.trim();
        if let Some((k, v)) = part.split_once('=') {
            if k.trim().to_lowercase() == lower_key {
                return Some(v.trim().to_string());
            }
        }
    }
    None
}

/// Usuwa z connection stringa ADO.NET klucze `drop_keys` (bez wielkosci liter)
/// i dopisuje `add` na poczatku.
fn replace_ado_params(s: &str, drop_keys: &[&str], add: &[(&str, String)]) -> String {
    let mut parts: Vec<String> = add.iter().map(|(k, v)| format!("{}={}", k, v)).collect();
    for part in s.split(';') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        let key = trimmed.split_once('=').map(|(k, _)| k.trim().to_lowercase());
        if key.is_some_and(|k| drop_keys.contains(&k.as_str())) {
            continue;
        }
        parts.push(trimmed.to_string());
    }
    parts.join(";") + ";"
}
