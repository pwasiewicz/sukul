//! pg_dump: conninfo z connection stringa polaczenia, argumenty, srodowisko,
//! rozbior `--version` i komunikatow `--verbose`.
//!
//! Logowanie: conninfo (bez hasla) w `--dbname`, haslo w `PGPASSWORD` tylko w
//! srodowisku procesu potomnego - nie ma go w argumentach (widocznych w `ps`) ani na
//! dysku. `--no-password`: przy zlym/brakujacym hasle blad zamiast czekania na terminal.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use serde::Deserialize;

use super::{
    arg_path, base_command, clear_env, program_files, Compat, DumpContent, DumpEngine, DumpOptions,
    DumpRequest, DumpTool, PreparedDump, StderrLine, ToolVersion,
};
use crate::db::postgres::{format_pg_kv, normalize_connection_string, parse_pg_kv};
use crate::db::types::{DbError, DumpServerInfo};

#[derive(Debug, Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum PgDumpFormat {
    /// `-Fc`: skompresowany, do `pg_restore` (wybor obiektow, rownolegle odtwarzanie).
    Custom,
    /// `-Fp`: skrypt SQL do psql.
    Plain,
    /// `-Ft`: tar, do `pg_restore`.
    Tar,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PgDumpOptions {
    pub format: PgDumpFormat,
    pub content: DumpContent,
    /// `--no-owner`: bez ALTER ... OWNER (odtworzenie na innym serwerze/koncie).
    pub no_owner: bool,
    /// `--no-privileges`: bez GRANT/REVOKE.
    pub no_privileges: bool,
    /// Tylko plain: `--clean --if-exists` (DROP przed CREATE).
    pub clean: bool,
    /// Tylko plain: `--create` (CREATE DATABASE + \connect).
    pub create: bool,
}

pub struct PgDump;

/// `pg_dump (PostgreSQL) 16.2 (Ubuntu 16.2-1.pgdg22.04+1)` → ("16.2", 160000).
/// Wersja liczbowo = wersja GLOWNA w skali server_version_num (9.6 → 90600).
pub fn parse_version(output: &str) -> Option<(String, i64)> {
    let line = output.lines().next()?.trim();
    let rest = line.strip_prefix("pg_dump ")?;
    let token = rest.split_whitespace().find(|t| t.starts_with(|c: char| c.is_ascii_digit()))?;
    // "17beta1", "18devel" - liczy sie prefiks liczbowy
    let numeric: String = token.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
    let mut parts = numeric.split('.').filter(|p| !p.is_empty()).map(|p| p.parse::<i64>().ok());
    let major = parts.next()??;
    let major_num = if major >= 10 {
        major * 10_000
    } else {
        let minor = parts.next().flatten().unwrap_or(0);
        major * 10_000 + minor * 100
    };
    Some((token.to_string(), major_num))
}

/// server_version_num → wersja glowna w tej samej skali (160002 → 160000, 90624 → 90600).
pub fn server_major_num(server_version_num: i64) -> i64 {
    if server_version_num >= 100_000 {
        server_version_num / 10_000 * 10_000
    } else {
        server_version_num / 100 * 100
    }
}

/// 160000 → "16", 90600 → "9.6".
pub fn major_label(major_num: i64) -> String {
    if major_num >= 100_000 {
        (major_num / 10_000).to_string()
    } else {
        format!("{}.{}", major_num / 10_000, major_num / 100 % 100)
    }
}

/// Conninfo pg_dump: parametry polaczenia bez hasla + haslo osobno.
#[derive(Debug, PartialEq)]
pub struct Conninfo {
    pub conninfo: String,
    pub password: Option<String>,
}

pub(crate) fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = |b: u8| (b as char).to_digit(16);
            if let (Some(h), Some(l)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// URL `postgresql://user:pass@host:port/db?opt=v` → pary key-value libpq.
fn url_to_pairs(cs: &str) -> Result<Vec<(String, String)>, DbError> {
    let url = url::Url::parse(cs).map_err(|_| {
        DbError::from("This connection URL cannot be passed to pg_dump (multi-host URLs are not supported). Use the key=value form.".to_string())
    })?;
    let mut pairs = Vec::new();
    if let Some(host) = url.host_str() {
        let host = host.trim_start_matches('[').trim_end_matches(']');
        pairs.push(("host".to_string(), percent_decode(host)));
    }
    if let Some(port) = url.port() {
        pairs.push(("port".to_string(), port.to_string()));
    }
    if !url.username().is_empty() {
        pairs.push(("user".to_string(), percent_decode(url.username())));
    }
    if let Some(p) = url.password() {
        pairs.push(("password".to_string(), percent_decode(p)));
    }
    let db = url.path().trim_start_matches('/');
    if !db.is_empty() {
        pairs.push(("dbname".to_string(), percent_decode(db)));
    }
    for (k, v) in url.query_pairs() {
        pairs.push((k.to_lowercase(), v.into_owned()));
    }
    Ok(pairs)
}

/// `sslmode` w postaci libpq (Npgsql: `VerifyFull` → `verify-full`).
fn libpq_sslmode(v: &str) -> String {
    match v.to_ascii_lowercase().replace(['-', '_'], "").as_str() {
        "verifyfull" => "verify-full".to_string(),
        "verifyca" => "verify-ca".to_string(),
        other => other.to_string(),
    }
}

fn set(pairs: &mut Vec<(String, String)>, key: &str, value: &str) {
    pairs.retain(|(k, _)| k != key);
    pairs.push((key.to_string(), value.to_string()));
}

/// Conninfo pg_dump z ORYGINALNEGO connection stringa polaczenia (URL / key-value / .NET).
///
/// Przez tunel SSH: `host` = prawdziwy host, `hostaddr=127.0.0.1`, `port` = port tunelu.
/// libpq laczy sie pod `hostaddr`, ale nazwe hosta bierze z `host` - do weryfikacji
/// certyfikatu (`verify-full`), Kerberosa i dopasowania w `.pgpass`.
pub fn build_conninfo(connection_string: &str, database: &str, tunnel_port: Option<u16>) -> Result<Conninfo, DbError> {
    let cs = connection_string.trim();
    let mut pairs = if cs.starts_with("postgres://") || cs.starts_with("postgresql://") {
        url_to_pairs(cs)?
    } else {
        parse_pg_kv(&normalize_connection_string(cs))
    };

    let password = pairs.iter().rev().find(|(k, _)| k == "password").map(|(_, v)| v.clone());
    pairs.retain(|(k, _)| k != "password");

    for (k, v) in pairs.iter_mut() {
        if k == "sslmode" {
            *v = libpq_sslmode(v);
        }
    }

    if let Some(port) = tunnel_port {
        let host = pairs
            .iter()
            .rev()
            .find(|(k, _)| k == "host")
            .map(|(_, v)| v.clone())
            .filter(|h| !h.is_empty())
            .unwrap_or_else(|| "localhost".to_string());
        pairs.retain(|(k, _)| !matches!(k.as_str(), "host" | "hostaddr" | "port"));
        pairs.push(("host".to_string(), host));
        pairs.push(("hostaddr".to_string(), "127.0.0.1".to_string()));
        pairs.push(("port".to_string(), port.to_string()));
    }

    set(&mut pairs, "dbname", database);
    if !pairs.iter().any(|(k, _)| k == "application_name") {
        pairs.push(("application_name".to_string(), "Sukul pg_dump".to_string()));
    }
    if !pairs.iter().any(|(k, _)| k == "connect_timeout") {
        pairs.push(("connect_timeout".to_string(), "20".to_string()));
    }

    Ok(Conninfo { conninfo: format_pg_kv(&pairs), password: password.filter(|p| !p.is_empty()) })
}

/// Argumenty pg_dump (bez `--dbname`).
pub fn dump_args(opts: &PgDumpOptions, out_file: &Path) -> Vec<OsString> {
    let mut args: Vec<OsString> = vec!["--verbose".into(), "--no-password".into()];
    args.push(
        match opts.format {
            PgDumpFormat::Custom => "--format=custom",
            PgDumpFormat::Plain => "--format=plain",
            PgDumpFormat::Tar => "--format=tar",
        }
        .into(),
    );
    match opts.content {
        DumpContent::All => {}
        DumpContent::SchemaOnly => args.push("--schema-only".into()),
        DumpContent::DataOnly => args.push("--data-only".into()),
    }
    if opts.no_owner {
        args.push("--no-owner".into());
    }
    if opts.no_privileges {
        args.push("--no-privileges".into());
    }
    // --clean/--create w custom/tar to decyzja pg_restore, nie zrzutu
    if opts.format == PgDumpFormat::Plain && opts.content != DumpContent::DataOnly {
        if opts.clean {
            args.push("--clean".into());
            args.push("--if-exists".into());
        }
        if opts.create {
            args.push("--create".into());
        }
    }
    args.push(arg_path("--file=", out_file));
    args
}

impl DumpEngine for PgDump {
    fn tool_name(&self) -> &'static str {
        "pg_dump"
    }

    fn exe_names(&self) -> &'static [&'static str] {
        &["pg_dump"]
    }

    /// Aplikacja z launchera nie dziedziczy PATH powloki, a Debian/RHEL/Windows trzymaja
    /// kazda wersje osobno.
    fn install_dirs(&self) -> Vec<PathBuf> {
        if cfg!(windows) {
            let mut out = Vec::new();
            for pf in program_files() {
                out.push(pf.join("PostgreSQL").join("*").join("bin"));
                // pgAdmin 4 ma wlasny pg_dump (najnowszy)
                out.push(pf.join("pgAdmin 4").join("runtime"));
                out.push(pf.join("pgAdmin 4").join("v*").join("runtime"));
            }
            if let Some(local) = std::env::var_os("LOCALAPPDATA") {
                out.push(PathBuf::from(local).join("Programs").join("pgAdmin 4").join("runtime"));
            }
            out
        } else {
            [
                "/usr/lib/postgresql/*/bin",
                "/usr/pgsql-*/bin",
                "/usr/local/pgsql/bin",
                "/usr/local/bin",
                "/opt/homebrew/bin",
                "/opt/homebrew/opt/libpq/bin",
                "/opt/homebrew/opt/postgresql@*/bin",
                "/usr/local/opt/libpq/bin",
                "/usr/local/opt/postgresql@*/bin",
                "/Applications/Postgres.app/Contents/Versions/*/bin",
            ]
            .iter()
            .map(PathBuf::from)
            .collect()
        }
    }

    fn parse_version(&self, output: &str) -> Option<ToolVersion> {
        let (version, version_num) = parse_version(output)?;
        Some(ToolVersion { version, version_num, flavor: "PostgreSQL".to_string() })
    }

    /// pg_dump musi byc co najmniej w wersji glownej serwera (starszy odmowi:
    /// "server version mismatch"); nowszy zrzuci starszy serwer.
    fn compat(&self, tool: &DumpTool, server: &DumpServerInfo) -> Compat {
        let server_major = server_major_num(server.version_num);
        if tool.version_num < server_major {
            let need = major_label(server_major);
            return Compat::incompatible(format!(
                "pg_dump {} cannot back up a PostgreSQL {} server. Use pg_dump {} or newer.",
                tool.version, need, need
            ));
        }
        Compat::ok()
    }

    fn prepare(&self, req: &DumpRequest) -> Result<PreparedDump, DbError> {
        let DumpOptions::Postgres(opts) = req.options else {
            return Err(DbError::from("PostgreSQL backup needs PostgreSQL options".to_string()));
        };
        let conninfo = build_conninfo(req.connection_string, req.database, req.tunnel_port)?;
        let mut cmd = base_command(Path::new(&req.tool.path));
        clear_env(&mut cmd, &["PG"], &["PGPASSFILE"]);
        if let Some(p) = &conninfo.password {
            cmd.env("PGPASSWORD", p);
        }
        // Komunikaty po angielsku - rozbior `--verbose`
        cmd.env("LC_MESSAGES", "C").env_remove("LANGUAGE");
        if std::env::var_os("LC_ALL").is_some() {
            cmd.env("LC_ALL", "C");
        }
        let mut dbname = OsString::from("--dbname=");
        dbname.push(&conninfo.conninfo);
        cmd.args(dump_args(opts, req.out_file)).arg(dbname);
        Ok(PreparedDump { command: cmd, notes: Vec::new(), temp_files: Vec::new() })
    }

    fn classify(&self, line: &str) -> StderrLine {
        let line = line.trim_end();
        let Some(msg) = line.strip_prefix("pg_dump: ") else {
            // Wieloliniowy komunikat serwera (np. DETAIL bez prefiksu)
            return StderrLine::Error(line.to_string());
        };
        if let Some(t) = msg.strip_prefix("dumping contents of table ") {
            return StderrLine::TableData(Some(t.trim().trim_matches('"').to_string()));
        }
        for p in ["error: ", "detail: ", "hint: ", "fatal: "] {
            if msg.starts_with(p) {
                return StderrLine::Error(msg.to_string());
            }
        }
        if let Some(w) = msg.strip_prefix("warning: ") {
            return StderrLine::Warning(w.to_string());
        }
        StderrLine::Info
    }

    fn install_hint(&self) -> &'static str {
        "Install the PostgreSQL client tools (Linux: postgresql-client / postgresql package, Windows: PostgreSQL installer or pgAdmin, macOS: brew install libpq), or point to pg_dump with Browse."
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kv(conninfo: &str, key: &str) -> Option<String> {
        parse_pg_kv(conninfo).into_iter().rev().find(|(k, _)| k == key).map(|(_, v)| v)
    }

    fn server(version_num: i64) -> DumpServerInfo {
        DumpServerInfo {
            flavor: "PostgreSQL".into(),
            version: String::new(),
            version_num,
            data_tables: 0,
            database_size: 0,
        }
    }

    #[test]
    fn parses_versions() {
        assert_eq!(parse_version("pg_dump (PostgreSQL) 16.2\n"), Some(("16.2".into(), 160_000)));
        assert_eq!(
            parse_version("pg_dump (PostgreSQL) 15.6 (Ubuntu 15.6-1.pgdg22.04+1)"),
            Some(("15.6".into(), 150_000))
        );
        assert_eq!(parse_version("pg_dump (PostgreSQL) 9.6.24"), Some(("9.6.24".into(), 90_600)));
        assert_eq!(parse_version("pg_dump (PostgreSQL) 18beta1"), Some(("18beta1".into(), 180_000)));
        assert_eq!(parse_version("psql (PostgreSQL) 16.2"), None);
        assert_eq!(parse_version(""), None);
    }

    #[test]
    fn server_major_and_labels() {
        assert_eq!(server_major_num(160_002), 160_000);
        assert_eq!(server_major_num(90_624), 90_600);
        assert_eq!(major_label(160_000), "16");
        assert_eq!(major_label(90_600), "9.6");
    }

    #[test]
    fn older_pg_dump_is_incompatible() {
        let tool = DumpTool { path: "pg_dump".into(), version: "15.4".into(), version_num: 150_000, flavor: "PostgreSQL".into() };
        assert_eq!(PgDump.compat(&tool, &server(150_010)).level, super::super::CompatLevel::Ok);
        assert_eq!(PgDump.compat(&tool, &server(90_624)).level, super::super::CompatLevel::Ok);
        let c = PgDump.compat(&tool, &server(160_001));
        assert_eq!(c.level, super::super::CompatLevel::Incompatible);
        assert!(c.message.unwrap().contains("PostgreSQL 16"));
    }

    #[test]
    fn password_leaves_conninfo_and_database_is_replaced() {
        let c = build_conninfo("host=db.example user=app password='p w\\'x' dbname=postgres sslmode=require", "sales", None)
            .unwrap();
        assert_eq!(c.password.as_deref(), Some("p w'x"));
        assert!(!c.conninfo.contains("password"), "{}", c.conninfo);
        assert_eq!(kv(&c.conninfo, "dbname").as_deref(), Some("sales"));
        assert_eq!(kv(&c.conninfo, "sslmode").as_deref(), Some("require"));
        assert_eq!(kv(&c.conninfo, "host").as_deref(), Some("db.example"));
        assert_eq!(kv(&c.conninfo, "application_name").as_deref(), Some("Sukul pg_dump"));
    }

    #[test]
    fn url_is_decoded() {
        let c = build_conninfo(
            "postgresql://us%40er:p%3Bw@[::1]:6543/old%20db?sslmode=verify-full&sslrootcert=/ca.pem",
            "new db",
            None,
        )
        .unwrap();
        assert_eq!(c.password.as_deref(), Some("p;w"));
        assert_eq!(kv(&c.conninfo, "user").as_deref(), Some("us@er"));
        assert_eq!(kv(&c.conninfo, "host").as_deref(), Some("::1"));
        assert_eq!(kv(&c.conninfo, "port").as_deref(), Some("6543"));
        assert_eq!(kv(&c.conninfo, "dbname").as_deref(), Some("new db"));
        assert_eq!(kv(&c.conninfo, "sslrootcert").as_deref(), Some("/ca.pem"));
    }

    #[test]
    fn dotnet_sslmode_becomes_libpq() {
        let c = build_conninfo("Host=db;Port=5433;Database=x;Username=u;Password=;SSL Mode=VerifyFull", "x", None).unwrap();
        assert_eq!(kv(&c.conninfo, "sslmode").as_deref(), Some("verify-full"));
        assert_eq!(kv(&c.conninfo, "port").as_deref(), Some("5433"));
        // Puste haslo = brak hasla (libpq sprobuje .pgpass)
        assert_eq!(c.password, None);
    }

    #[test]
    fn tunnel_keeps_real_host_for_tls() {
        let c = build_conninfo("host=db.example hostaddr=10.0.0.5 port=5432 dbname=x sslmode=verify-full", "x", Some(40001))
            .unwrap();
        assert_eq!(kv(&c.conninfo, "host").as_deref(), Some("db.example"));
        assert_eq!(kv(&c.conninfo, "hostaddr").as_deref(), Some("127.0.0.1"));
        assert_eq!(kv(&c.conninfo, "port").as_deref(), Some("40001"));
        let c = build_conninfo("dbname=x", "x", Some(40001)).unwrap();
        assert_eq!(kv(&c.conninfo, "host").as_deref(), Some("localhost"));
    }

    #[test]
    fn plain_only_options() {
        let opts = |format| PgDumpOptions {
            format,
            content: DumpContent::All,
            no_owner: true,
            no_privileges: false,
            clean: true,
            create: true,
        };
        let s = |a: Vec<OsString>| a.into_iter().map(|x| x.to_string_lossy().into_owned()).collect::<Vec<_>>();
        let plain = s(dump_args(&opts(PgDumpFormat::Plain), Path::new("/b/x.sql.part")));
        assert!(plain.contains(&"--clean".into()) && plain.contains(&"--if-exists".into()));
        assert!(plain.contains(&"--create".into()) && plain.contains(&"--no-owner".into()));
        assert!(plain.contains(&"--file=/b/x.sql.part".into()));
        let custom = s(dump_args(&opts(PgDumpFormat::Custom), Path::new("x")));
        assert!(!custom.contains(&"--clean".into()) && !custom.contains(&"--create".into()));
        assert!(custom.contains(&"--format=custom".into()) && custom.contains(&"--no-password".into()));
    }

    #[test]
    fn classifies_stderr() {
        assert_eq!(
            PgDump.classify("pg_dump: dumping contents of table \"public.orders\""),
            StderrLine::TableData(Some("public.orders".into()))
        );
        assert!(matches!(PgDump.classify("pg_dump: error: connection to server failed"), StderrLine::Error(_)));
        assert!(matches!(PgDump.classify("pg_dump: detail: Process 1 waits"), StderrLine::Error(_)));
        assert_eq!(PgDump.classify("pg_dump: warning: x"), StderrLine::Warning("x".into()));
        assert_eq!(PgDump.classify("pg_dump: reading extensions"), StderrLine::Info);
    }

    #[test]
    fn percent_decoding() {
        assert_eq!(percent_decode("a%20b%zz%4"), "a b%zz%4");
        assert_eq!(percent_decode("%C5%BC"), "ż");
    }
}
