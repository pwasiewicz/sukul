//! Connection string PostgreSQL: normalizacja .NET → libpq, key-value, konfiguracja TLS.

use postgres_native_tls::MakeTlsConnector;
use tokio_postgres::config::SslMode;

use crate::db::types::DbError;

/// Converts .NET/ADO.NET style connection strings to tokio-postgres format.
/// Handles: Host→host, Port→port, Database→dbname, Username/User Id→user, Password→password
/// Also handles semicolon-separated key=value pairs.
pub(crate) fn normalize_connection_string(input: &str) -> String {
    // If it looks like a postgres:// URI or already uses spaces, pass through
    if input.starts_with("postgres://") || input.starts_with("postgresql://") {
        return input.to_string();
    }

    // If it contains semicolons, it's .NET format
    if input.contains(';') {
        let mut parts = Vec::new();
        for pair in input.split(';') {
            let pair = pair.trim();
            if pair.is_empty() {
                continue;
            }
            if let Some((key, value)) = pair.split_once('=') {
                let pg_key = match key.trim().to_lowercase().as_str() {
                    "host" | "server" | "data source" => "host",
                    "port" => "port",
                    "database" | "initial catalog" => "dbname",
                    "username" | "user id" | "uid" | "user" => "user",
                    "password" | "pwd" => "password",
                    "sslmode" | "ssl mode" => "sslmode",
                    _ => continue, // skip unknown keys
                };
                // W cudzyslowie, zeby hasla ze spacjami/apostrofami przetrwaly
                let escaped = value.trim().replace('\\', "\\\\").replace('\'', "\\'");
                parts.push(format!("{}='{}'", pg_key, escaped));
            }
        }
        return parts.join(" ");
    }

    // Already in PG key-value format
    input.to_string()
}

/// Parsuje connection string w formacie key-value libpq (`host=x password='a b'`).
/// Klucze sa zwracane malymi literami.
pub(crate) fn parse_pg_kv(s: &str) -> Vec<(String, String)> {
    let chars: Vec<char> = s.chars().collect();
    let mut pairs = Vec::new();
    let mut i = 0;
    let skip_ws = |i: &mut usize| {
        while *i < chars.len() && chars[*i].is_whitespace() {
            *i += 1;
        }
    };
    loop {
        skip_ws(&mut i);
        if i >= chars.len() {
            break;
        }
        let key_start = i;
        while i < chars.len() && chars[i] != '=' && !chars[i].is_whitespace() {
            i += 1;
        }
        let key: String = chars[key_start..i].iter().collect::<String>().to_lowercase();
        skip_ws(&mut i);
        if i >= chars.len() || chars[i] != '=' {
            continue; // smiec bez '=' - pomijamy
        }
        i += 1;
        skip_ws(&mut i);
        let mut value = String::new();
        if i < chars.len() && chars[i] == '\'' {
            i += 1;
            while i < chars.len() && chars[i] != '\'' {
                if chars[i] == '\\' && i + 1 < chars.len() {
                    i += 1;
                }
                value.push(chars[i]);
                i += 1;
            }
            i += 1; // zamykajacy '
        } else {
            while i < chars.len() && !chars[i].is_whitespace() {
                if chars[i] == '\\' && i + 1 < chars.len() {
                    i += 1;
                }
                value.push(chars[i]);
                i += 1;
            }
        }
        pairs.push((key, value));
    }
    pairs
}

/// Odwrotnosc `parse_pg_kv` - kazda wartosc w cudzyslowie.
pub(crate) fn format_pg_kv(pairs: &[(String, String)]) -> String {
    pairs
        .iter()
        .map(|(k, v)| format!("{}='{}'", k, v.replace('\\', "\\\\").replace('\'', "\\'")))
        .collect::<Vec<_>>()
        .join(" ")
}

pub(crate) fn kv_get(pairs: &[(String, String)], key: &str) -> Option<String> {
    pairs.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v.clone())
}

/// Parsuje connection string (URL, key-value albo .NET) i buduje konfiguracje TLS.
///
/// Semantyka `sslmode` jak w libpq:
/// - `disable` - bez TLS
/// - `allow`/`prefer` (domyslnie) - TLS jesli serwer obsluguje, bez weryfikacji certyfikatu
/// - `require` - TLS wymagany, bez weryfikacji certyfikatu; z `sslrootcert` jak `verify-ca`
/// - `verify-ca` - TLS + weryfikacja lancucha (bez nazwy hosta)
/// - `verify-full` - TLS + weryfikacja lancucha i nazwy hosta
///
/// `sslrootcert=<plik PEM>` dodaje wlasne CA (np. Azure/RDS).
pub(super) fn parse_pg_config(connection_string: &str) -> Result<(tokio_postgres::Config, MakeTlsConnector), DbError> {
    let normalized = normalize_connection_string(connection_string);
    let (stripped, sslmode, sslrootcert) = extract_tls_params(&normalized);

    let mut config: tokio_postgres::Config = stripped.parse().map_err(|e: tokio_postgres::Error| DbError {
        message: format!("Invalid connection string: {}", e),
        code: None,
    })?;

    let (ssl_mode, verify_chain, verify_host) = tls_policy(sslmode.as_deref(), sslrootcert.is_some())?;
    config.ssl_mode(ssl_mode);

    let mut builder = native_tls::TlsConnector::builder();
    builder
        .danger_accept_invalid_certs(!verify_chain)
        .danger_accept_invalid_hostnames(!verify_host);
    if let Some(path) = sslrootcert {
        let pem = std::fs::read(&path)
            .map_err(|e| DbError::from(format!("Failed to read sslrootcert '{}': {}", path, e)))?;
        let cert = native_tls::Certificate::from_pem(&pem)
            .map_err(|e| DbError::from(format!("Invalid sslrootcert '{}': {}", path, e)))?;
        builder.add_root_certificate(cert);
    }
    let connector = builder
        .build()
        .map_err(|e| DbError::from(format!("Failed to initialize TLS: {}", e)))?;

    Ok((config, MakeTlsConnector::new(connector)))
}

/// `sslmode` → (tryb, weryfikacja lancucha, weryfikacja nazwy hosta).
fn tls_policy(sslmode: Option<&str>, has_root_cert: bool) -> Result<(SslMode, bool, bool), DbError> {
    // .NET (Npgsql) uzywa `VerifyFull`/`VerifyCA`, libpq `verify-full`/`verify-ca`
    let mode = sslmode.map(|m| m.to_ascii_lowercase().replace(['-', '_'], ""));
    Ok(match mode.as_deref() {
        None | Some("prefer") | Some("allow") => (SslMode::Prefer, false, false),
        Some("disable") => (SslMode::Disable, false, false),
        // Jak libpq: podane CA przy `require` ma byc uzyte do weryfikacji, nie pominiete po cichu
        Some("require") => (SslMode::Require, has_root_cert, false),
        Some("verifyca") => (SslMode::Require, true, false),
        Some("verifyfull") => (SslMode::Require, true, true),
        Some(other) => {
            return Err(DbError::from(format!(
                "Invalid sslmode '{}' (expected disable, allow, prefer, require, verify-ca, verify-full)",
                other
            )))
        }
    })
}

/// Wycina `sslmode`/`sslrootcert` z connection stringa - tokio-postgres nie zna
/// `verify-ca`/`verify-full` ani `sslrootcert`, wiec obslugujemy je sami.
fn extract_tls_params(cs: &str) -> (String, Option<String>, Option<String>) {
    let mut sslmode = None;
    let mut sslrootcert = None;

    if cs.starts_with("postgres://") || cs.starts_with("postgresql://") {
        if let Ok(mut url) = url::Url::parse(cs) {
            let kept: Vec<(String, String)> = url
                .query_pairs()
                .filter_map(|(k, v)| match k.as_ref() {
                    "sslmode" => {
                        sslmode = Some(v.into_owned());
                        None
                    }
                    "sslrootcert" => {
                        sslrootcert = Some(v.into_owned());
                        None
                    }
                    _ => Some((k.into_owned(), v.into_owned())),
                })
                .collect();
            if kept.is_empty() {
                url.set_query(None);
            } else {
                url.query_pairs_mut().clear().extend_pairs(kept);
            }
            return (url.to_string(), sslmode, sslrootcert);
        }
        return (cs.to_string(), None, None);
    }

    let re = regex_lite::Regex::new(r#"(?i)\b(sslmode|sslrootcert)\s*=\s*('(?:[^'\\]|\\.)*'|\S+)"#).unwrap();
    for cap in re.captures_iter(cs) {
        let value = cap[2].trim_matches('\'').to_string();
        if cap[1].eq_ignore_ascii_case("sslmode") {
            sslmode = Some(value);
        } else {
            sslrootcert = Some(value);
        }
    }
    (re.replace_all(cs, "").trim().to_string(), sslmode, sslrootcert)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn require_with_root_cert_verifies_chain() {
        assert_eq!(tls_policy(Some("require"), false).unwrap(), (SslMode::Require, false, false));
        assert_eq!(tls_policy(Some("require"), true).unwrap(), (SslMode::Require, true, false));
        assert_eq!(tls_policy(Some("VerifyFull"), false).unwrap(), (SslMode::Require, true, true));
        assert_eq!(tls_policy(None, true).unwrap(), (SslMode::Prefer, false, false));
        assert!(tls_policy(Some("bogus"), false).is_err());
    }
}
