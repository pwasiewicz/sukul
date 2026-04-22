use std::sync::Arc;
use tauri::State;
use uuid::Uuid;

use crate::db::mssql::MssqlBackend;
use crate::db::mysql::MysqlBackend;
use crate::db::postgres::PostgresBackend;
use crate::db::types::{DbError, SshTunnelConfig, DatabaseEngine};
use crate::db::DatabaseBackend;
use crate::ssh_tunnel::SshTunnel;
use crate::state::AppState;

#[tauri::command]
pub async fn test_connection(
    engine: String,
    connection_string: String,
    ssh_tunnel: Option<SshTunnelConfig>,
) -> Result<(), DbError> {
    let (effective_cs, tunnel) = if let Some(ref ssh_config) = ssh_tunnel {
        let engine_enum = parse_engine(&engine)?;
        let (remote_host, remote_port) = extract_host_port(&connection_string, &engine_enum)?;
        let tunnel = SshTunnel::start(ssh_config, &remote_host, remote_port)
            .await?;
        let new_cs = rewrite_connection_string(&connection_string, &engine_enum, "127.0.0.1", tunnel.local_port);
        (new_cs, Some(tunnel))
    } else {
        (connection_string.clone(), None)
    };

    let result = match engine.as_str() {
        "postgres" => PostgresBackend::test_connection(&effective_cs).await,
        "mssql" => MssqlBackend::test_connection(&effective_cs).await,
        "mysql" => MysqlBackend::test_connection(&effective_cs).await,
        _ => Err(DbError::from(format!("Unsupported engine: {}", engine))),
    };

    if let Some(t) = tunnel {
        t.stop();
    }

    result
}

#[tauri::command]
pub async fn connect(
    engine: String,
    connection_string: String,
    ssh_tunnel: Option<SshTunnelConfig>,
    state: State<'_, AppState>,
) -> Result<String, DbError> {
    let connection_id = Uuid::new_v4().to_string();

    let (effective_cs, tunnel) = if let Some(ref ssh_config) = ssh_tunnel {
        let engine_enum = parse_engine(&engine)?;
        let (remote_host, remote_port) = extract_host_port(&connection_string, &engine_enum)?;
        let tunnel = SshTunnel::start(ssh_config, &remote_host, remote_port)
            .await?;
        let new_cs = rewrite_connection_string(&connection_string, &engine_enum, "127.0.0.1", tunnel.local_port);
        (new_cs, Some(tunnel))
    } else {
        (connection_string.clone(), None)
    };

    let backend: Box<dyn DatabaseBackend> = match engine.as_str() {
        "postgres" => PostgresBackend::connect(&effective_cs).await?,
        "mssql" => MssqlBackend::connect(&effective_cs).await?,
        "mysql" => MysqlBackend::connect(&effective_cs).await?,
        _ => return Err(DbError::from(format!("Unsupported engine: {}", engine))),
    };
    let backend: Arc<dyn DatabaseBackend> = backend.into();

    let mut connections = state.connections.lock().await;
    connections.insert(connection_id.clone(), backend);

    if let Some(t) = tunnel {
        let mut tunnels = state.tunnels.lock().await;
        tunnels.insert(connection_id.clone(), t);
    }

    Ok(connection_id)
}

#[tauri::command]
pub async fn disconnect(
    connection_id: String,
    state: State<'_, AppState>,
) -> Result<(), DbError> {
    let mut connections = state.connections.lock().await;
    let backend = connections.remove(&connection_id);
    drop(connections);
    if let Some(backend) = backend {
        backend.disconnect().await?;
    }

    let mut tunnels = state.tunnels.lock().await;
    if let Some(tunnel) = tunnels.remove(&connection_id) {
        tunnel.stop();
    }

    Ok(())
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
            // Key-value format: host=x port=5432 ...
            let host = extract_kv_param(connection_string, "host").unwrap_or("localhost".to_string());
            let port = extract_kv_param(connection_string, "port")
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
            // Key-value: host=x port=3306
            let host = extract_kv_param(connection_string, "host").unwrap_or("localhost".to_string());
            let port = extract_kv_param(connection_string, "port")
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
            // Key-value format
            let mut result = connection_string.to_string();
            result = replace_kv_param(&result, "host", new_host);
            result = replace_kv_param(&result, "port", &new_port.to_string());
            result
        }
        DatabaseEngine::Mssql => {
            // Replace Server= value
            let old_server = extract_ado_param(connection_string, "Server")
                .or_else(|| extract_ado_param(connection_string, "Data Source"));
            if old_server.is_some() {
                let new_val = format!("tcp:{},{}", new_host, new_port);
                // Case-insensitive replace of the Server param
                let re = regex_lite::Regex::new(r"(?i)(Server|Data Source)\s*=\s*[^;]+").unwrap();
                re.replace(connection_string, format!("Server={}", new_val)).to_string()
            } else {
                format!("Server=tcp:{},{};{}", new_host, new_port, connection_string)
            }
        }
        DatabaseEngine::Mysql => {
            if let Ok(mut url) = url::Url::parse(connection_string) {
                let _ = url.set_host(Some(new_host));
                let _ = url.set_port(Some(new_port));
                return url.to_string();
            }
            // Key-value fallback
            let mut result = connection_string.to_string();
            result = replace_kv_param(&result, "host", new_host);
            result = replace_kv_param(&result, "port", &new_port.to_string());
            result
        }
    }
}

/// Extract a key=value parameter (case-insensitive key)
fn extract_kv_param(s: &str, key: &str) -> Option<String> {
    let lower = s.to_lowercase();
    let key_lower = key.to_lowercase();
    for part in lower.split_whitespace() {
        if part.strip_prefix(&format!("{}=", key_lower)).is_some() {
            // Get the original case value
            let start = s.to_lowercase().find(&format!("{}=", key_lower))?;
            let val_start = start + key.len() + 1;
            let rest = &s[val_start..];
            let end = rest.find(|c: char| c.is_whitespace()).unwrap_or(rest.len());
            return Some(rest[..end].to_string());
        }
    }
    None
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

/// Replace or add a key=value parameter in a space-separated string
fn replace_kv_param(s: &str, key: &str, value: &str) -> String {
    let key_lower = key.to_lowercase();
    let mut found = false;
    let parts: Vec<String> = s
        .split_whitespace()
        .map(|part| {
            if part.to_lowercase().starts_with(&format!("{}=", key_lower)) {
                found = true;
                format!("{}={}", key, value)
            } else {
                part.to_string()
            }
        })
        .collect();

    if found {
        parts.join(" ")
    } else {
        format!("{} {}={}", s.trim(), key, value)
    }
}
