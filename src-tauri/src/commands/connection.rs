use std::sync::Arc;
use tauri::{Manager, State};
use uuid::Uuid;

use crate::db::mssql::MssqlBackend;
use crate::db::mysql::MysqlBackend;
use crate::db::postgres::{format_pg_kv, kv_get, normalize_connection_string, parse_pg_kv, PostgresBackend};
use crate::db::types::{DbError, SshTunnelConfig, DatabaseEngine};
use crate::commands::workspace::split_ado_pairs;
use crate::db::DatabaseBackend;
use crate::ssh_tunnel::SshTunnel;
use crate::state::{AppState, ConnectionSource};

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
    state
        .sources
        .lock()
        .await
        .insert(connection_id.clone(), ConnectionSource { connection_string });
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
    state.sources.lock().await.remove(&connection_id);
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

/// Extract an ADO.NET parameter (semicolon-delimited, key=value; `;` w wartosci w '...'/"..." nie dzieli)
fn extract_ado_param(s: &str, key: &str) -> Option<String> {
    let lower_key = key.to_lowercase();
    for part in split_ado_pairs(s) {
        if let Some((k, v)) = part.trim().split_once('=') {
            if k.trim().to_lowercase() == lower_key {
                return Some(unquote_ado(v.trim()));
            }
        }
    }
    None
}

/// Wartosc ADO.NET w '...' albo "..." (podwojony cudzyslow = literal) → tekst.
fn unquote_ado(v: &str) -> String {
    for q in ['\'', '"'] {
        if v.len() >= 2 && v.starts_with(q) && v.ends_with(q) {
            return v[1..v.len() - 1].replace(&format!("{q}{q}"), &q.to_string());
        }
    }
    v.to_string()
}

/// Usuwa z connection stringa ADO.NET klucze `drop_keys` (bez wielkosci liter)
/// i dopisuje `add` na poczatku.
fn replace_ado_params(s: &str, drop_keys: &[&str], add: &[(&str, String)]) -> String {
    let mut parts: Vec<String> = add.iter().map(|(k, v)| format!("{}={}", k, v)).collect();
    for part in split_ado_pairs(s) {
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

#[cfg(test)]
mod tests {
    use super::*;

    const PG: DatabaseEngine = DatabaseEngine::Postgres;
    const MS: DatabaseEngine = DatabaseEngine::Mssql;
    const MY: DatabaseEngine = DatabaseEngine::Mysql;

    fn host_port(cs: &str, engine: &DatabaseEngine) -> (String, u16) {
        extract_host_port(cs, engine).unwrap()
    }

    #[test]
    fn host_port_postgres() {
        assert_eq!(host_port("postgresql://u:p@db.example:6543/x", &PG), ("db.example".into(), 6543));
        assert_eq!(host_port("postgres://db.example/x", &PG), ("db.example".into(), 5432));
        assert_eq!(host_port("host=db.example port=6000 dbname=x", &PG), ("db.example".into(), 6000));
        assert_eq!(host_port("Host=db.example;Port=6001;Database=x", &PG), ("db.example".into(), 6001));
        assert_eq!(host_port("dbname=x", &PG), ("localhost".into(), 5432));
        assert!(extract_host_port("postgresql://[bad", &PG).is_err());
    }

    #[test]
    fn host_port_mssql() {
        assert_eq!(host_port("Server=tcp:sql.local,1444;Database=x;", &MS), ("sql.local".into(), 1444));
        assert_eq!(host_port("Data Source=sql.local;User Id=u", &MS), ("sql.local".into(), 1433));
        assert_eq!(host_port("server = sql.local , 1500 ;", &MS), ("sql.local ".into(), 1500));
        assert_eq!(host_port("Server='tcp:sql.local,1444';", &MS), ("sql.local".into(), 1444));
    }

    #[test]
    fn host_port_mysql() {
        assert_eq!(host_port("mysql://u@my.local:3307/db", &MY), ("my.local".into(), 3307));
        assert_eq!(host_port("mysql://my.local", &MY), ("my.local".into(), 3306));
        assert_eq!(host_port("Server=my.local;Port=3310;Database=db", &MY), ("my.local".into(), 3310));
    }

    #[test]
    fn rewrite_postgres_url_keeps_credentials_and_options() {
        let out = rewrite_connection_string("postgresql://u:p%3Bw@db.example:6543/x?sslmode=require", &PG, "localhost", 40000);
        assert_eq!(out, "postgresql://u:p%3Bw@localhost:40000/x?sslmode=require");
    }

    #[test]
    fn rewrite_postgres_key_value_replaces_host_and_hostaddr() {
        let out = rewrite_connection_string(
            "host=db.example hostaddr=10.0.0.1 port=6543 dbname=x password='a b\\'c'",
            &PG,
            "localhost",
            40000,
        );
        let pairs = parse_pg_kv(&out);
        assert_eq!(kv_get(&pairs, "host").as_deref(), Some("localhost"));
        assert_eq!(kv_get(&pairs, "port").as_deref(), Some("40000"));
        assert_eq!(kv_get(&pairs, "hostaddr"), None);
        assert_eq!(kv_get(&pairs, "password").as_deref(), Some("a b'c"));
        assert_eq!(kv_get(&pairs, "dbname").as_deref(), Some("x"));
    }

    #[test]
    fn rewrite_postgres_dotnet_becomes_key_value() {
        let out = rewrite_connection_string("Host=db.example;Port=6543;Database=x;Password=p w", &PG, "localhost", 40000);
        let pairs = parse_pg_kv(&out);
        assert_eq!(kv_get(&pairs, "host").as_deref(), Some("localhost"));
        assert_eq!(kv_get(&pairs, "port").as_deref(), Some("40000"));
        assert_eq!(kv_get(&pairs, "password").as_deref(), Some("p w"));
    }

    #[test]
    fn rewrite_mssql_replaces_every_server_synonym() {
        let out = rewrite_connection_string(
            "Data Source=sql.local,1444;Address=x;Database=db;User Id=u;Password=p;",
            &MS,
            "localhost",
            40000,
        );
        assert_eq!(out, "Server=tcp:localhost,40000;Database=db;User Id=u;Password=p;");
    }

    #[test]
    fn rewrite_mssql_keeps_quoted_password_intact() {
        // Formularz cytuje hasla z `;` ('...' z podwojonym ')
        let cs = "Server=tcp:sql.local,1433;Password='a; b''c';Database=db;";
        let out = rewrite_connection_string(cs, &MS, "localhost", 40000);
        assert_eq!(out, "Server=tcp:localhost,40000;Password='a; b''c';Database=db;");
        let cfg = tiberius::Config::from_ado_string(&out).unwrap();
        assert_eq!(cfg.get_addr(), "localhost:40000");
    }

    #[test]
    fn rewrite_mssql_ignores_server_inside_quoted_value() {
        let cs = "Server=tcp:sql.local,1433;Password='x;Server=evil';";
        assert_eq!(host_port(cs, &MS), ("sql.local".into(), 1433));
        let out = rewrite_connection_string(cs, &MS, "localhost", 40000);
        assert_eq!(out, "Server=tcp:localhost,40000;Password='x;Server=evil';");
    }

    #[test]
    fn rewrite_mysql_url_and_key_value() {
        assert_eq!(
            rewrite_connection_string("mysql://u:p%40@my.local:3307/db?require_ssl=true", &MY, "localhost", 40000),
            "mysql://u:p%40@localhost:40000/db?require_ssl=true"
        );
        assert_eq!(
            rewrite_connection_string("Server=my.local;Port=3307;Database=db;Uid=u", &MY, "localhost", 40000),
            "Server=localhost;Port=40000;Database=db;Uid=u;"
        );
    }
}
