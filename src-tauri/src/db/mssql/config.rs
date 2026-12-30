//! Connection string SQL Servera (ADO.NET albo key-value) → konfiguracja tiberius.

use std::time::Duration;
use tiberius::Config;

use crate::db::types::DbError;

/// `Command Timeout=<sekundy>` z connection stringa (tiberius pomija ten klucz).
/// Brak albo 0 = bez limitu, jak w SSMS.
pub(super) fn command_timeout(input: &str) -> Result<Option<Duration>, DbError> {
    for pair in input.split(';') {
        let Some((key, value)) = pair.split_once('=') else { continue };
        let key: String = key.chars().filter(|c| !c.is_whitespace()).collect();
        if !key.eq_ignore_ascii_case("commandtimeout") {
            continue;
        }
        let value = value.trim().trim_matches(|c| c == '\'' || c == '"');
        let secs: u32 = value.parse().map_err(|_| {
            DbError::from(format!(
                "Invalid Command Timeout '{}': expected a number of seconds (0 = no limit)",
                value
            ))
        })?;
        return Ok((secs > 0).then(|| Duration::from_secs(secs.into())));
    }
    Ok(None)
}

pub(super) fn parse_mssql_config(input: &str) -> Result<Config, DbError> {
    // Zla wartosc ma wyjsc przy laczeniu, nie dopiero przy pierwszym zapytaniu
    command_timeout(input)?;
    // If it contains semicolons, it's ADO.NET format (tiberius native)
    if input.contains(';') {
        // Poza Windows tiberius (bez winauth/gssapi) po cichu zrobilby z tego logowanie SQL
        // z pustym loginem - lepiej od razu powiedziec, o co chodzi
        #[cfg(not(windows))]
        if uses_integrated_security(input) {
            return Err(DbError {
                message: "Windows authentication (Integrated Security) is only supported on Windows. \
                          Use SQL Server authentication (User Id/Password)."
                    .to_string(),
                code: None,
            });
        }
        return Config::from_ado_string(input).map_err(|e| DbError {
            message: format!("Invalid SQL Server connection string: {}", e),
            code: None,
        });
    }

    // Try to convert PG-style key=value to ADO.NET format
    let mut parts = Vec::new();
    for pair in input.split_whitespace() {
        if let Some((key, value)) = pair.split_once('=') {
            let ado_key = match key.to_lowercase().as_str() {
                "host" | "server" => "Server",
                "database" | "dbname" => "Database",
                "user" | "username" | "user id" | "uid" => "User Id",
                "password" | "pwd" => "Password",
                _ => continue,
            };
            parts.push(format!("{}={}", ado_key, value));
        }
    }
    if parts.is_empty() {
        return Err(DbError {
            message: "Invalid connection string. Expected format: \
                 Server=tcp:hostname,port;Database=db;User Id=user;Password=pass;TrustServerCertificate=true;"
                .to_string(),
            code: None,
        });
    }
    let ado_string = parts.join(";") + ";";
    Config::from_ado_string(&ado_string).map_err(|e| DbError {
        message: format!("Invalid connection string: {}", e),
        code: None,
    })
}

/// `Integrated Security` / `Trusted_Connection` = true|yes|sspi w stringu ADO.NET
#[cfg(not(windows))]
fn uses_integrated_security(input: &str) -> bool {
    input.split(';').any(|pair| {
        let Some((key, value)) = pair.split_once('=') else { return false };
        let key: String = key.chars().filter(|c| !c.is_whitespace() && *c != '_').collect();
        let value = value.trim().trim_matches(|c| c == '\'' || c == '"');
        matches!(key.to_lowercase().as_str(), "integratedsecurity" | "trustedconnection")
            && matches!(value.to_lowercase().as_str(), "true" | "yes" | "sspi")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_timeout_from_connection_string() {
        let get = |s: &str| command_timeout(s).unwrap();
        assert_eq!(get("Server=h;User Id=sa;Password=x;"), None);
        assert_eq!(get("Server=h;Command Timeout=0;"), None);
        assert_eq!(get("Server=h;Command Timeout=120;"), Some(Duration::from_secs(120)));
        assert_eq!(get("Server=h;commandtimeout = '5'"), Some(Duration::from_secs(5)));
        assert!(command_timeout("Server=h;Command Timeout=abc;").is_err());
        assert!(parse_mssql_config("Server=h;User Id=sa;Password=x;Command Timeout=-1;").is_err());
        assert!(parse_mssql_config("Server=h;User Id=sa;Password=x;Command Timeout=60;").is_ok());
    }

    #[cfg(not(windows))]
    #[test]
    fn integrated_security_rejected_outside_windows() {
        for s in [
            "Server=tcp:h,1433;Integrated Security=true;",
            "Server=h;Trusted_Connection=yes;",
            "Server=h;IntegratedSecurity='SSPI';",
        ] {
            let err = parse_mssql_config(s).expect_err(s);
            assert!(err.message.contains("only supported on Windows"), "{s}");
        }
        assert!(parse_mssql_config("Server=h;Integrated Security=false;User Id=sa;Password=x;").is_ok());
        assert!(parse_mssql_config("Server=h;User Id=sa;Password=x;").is_ok());
    }
}
