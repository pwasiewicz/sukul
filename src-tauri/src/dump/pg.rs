//! pg_dump: conninfo z connection stringa polaczenia, argumenty, srodowisko,
//! rozbior `--version` i komunikatow `--verbose`.
//!
//! Logowanie: conninfo (bez hasla) w `--dbname`, haslo w tymczasowym pliku hasel
//! (`PGPASSFILE`, 0600, usuwany po zakonczeniu) - nie ma go w argumentach (widocznych
//! w `ps`) ani w srodowisku procesu. `--no-password`: przy zlym/brakujacym hasle blad
//! zamiast czekania na terminal.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use percent_encoding::percent_decode_str;
use serde::Deserialize;

use super::{
    arg_path, base_command, clear_env, program_files, write_private_temp_file, Compat, DumpContent, DumpEngine,
    DumpOptions, DumpRequest, DumpServer, DumpTool, Flavor, PreparedDump, StderrLine, ToolVersion,
};
use crate::db::postgres::{format_pg_kv, normalize_connection_string, parse_pg_kv};
use crate::db::types::DbError;
use crate::state::ConnectionSource;
use crate::version::Version;

#[derive(Debug, Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum PgDumpFormat {
    /// `-Fc`: skompresowany, do `pg_restore` (wybor obiektow, rownolegle odtwarzanie).
    Custom,
    /// `-Fd`: katalog (plik na tabele) - jedyny format z rownoleglym zrzutem (`--jobs`).
    Directory,
    /// `-Fp`: skrypt SQL do psql.
    Plain,
    /// `-Ft`: tar, do `pg_restore` (bez kompresji).
    Tar,
}

impl PgDumpFormat {
    fn compressible(self) -> bool {
        matches!(self, PgDumpFormat::Custom | PgDumpFormat::Directory)
    }
}

/// Kompresja custom/directory. lz4/zstd: pg_dump 16+ (i zbudowany z ich obsluga).
#[derive(Debug, Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum PgCompression {
    /// Domyslna pg_dump (gzip, poziom 6).
    Default,
    None,
    Gzip,
    Lz4,
    Zstd,
}

/// pg_dump z `--compress=METODA`.
const COMPRESS_METHODS_SINCE: Version = Version::new(16, 0, 0);
/// Gorny limit `--jobs` (kazdy watek = osobne polaczenie do serwera).
pub const MAX_JOBS: u32 = 16;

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
    /// Tylko custom/directory.
    pub compression: PgCompression,
    /// Tylko directory: `--jobs` (1 = bez rownoleglosci).
    pub jobs: u32,
}

pub struct PgDump;

/// `pg_dump (PostgreSQL) 16.2 (Ubuntu 16.2-1.pgdg22.04+1)` → 16.2 ("16.2").
pub fn parse_version(output: &str) -> Option<ToolVersion> {
    let line = output.lines().next()?.trim();
    let rest = line.strip_prefix("pg_dump ")?;
    let token = rest.split_whitespace().find(|t| t.starts_with(|c: char| c.is_ascii_digit()))?;
    // "17beta1", "18devel" - liczy sie prefiks liczbowy
    let version = Version::parse_dotted(token)?;
    Some(ToolVersion { flavor: Flavor::PostgreSQL, version, label: token.to_string() })
}

/// Conninfo pg_dump: parametry polaczenia bez hasla + haslo osobno.
#[derive(Debug, PartialEq)]
pub struct Conninfo {
    pub conninfo: String,
    pub password: Option<String>,
}

fn percent_decode(s: &str) -> String {
    percent_decode_str(s).decode_utf8_lossy().into_owned()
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
pub fn build_conninfo(source: &ConnectionSource, database: &str) -> Result<Conninfo, DbError> {
    let cs = source.connection_string.trim();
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

    if let Some(port) = source.tunnel_port {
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

/// Plik hasel libpq z jednym wpisem pasujacym do wszystkiego (`*:*:*:*:haslo`).
/// `None`, gdy hasla nie da sie zapisac w tym formacie (nowa linia).
pub fn passfile_line(password: &str) -> Option<String> {
    if password.contains(['\n', '\r']) {
        return None;
    }
    Some(format!("*:*:*:*:{}\n", password.replace('\\', "\\\\").replace(':', "\\:")))
}

/// Argumenty pg_dump (bez `--dbname`).
pub fn dump_args(opts: &PgDumpOptions, tool: &DumpTool, out: &Path) -> Result<Vec<OsString>, DbError> {
    let mut args: Vec<OsString> = vec!["--verbose".into(), "--no-password".into()];
    args.push(
        match opts.format {
            PgDumpFormat::Custom => "--format=custom",
            PgDumpFormat::Directory => "--format=directory",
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
    // --clean/--create w custom/tar/directory to decyzja pg_restore, nie zrzutu
    if opts.format == PgDumpFormat::Plain && opts.content != DumpContent::DataOnly {
        if opts.clean {
            args.push("--clean".into());
            args.push("--if-exists".into());
        }
        if opts.create {
            args.push("--create".into());
        }
    }
    if opts.format.compressible() {
        let methods = tool.version >= COMPRESS_METHODS_SINCE;
        let method = match opts.compression {
            PgCompression::Default => None,
            PgCompression::None => Some("0"),
            // Starszy pg_dump i tak kompresuje gzipem
            PgCompression::Gzip => methods.then_some("gzip"),
            PgCompression::Lz4 | PgCompression::Zstd if !methods => {
                return Err(DbError::from(format!(
                    "lz4/zstd compression needs pg_dump 16 or newer (this one is {}).",
                    tool.version_label
                )));
            }
            PgCompression::Lz4 => Some("lz4"),
            PgCompression::Zstd => Some("zstd"),
        };
        if let Some(m) = method {
            args.push(format!("--compress={m}").into());
        }
    }
    if opts.format == PgDumpFormat::Directory && opts.jobs > 1 {
        args.push(format!("--jobs={}", opts.jobs.min(MAX_JOBS)).into());
    }
    args.push(arg_path("--file=", out));
    Ok(args)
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
        parse_version(output)
    }

    /// pg_dump musi byc co najmniej w wersji glownej serwera (starszy odmowi:
    /// "server version mismatch"); nowszy zrzuci starszy serwer.
    fn compat(&self, tool: &DumpTool, server: &DumpServer) -> Compat {
        let need = server.version.pg_major();
        if tool.version.pg_major() < need {
            let need = need.pg_major_label();
            return Compat::incompatible(format!(
                "pg_dump {} cannot back up a PostgreSQL {} server. Use pg_dump {} or newer.",
                tool.version_label, need, need
            ));
        }
        Compat::ok()
    }

    fn prepare(&self, req: &DumpRequest) -> Result<PreparedDump, DbError> {
        let DumpOptions::Postgres(opts) = req.options else {
            return Err(DbError::from("PostgreSQL backup needs PostgreSQL options".to_string()));
        };
        let args = dump_args(opts, req.tool, req.out)?;
        let conninfo = build_conninfo(req.source, req.database)?;
        let mut cmd = base_command(Path::new(&req.tool.path));
        clear_env(&mut cmd, &["PG"], &["PGPASSFILE"]);
        let mut temp_files = Vec::new();
        if let Some(p) = &conninfo.password {
            match passfile_line(p) {
                Some(line) => {
                    let file = write_private_temp_file("sukul-pgpass", "conf", &line)?;
                    cmd.env("PGPASSFILE", file.path());
                    temp_files.push(file);
                }
                // Haslo z nowa linia nie zmiesci sie w pliku hasel - tylko srodowisko procesu
                None => {
                    cmd.env("PGPASSWORD", p);
                }
            }
        }
        // Komunikaty po angielsku - rozbior `--verbose`
        cmd.env("LC_MESSAGES", "C").env_remove("LANGUAGE");
        if std::env::var_os("LC_ALL").is_some() {
            cmd.env("LC_ALL", "C");
        }
        let mut dbname = OsString::from("--dbname=");
        dbname.push(&conninfo.conninfo);
        cmd.args(args).arg(dbname);
        Ok(PreparedDump { command: cmd, notes: Vec::new(), temp_files })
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
    use crate::dump::CompatLevel;

    fn kv(conninfo: &str, key: &str) -> Option<String> {
        parse_pg_kv(conninfo).into_iter().rev().find(|(k, _)| k == key).map(|(_, v)| v)
    }

    fn src(cs: &str, tunnel_port: Option<u16>) -> ConnectionSource {
        ConnectionSource { connection_string: cs.to_string(), tunnel_port }
    }

    fn server(v: Version) -> DumpServer {
        DumpServer { flavor: Flavor::PostgreSQL, version: v, version_label: String::new() }
    }

    fn tool(label: &str) -> DumpTool {
        DumpTool {
            path: "/usr/bin/pg_dump".into(),
            flavor: Flavor::PostgreSQL,
            version: Version::parse_dotted(label).unwrap(),
            version_label: label.into(),
        }
    }

    fn opts(format: PgDumpFormat) -> PgDumpOptions {
        PgDumpOptions {
            format,
            content: DumpContent::All,
            no_owner: true,
            no_privileges: false,
            clean: true,
            create: true,
            compression: PgCompression::Default,
            jobs: 1,
        }
    }

    fn strs(a: Vec<OsString>) -> Vec<String> {
        a.into_iter().map(|x| x.to_string_lossy().into_owned()).collect()
    }

    #[test]
    fn parses_versions() {
        let v = |s| parse_version(s).map(|t| (t.label, t.version));
        assert_eq!(v("pg_dump (PostgreSQL) 16.2\n"), Some(("16.2".into(), Version::new(16, 2, 0))));
        assert_eq!(
            v("pg_dump (PostgreSQL) 15.6 (Ubuntu 15.6-1.pgdg22.04+1)"),
            Some(("15.6".into(), Version::new(15, 6, 0)))
        );
        assert_eq!(v("pg_dump (PostgreSQL) 9.6.24"), Some(("9.6.24".into(), Version::new(9, 6, 24))));
        assert_eq!(v("pg_dump (PostgreSQL) 18beta1"), Some(("18beta1".into(), Version::new(18, 0, 0))));
        assert_eq!(v("psql (PostgreSQL) 16.2"), None);
        assert_eq!(v(""), None);
    }

    #[test]
    fn older_pg_dump_is_incompatible() {
        let t = tool("15.4");
        assert_eq!(PgDump.compat(&t, &server(Version::from_pg_num(150_010))).level, CompatLevel::Ok);
        assert_eq!(PgDump.compat(&t, &server(Version::from_pg_num(90_624))).level, CompatLevel::Ok);
        let c = PgDump.compat(&t, &server(Version::from_pg_num(160_001)));
        assert_eq!(c.level, CompatLevel::Incompatible);
        assert!(c.message.unwrap().contains("PostgreSQL 16"));
        let old = tool("9.5.25");
        let c = PgDump.compat(&old, &server(Version::from_pg_num(90_624)));
        assert!(c.message.unwrap().contains("PostgreSQL 9.6"));
    }

    #[test]
    fn password_leaves_conninfo_and_database_is_replaced() {
        let c = build_conninfo(&src("host=db.example user=app password='p w\\'x' dbname=postgres sslmode=require", None), "sales")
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
            &src("postgresql://us%40er:p%3Bw@[::1]:6543/old%20db?sslmode=verify-full&sslrootcert=/ca.pem", None),
            "new db",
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
        let c = build_conninfo(&src("Host=db;Port=5433;Database=x;Username=u;Password=;SSL Mode=VerifyFull", None), "x").unwrap();
        assert_eq!(kv(&c.conninfo, "sslmode").as_deref(), Some("verify-full"));
        assert_eq!(kv(&c.conninfo, "port").as_deref(), Some("5433"));
        // Puste haslo = brak hasla (libpq sprobuje .pgpass)
        assert_eq!(c.password, None);
    }

    #[test]
    fn tunnel_keeps_real_host_for_tls() {
        let c = build_conninfo(&src("host=db.example hostaddr=10.0.0.5 port=5432 dbname=x sslmode=verify-full", Some(40001)), "x")
            .unwrap();
        assert_eq!(kv(&c.conninfo, "host").as_deref(), Some("db.example"));
        assert_eq!(kv(&c.conninfo, "hostaddr").as_deref(), Some("127.0.0.1"));
        assert_eq!(kv(&c.conninfo, "port").as_deref(), Some("40001"));
        let c = build_conninfo(&src("dbname=x", Some(40001)), "x").unwrap();
        assert_eq!(kv(&c.conninfo, "host").as_deref(), Some("localhost"));
    }

    #[test]
    fn passfile_escapes_separators() {
        assert_eq!(passfile_line("a:b\\c").as_deref(), Some("*:*:*:*:a\\:b\\\\c\n"));
        assert_eq!(passfile_line("x\ny"), None);
    }

    #[test]
    fn plain_only_options() {
        let t = tool("16.2");
        let plain = strs(dump_args(&opts(PgDumpFormat::Plain), &t, Path::new("/b/x.sql.part")).unwrap());
        assert!(plain.contains(&"--clean".into()) && plain.contains(&"--if-exists".into()));
        assert!(plain.contains(&"--create".into()) && plain.contains(&"--no-owner".into()));
        assert!(plain.contains(&"--file=/b/x.sql.part".into()));
        let custom = strs(dump_args(&opts(PgDumpFormat::Custom), &t, Path::new("x")).unwrap());
        assert!(!custom.contains(&"--clean".into()) && !custom.contains(&"--create".into()));
        assert!(custom.contains(&"--format=custom".into()) && custom.contains(&"--no-password".into()));
    }

    #[test]
    fn compression_and_jobs() {
        let with = |format, compression, jobs| PgDumpOptions { compression, jobs, ..opts(format) };
        let a = strs(dump_args(&with(PgDumpFormat::Directory, PgCompression::Zstd, 4), &tool("16.2"), Path::new("d")).unwrap());
        assert!(a.contains(&"--format=directory".into()) && a.contains(&"--compress=zstd".into()));
        assert!(a.contains(&"--jobs=4".into()));
        // jobs tylko dla directory, kompresja nie dla plain/tar
        let a = strs(dump_args(&with(PgDumpFormat::Custom, PgCompression::None, 4), &tool("16.2"), Path::new("f")).unwrap());
        assert!(a.contains(&"--compress=0".into()) && !a.iter().any(|x| x.starts_with("--jobs")));
        let a = strs(dump_args(&with(PgDumpFormat::Plain, PgCompression::Zstd, 1), &tool("15.4"), Path::new("f")).unwrap());
        assert!(!a.iter().any(|x| x.starts_with("--compress")));
        // gzip na starym pg_dump = domyslna kompresja, lz4 = blad
        let a = strs(dump_args(&with(PgDumpFormat::Custom, PgCompression::Gzip, 1), &tool("15.4"), Path::new("f")).unwrap());
        assert!(!a.iter().any(|x| x.starts_with("--compress")));
        assert!(dump_args(&with(PgDumpFormat::Custom, PgCompression::Lz4, 1), &tool("15.4"), Path::new("f")).is_err());
        let a = strs(dump_args(&with(PgDumpFormat::Directory, PgCompression::Default, 99), &tool("16.2"), Path::new("d")).unwrap());
        assert!(a.contains(&format!("--jobs={MAX_JOBS}")));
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
