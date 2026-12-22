//! Backup bazy PostgreSQL przez zewnetrzny `pg_dump` - czesc bez procesu:
//! wykrywanie binarki i jej wersji, conninfo z connection stringa polaczenia,
//! argumenty, srodowisko i rozbior komunikatow `--verbose`.
//!
//! Logowanie: conninfo (bez hasla) w `--dbname`, haslo w `PGPASSWORD` tylko w
//! srodowisku procesu potomnego - nie ma go w argumentach (widocznych w `ps`) ani na
//! dysku. `--no-password`: przy zlym/brakujacym hasle blad zamiast czekania na terminal.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::db::postgres::{format_pg_kv, normalize_connection_string, parse_pg_kv};
use crate::db::types::DbError;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const EXE: &str = if cfg!(windows) { "pg_dump.exe" } else { "pg_dump" };

/// Wykryta (albo wskazana) binarka pg_dump.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PgDumpTool {
    pub path: String,
    /// Wersja z `--version`, np. "16.2".
    pub version: String,
    /// Wersja glowna w skali server_version_num: 160000, 90600.
    pub major_num: i32,
}

/// `pg_dump (PostgreSQL) 16.2 (Ubuntu 16.2-1.pgdg22.04+1)` → ("16.2", 160000).
/// Tylko wyjscie samego pg_dump (nie psql/pg_dumpall wskazanych przez pomylke).
pub fn parse_version(output: &str) -> Option<(String, i32)> {
    let line = output.lines().next()?.trim();
    let rest = line.strip_prefix("pg_dump ")?;
    let token = rest.split_whitespace().find(|t| t.starts_with(|c: char| c.is_ascii_digit()))?;
    // "17beta1", "18devel" - liczy sie prefiks liczbowy
    let numeric: String = token.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
    let mut parts = numeric.split('.').filter(|p| !p.is_empty()).map(|p| p.parse::<i32>().ok());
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
pub fn server_major_num(server_version_num: i32) -> i32 {
    if server_version_num >= 100_000 {
        server_version_num / 10_000 * 10_000
    } else {
        server_version_num / 100 * 100
    }
}

/// 160000 → "16", 90600 → "9.6".
pub fn major_label(major_num: i32) -> String {
    if major_num >= 100_000 {
        (major_num / 10_000).to_string()
    } else {
        format!("{}.{}", major_num / 10_000, major_num / 100 % 100)
    }
}

/// pg_dump musi byc co najmniej w wersji serwera (starszy odmowi: "server version mismatch").
pub fn check_compatible(tool: &PgDumpTool, server_version_num: i32) -> Result<(), DbError> {
    let server = server_major_num(server_version_num);
    if tool.major_num < server {
        return Err(DbError::from(format!(
            "pg_dump {} cannot back up a PostgreSQL {} server. Install pg_dump {} or newer (newer versions can dump older servers) and select it in the dialog.",
            tool.version,
            major_label(server),
            major_label(server)
        )));
    }
    Ok(())
}

/// Wzorzec sciezki z `*` w segmentach (`/usr/lib/postgresql/*/bin`) → istniejace katalogi.
fn glob_dirs(pattern: &Path) -> Vec<PathBuf> {
    let mut current = vec![PathBuf::new()];
    for comp in pattern.components() {
        let seg = comp.as_os_str().to_string_lossy();
        let mut next = Vec::new();
        if let Some((prefix, suffix)) = seg.split_once('*') {
            for base in &current {
                let Ok(entries) = std::fs::read_dir(base) else { continue };
                for e in entries.flatten() {
                    let name = e.file_name().to_string_lossy().to_string();
                    if name.len() >= prefix.len() + suffix.len() && name.starts_with(prefix) && name.ends_with(suffix) {
                        next.push(base.join(&name));
                    }
                }
            }
        } else {
            next = current.iter().map(|b| b.join(comp.as_os_str())).collect();
        }
        current = next;
    }
    current.into_iter().filter(|p| p.is_dir()).collect()
}

/// Katalogi, w ktorych zwykle jest pg_dump: PATH + typowe instalacje (aplikacja z
/// launchera nie dziedziczy PATH powloki, a Debian/RHEL/Windows trzymaja kazda wersje osobno).
fn candidate_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    let mut patterns: Vec<PathBuf> = Vec::new();
    if cfg!(windows) {
        for var in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"] {
            if let Some(pf) = std::env::var_os(var) {
                let pf = PathBuf::from(pf);
                patterns.push(pf.join("PostgreSQL").join("*").join("bin"));
                // pgAdmin 4 ma wlasny pg_dump (najnowszy)
                patterns.push(pf.join("pgAdmin 4").join("runtime"));
                patterns.push(pf.join("pgAdmin 4").join("v*").join("runtime"));
            }
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            patterns.push(PathBuf::from(local).join("Programs").join("pgAdmin 4").join("runtime"));
        }
    } else {
        for p in [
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
        ] {
            patterns.push(PathBuf::from(p));
        }
    }
    for p in patterns {
        dirs.extend(glob_dirs(&p));
    }
    dirs
}

fn command(path: &Path) -> tokio::process::Command {
    #[allow(unused_mut)]
    let mut cmd = tokio::process::Command::new(path);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

/// Uruchamia `<path> --version` i sprawdza, ze to pg_dump.
pub async fn probe(path: &Path) -> Result<PgDumpTool, DbError> {
    let mut cmd = command(path);
    cmd.arg("--version")
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_secs(10), cmd.output())
        .await
        .map_err(|_| DbError::from(format!("{} did not respond to --version", path.display())))?
        .map_err(|e| DbError::from(format!("Cannot run {}: {}", path.display(), e)))?;
    let text = String::from_utf8_lossy(&out.stdout);
    let (version, major_num) = parse_version(&text)
        .ok_or_else(|| DbError::from(format!("{} is not pg_dump ({})", path.display(), text.trim())))?;
    Ok(PgDumpTool { path: path.to_string_lossy().into_owned(), version, major_num })
}

/// Wszystkie znalezione pg_dump, od najnowszego. Ta sama binarka pod kilkoma
/// sciezkami (symlinki) liczona raz.
pub async fn discover() -> Vec<PgDumpTool> {
    let mut seen = std::collections::HashSet::new();
    let mut tools = Vec::new();
    for dir in candidate_dirs() {
        let exe = dir.join(EXE);
        if !exe.is_file() {
            continue;
        }
        let key = std::fs::canonicalize(&exe).unwrap_or_else(|_| exe.clone());
        if !seen.insert(key) {
            continue;
        }
        if let Ok(tool) = probe(&exe).await {
            tools.push(tool);
        }
    }
    // Najnowszy pierwszy; przy rownej wersji kolejnosc wykrycia (PATH przed reszta)
    tools.sort_by_key(|t| std::cmp::Reverse(t.major_num));
    tools
}

/// Conninfo dla pg_dump: parametry polaczenia bez hasla + haslo osobno.
#[derive(Debug, PartialEq)]
pub struct Conninfo {
    pub conninfo: String,
    pub password: Option<String>,
}

fn percent_decode(s: &str) -> String {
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

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum DumpFormat {
    /// `-Fc`: skompresowany, do `pg_restore` (wybor obiektow, rownolegle odtwarzanie).
    Custom,
    /// `-Fp`: skrypt SQL do psql.
    Plain,
    /// `-Ft`: tar, do `pg_restore`.
    Tar,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum DumpContent {
    All,
    SchemaOnly,
    DataOnly,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DumpOptions {
    pub format: DumpFormat,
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

/// Argumenty pg_dump (bez `--dbname`, ktory dokleja wywolujacy).
pub fn dump_args(opts: &DumpOptions, out_file: &Path) -> Vec<OsString> {
    let mut args: Vec<OsString> = vec!["--verbose".into(), "--no-password".into()];
    args.push(
        match opts.format {
            DumpFormat::Custom => "--format=custom",
            DumpFormat::Plain => "--format=plain",
            DumpFormat::Tar => "--format=tar",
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
    if opts.format == DumpFormat::Plain {
        if opts.clean && opts.content != DumpContent::DataOnly {
            args.push("--clean".into());
            args.push("--if-exists".into());
        }
        if opts.create && opts.content != DumpContent::DataOnly {
            args.push("--create".into());
        }
    }
    let mut file = OsString::from("--file=");
    file.push(out_file.as_os_str());
    args.push(file);
    args
}

/// Polecenie pg_dump z odizolowanym srodowiskiem: bez zmiennych `PG*` aplikacji (poza
/// `PGPASSFILE`) - polaczenie ma byc dokladnie takie jak w aplikacji, ktora ich nie czyta;
/// komunikaty po angielsku (rozbior `--verbose`).
pub fn dump_command(tool: &Path, conninfo: &Conninfo, args: Vec<OsString>) -> tokio::process::Command {
    let mut cmd = command(tool);
    for (key, _) in std::env::vars_os() {
        if let Some(k) = key.to_str() {
            if k.to_ascii_uppercase().starts_with("PG") && !k.eq_ignore_ascii_case("PGPASSFILE") {
                cmd.env_remove(&key);
            }
        }
    }
    if let Some(p) = &conninfo.password {
        cmd.env("PGPASSWORD", p);
    }
    cmd.env("LC_MESSAGES", "C").env_remove("LANGUAGE");
    if std::env::var_os("LC_ALL").is_some() {
        cmd.env("LC_ALL", "C");
    }
    let mut dbname = OsString::from("--dbname=");
    dbname.push(&conninfo.conninfo);
    cmd.args(args).arg(dbname);
    cmd
}

/// Linia stderr pg_dump.
#[derive(Debug, PartialEq)]
pub enum StderrLine {
    /// `dumping contents of table "public.t"` - postep.
    Table(String),
    /// `error:` / `detail:` / `hint:` albo kontynuacja komunikatu serwera.
    Error(String),
    Warning(String),
    /// Pozostale komunikaty `--verbose`.
    Info(String),
}

pub fn classify(line: &str) -> StderrLine {
    let line = line.trim_end();
    let Some(msg) = line.strip_prefix("pg_dump: ") else {
        // Wieloliniowy komunikat serwera (np. DETAIL bez prefiksu)
        return StderrLine::Error(line.to_string());
    };
    if let Some(t) = msg.strip_prefix("dumping contents of table ") {
        return StderrLine::Table(t.trim().trim_matches('"').to_string());
    }
    for p in ["error: ", "detail: ", "hint: ", "fatal: "] {
        if msg.starts_with(p) {
            return StderrLine::Error(msg.to_string());
        }
    }
    if let Some(w) = msg.strip_prefix("warning: ") {
        return StderrLine::Warning(w.to_string());
    }
    StderrLine::Info(msg.to_string())
}

/// Plik roboczy obok docelowego: zrzut trafia do `<plik>.part`, a pod docelowa nazwe
/// dopiero po sukcesie - przerwany zrzut nie nadpisze poprzedniego dobrego backupu.
pub fn part_path(output: &Path) -> PathBuf {
    let mut s = output.as_os_str().to_os_string();
    s.push(".part");
    PathBuf::from(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kv(conninfo: &str, key: &str) -> Option<String> {
        parse_pg_kv(conninfo).into_iter().rev().find(|(k, _)| k == key).map(|(_, v)| v)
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
    fn older_pg_dump_is_rejected() {
        let tool = PgDumpTool { path: "pg_dump".into(), version: "15.4".into(), major_num: 150_000 };
        assert!(check_compatible(&tool, 150_010).is_ok());
        assert!(check_compatible(&tool, 90_624).is_ok());
        let err = check_compatible(&tool, 160_001).unwrap_err();
        assert!(err.message.contains("PostgreSQL 16"), "{}", err.message);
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
        let opts = |format| DumpOptions {
            format,
            content: DumpContent::All,
            no_owner: true,
            no_privileges: false,
            clean: true,
            create: true,
        };
        let s = |a: Vec<OsString>| a.into_iter().map(|x| x.to_string_lossy().into_owned()).collect::<Vec<_>>();
        let plain = s(dump_args(&opts(DumpFormat::Plain), Path::new("/b/x.sql.part")));
        assert!(plain.contains(&"--clean".into()) && plain.contains(&"--if-exists".into()));
        assert!(plain.contains(&"--create".into()) && plain.contains(&"--no-owner".into()));
        assert!(plain.contains(&"--file=/b/x.sql.part".into()));
        let custom = s(dump_args(&opts(DumpFormat::Custom), Path::new("x")));
        assert!(!custom.contains(&"--clean".into()) && !custom.contains(&"--create".into()));
        assert!(custom.contains(&"--format=custom".into()) && custom.contains(&"--no-password".into()));
    }

    #[test]
    fn classifies_stderr() {
        assert_eq!(
            classify("pg_dump: dumping contents of table \"public.orders\""),
            StderrLine::Table("public.orders".into())
        );
        assert!(matches!(classify("pg_dump: error: connection to server failed"), StderrLine::Error(_)));
        assert!(matches!(classify("pg_dump: detail: Process 1 waits"), StderrLine::Error(_)));
        assert_eq!(classify("pg_dump: warning: x"), StderrLine::Warning("x".into()));
        assert!(matches!(classify("pg_dump: reading extensions"), StderrLine::Info(_)));
    }

    #[test]
    fn percent_decoding() {
        assert_eq!(percent_decode("a%20b%zz%4"), "a b%zz%4");
        assert_eq!(percent_decode("%C5%BC"), "ż");
    }
}
