//! mysqldump / mariadb-dump: plik opcji z danymi logowania, argumenty, srodowisko,
//! rozbior `--version` (MySQL vs MariaDB) i komunikatow `--verbose`.
//!
//! Logowanie: tymczasowy plik opcji (`--defaults-file`, prawa 0600, usuwany przy dropie
//! `TempFile`) - haslo nie trafia do argumentow (widocznych w `ps`), a `MYSQL_PWD`
//! jest przestarzale. `--defaults-file` (nie `-extra-`): bez ~/.my.cnf uzytkownika -
//! polaczenie takie jak w aplikacji. Parametry polaczenia z tego samego parsera co
//! backend (`parse_mysql_opts`), wiec URL i key-value znacza to samo.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use serde::Deserialize;

use super::{
    arg_path, base_command, clear_env, program_files, write_private_temp_file, Compat, DumpContent, DumpEngine,
    DumpOptions, DumpRequest, DumpServer, DumpTool, Flavor, PreparedDump, StderrLine, ToolVersion,
};
use crate::db::mysql::parse_mysql_opts;
use crate::db::types::DbError;
use crate::state::ConnectionSource;
use crate::version::Version;

/// mysqldump z `--compression-algorithms` (zstd); starsze i MariaDB: `--compress` (zlib).
const COMPRESSION_ALGORITHMS_SINCE: Version = Version::new(8, 0, 18);
/// mysqldump z `--set-gtid-purged`.
const GTID_PURGED_SINCE: Version = Version::new(5, 6, 0);
/// mysqldump/serwer z COLUMN_STATISTICS.
const COLUMN_STATISTICS_SINCE: Version = Version::new(8, 0, 0);

#[derive(Debug, Clone, Deserialize)]
pub struct MysqlDumpOptions {
    pub content: DumpContent,
    /// `--routines`: procedury i funkcje.
    pub routines: bool,
    /// `--events`: zdarzenia harmonogramu (wymaga uprawnienia EVENT).
    pub events: bool,
    /// `--single-transaction`: spojny snapshot InnoDB bez blokowania tabel.
    pub single_transaction: bool,
    /// `--databases`: CREATE DATABASE + USE na poczatku pliku.
    pub create_database: bool,
    /// Kompresja ruchu klient-serwer (wolne lacze, tunel SSH).
    pub compress: bool,
}

pub struct MysqlDump;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum SslMode {
    Disabled,
    /// TLS bez weryfikacji certyfikatu.
    Required,
    VerifyCa,
    VerifyIdentity,
}

/// Parametry polaczenia dla pliku opcji.
#[derive(Debug, PartialEq)]
pub struct MysqlConn {
    pub host: String,
    pub port: u16,
    pub user: Option<String>,
    pub password: Option<String>,
    /// Bez wlasnego CA: parser aplikacji (`parse_mysql_opts`) go nie ustawia - tak samo
    /// jak polaczenie aplikacji, klient uzyje systemowych CA.
    pub ssl: SslMode,
}

/// Pierwsza linia `--version`:
/// - MySQL 8+:   `mysqldump  Ver 8.0.36 for Linux on x86_64 (MySQL Community Server - GPL)`
/// - MySQL 5.7:  `mysqldump  Ver 10.13 Distrib 5.7.44, for Linux (x86_64)`
/// - MariaDB 10: `mysqldump  Ver 10.19 Distrib 10.11.6-MariaDB, for debian-linux-gnu (x86_64)`
/// - MariaDB 11: `mariadb-dump from 11.4.2-MariaDB, client 10.19 for Linux (x86_64)`
pub fn parse_version(output: &str) -> Option<ToolVersion> {
    let line = output.lines().next()?.trim();
    let lower = line.to_ascii_lowercase();
    if !(lower.starts_with("mysqldump") || lower.starts_with("mariadb-dump")) {
        return None;
    }
    let after = |marker: &str| line.find(marker).map(|i| &line[i + marker.len()..]);
    let token = after("Distrib ")
        .or_else(|| after(" from "))
        .or_else(|| after("Ver "))?
        .split(|c: char| c == ',' || c.is_whitespace())
        .find(|t| !t.is_empty())?;
    let version = Version::parse_dotted(token)?;
    let label: String = token.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
    let flavor = if line.contains("MariaDB") { Flavor::MariaDB } else { Flavor::MySQL };
    Some(ToolVersion { flavor, version, label })
}

/// Parametry polaczenia z ORYGINALNEGO connection stringa (+ uwagi dla uzytkownika).
/// Przez tunel: 127.0.0.1:port tunelu; nazwy hosta nie da sie wtedy zweryfikowac
/// (klient MySQL nie ma odpowiednika `hostaddr` z libpq) - VERIFY_IDENTITY → VERIFY_CA.
pub fn connection_from(source: &ConnectionSource) -> Result<(MysqlConn, Vec<String>), DbError> {
    let opts = parse_mysql_opts(source.connection_string.trim())?;
    let mut notes = Vec::new();
    let mut ssl = match opts.ssl_opts() {
        None => SslMode::Disabled,
        Some(s) if s.accept_invalid_certs() => SslMode::Required,
        Some(s) if s.skip_domain_validation() => SslMode::VerifyCa,
        Some(_) => SslMode::VerifyIdentity,
    };
    let (host, port) = match source.tunnel_port {
        Some(p) => {
            if ssl == SslMode::VerifyIdentity {
                ssl = SslMode::VerifyCa;
                notes.push(
                    "Through the SSH tunnel the server certificate was verified without its host name (VERIFY_CA).".to_string(),
                );
            }
            ("127.0.0.1".to_string(), p)
        }
        None => (opts.ip_or_hostname().to_string(), opts.tcp_port()),
    };
    Ok((
        MysqlConn {
            host,
            port,
            user: opts.user().map(str::to_string),
            password: opts.pass().filter(|p| !p.is_empty()).map(str::to_string),
            ssl,
        },
        notes,
    ))
}

/// Wartosc w pliku opcji: w cudzyslowie, z sekwencjami `\\`, `\"`, `\n`, `\r`, `\t`
/// (interpretowanymi przez parser plikow opcji MySQL/MariaDB) - `#` i spacje bezpieczne.
fn cnf_value(v: &str) -> String {
    let escaped = v
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
        .replace('\r', "\\r")
        .replace('\t', "\\t");
    format!("\"{escaped}\"")
}

/// Plik opcji `[client]`. Tylko opcje znane mysqldump/mariadb-dump (nieznana = blad).
/// TLS: MySQL `ssl-mode`, MariaDB `ssl` + `ssl-verify-server-cert` (bez trybu "tylko CA").
pub fn options_file(conn: &MysqlConn, tool_flavor: Flavor) -> String {
    let mut s = String::from("[client]\n");
    s += &format!("host={}\n", cnf_value(&conn.host));
    s += &format!("port={}\n", conn.port);
    // localhost w kliencie MySQL = gniazdo unix; aplikacja laczy sie po TCP
    s += "protocol=TCP\n";
    if let Some(u) = &conn.user {
        s += &format!("user={}\n", cnf_value(u));
    }
    if let Some(p) = &conn.password {
        s += &format!("password={}\n", cnf_value(p));
    }
    if tool_flavor == Flavor::MariaDB {
        match conn.ssl {
            SslMode::Disabled => s += "skip-ssl\n",
            SslMode::Required => s += "ssl\ndisable-ssl-verify-server-cert\n",
            SslMode::VerifyCa | SslMode::VerifyIdentity => s += "ssl\nssl-verify-server-cert\n",
        }
    } else {
        let mode = match conn.ssl {
            SslMode::Disabled => "DISABLED",
            SslMode::Required => "REQUIRED",
            SslMode::VerifyCa => "VERIFY_CA",
            SslMode::VerifyIdentity => "VERIFY_IDENTITY",
        };
        s += &format!("ssl-mode={mode}\n");
    }
    s
}

/// Argumenty po `--defaults-file` (ten musi byc pierwszy).
pub fn dump_args(
    opts: &MysqlDumpOptions,
    tool: &DumpTool,
    server: &DumpServer,
    database: &str,
    out_file: &Path,
) -> Vec<OsString> {
    let mysql_tool = tool.flavor == Flavor::MySQL;
    let mut args: Vec<OsString> = vec![
        "--verbose".into(),
        "--default-character-set=utf8mb4".into(),
        "--hex-blob".into(),
        // Od 8.0.21/5.7.31 tablespaces wymagaja PROCESS; potrzebne tylko NDB
        "--no-tablespaces".into(),
    ];
    if opts.single_transaction {
        args.push("--single-transaction".into());
    }
    match opts.content {
        DumpContent::All | DumpContent::SchemaOnly => {
            if opts.content == DumpContent::SchemaOnly {
                args.push("--no-data".into());
            }
            if opts.routines {
                args.push("--routines".into());
            }
            if opts.events {
                args.push("--events".into());
            }
        }
        DumpContent::DataOnly => {
            args.push("--no-create-info".into());
            args.push("--skip-triggers".into());
        }
    }
    if mysql_tool {
        // Bez SET @@GLOBAL.GTID_PURGED - inaczej plik nie wczyta sie na serwer z GTID
        if tool.version >= GTID_PURGED_SINCE {
            args.push("--set-gtid-purged=OFF".into());
        }
        // mysqldump 8 pyta o COLUMN_STATISTICS, ktorej nie ma w MariaDB i MySQL < 8
        if tool.version >= COLUMN_STATISTICS_SINCE
            && (server.flavor == Flavor::MariaDB || server.version < COLUMN_STATISTICS_SINCE)
        {
            args.push("--column-statistics=0".into());
        }
    }
    if opts.compress {
        if mysql_tool && tool.version >= COMPRESSION_ALGORITHMS_SINCE {
            // Serwer bez zstd wynegocjuje zlib albo brak kompresji
            args.push("--compression-algorithms=zstd,zlib,uncompressed".into());
        } else {
            args.push("--compress".into());
        }
    }
    args.push(arg_path("--result-file=", out_file));
    if opts.create_database && opts.content != DumpContent::DataOnly {
        args.push("--databases".into());
    }
    // Nazwa zaczynajaca sie od '-' bylaby wzieta za opcje
    if database.starts_with('-') {
        args.push("--".into());
    }
    args.push(database.into());
    args
}

impl DumpEngine for MysqlDump {
    fn tool_name(&self) -> &'static str {
        "mysqldump"
    }

    fn exe_names(&self) -> &'static [&'static str] {
        &["mysqldump", "mariadb-dump"]
    }

    fn install_dirs(&self) -> Vec<PathBuf> {
        if cfg!(windows) {
            let mut out = Vec::new();
            for pf in program_files() {
                out.push(pf.join("MySQL").join("MySQL Server *").join("bin"));
                // Workbench ma wlasny mysqldump
                out.push(pf.join("MySQL").join("MySQL Workbench *"));
                out.push(pf.join("MariaDB *").join("bin"));
            }
            out.push(PathBuf::from("C:\\xampp\\mysql\\bin"));
            out
        } else {
            [
                "/usr/local/mysql/bin",
                "/usr/local/bin",
                "/opt/homebrew/bin",
                "/opt/homebrew/opt/mysql-client/bin",
                "/opt/homebrew/opt/mysql-client@*/bin",
                "/opt/homebrew/opt/mysql@*/bin",
                "/opt/homebrew/opt/mariadb/bin",
                "/usr/local/opt/mysql-client/bin",
                "/usr/local/opt/mariadb/bin",
                "/Applications/MySQLWorkbench.app/Contents/MacOS",
            ]
            .iter()
            .map(PathBuf::from)
            .collect()
        }
    }

    fn parse_version(&self, output: &str) -> Option<ToolVersion> {
        parse_version(output)
    }

    /// Bez blokowania: inna odmiana albo starsza wersja zwykle dziala, ale moze
    /// pominac albo nie obsluzyc nowszych funkcji serwera.
    fn compat(&self, tool: &DumpTool, server: &DumpServer) -> Compat {
        if tool.flavor != server.flavor {
            return Compat::warning(if server.flavor == Flavor::MariaDB {
                "MySQL's mysqldump against a MariaDB server works for most databases; mariadb-dump is the safer choice."
                    .to_string()
            } else {
                "MariaDB's dump tool against a MySQL server may fail on MySQL 8 features; MySQL's mysqldump is the safer choice."
                    .to_string()
            });
        }
        // Porownanie X.Y (bez poprawek)
        if tool.version.major_minor() < server.version.major_minor() {
            return Compat::warning(format!(
                "{} {} is older than the server ({} {}); newer features may be skipped or fail.",
                self.tool_name(),
                tool.version_label,
                server.flavor,
                server.version_label
            ));
        }
        Compat::ok()
    }

    fn prepare(&self, req: &DumpRequest) -> Result<PreparedDump, DbError> {
        let DumpOptions::Mysql(opts) = req.options else {
            return Err(DbError::from("MySQL backup needs MySQL options".to_string()));
        };
        let (conn, notes) = connection_from(req.source)?;
        let cnf = write_private_temp_file("sukul-dump", "cnf", &options_file(&conn, req.tool.flavor))?;
        let mut cmd = base_command(Path::new(&req.tool.path));
        // Plik opcji pierwszy (wymog klienta MySQL)
        cmd.arg(arg_path("--defaults-file=", cnf.path()));
        cmd.args(dump_args(opts, req.tool, req.server, req.database, req.out));
        clear_env(&mut cmd, &["MYSQL_", "MARIADB_"], &[]);
        Ok(PreparedDump { command: cmd, notes, temp_files: vec![cnf] })
    }

    fn classify(&self, line: &str) -> StderrLine {
        let l = line.trim_end();
        if l.trim().is_empty() {
            return StderrLine::Info;
        }
        if let Some(rest) = l.strip_prefix("-- Retrieving table structure for table ") {
            let name = rest.trim_end_matches('.').trim().trim_matches('`');
            return StderrLine::TableName(name.to_string());
        }
        if l.starts_with("-- Retrieving rows") {
            return StderrLine::TableData(None);
        }
        if l.starts_with("-- ") {
            return StderrLine::Info;
        }
        // "mysqldump: Got error: 1045: ...", "mariadb-dump: ...", "mysqldump.exe: ..."
        let msg = match l.split_once(": ") {
            Some((p, rest)) if p.ends_with("dump") || p.ends_with("dump.exe") => rest,
            _ => l,
        };
        if let Some(w) = msg.strip_prefix("[Warning] ").or_else(|| msg.strip_prefix("Warning: ")) {
            return StderrLine::Warning(w.to_string());
        }
        StderrLine::Error(msg.to_string())
    }

    fn install_hint(&self) -> &'static str {
        "Install the MySQL or MariaDB client (Linux: mysql-client / mariadb-client package, Windows: MySQL Installer, MySQL Workbench or MariaDB, macOS: brew install mysql-client), or point to mysqldump with Browse."
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use Flavor::{MariaDB, MySQL};

    fn tool(flavor: Flavor, version: &str) -> DumpTool {
        DumpTool {
            path: "/usr/bin/mysqldump".into(),
            flavor,
            version: Version::parse_dotted(version).unwrap(),
            version_label: version.into(),
        }
    }

    fn server(flavor: Flavor, version: &str) -> DumpServer {
        DumpServer { flavor, version: Version::parse_dotted(version).unwrap(), version_label: version.into() }
    }

    fn src(cs: &str, tunnel_port: Option<u16>) -> ConnectionSource {
        ConnectionSource { connection_string: cs.to_string(), tunnel_port }
    }

    fn opts() -> MysqlDumpOptions {
        MysqlDumpOptions {
            content: DumpContent::All,
            routines: true,
            events: true,
            single_transaction: true,
            create_database: false,
            compress: false,
        }
    }

    fn strs(a: Vec<OsString>) -> Vec<String> {
        a.into_iter().map(|x| x.to_string_lossy().into_owned()).collect()
    }

    #[test]
    fn parses_tool_versions() {
        let v = parse_version("mysqldump  Ver 8.0.36 for Linux on x86_64 (MySQL Community Server - GPL)").unwrap();
        assert_eq!((v.label.as_str(), v.version, v.flavor), ("8.0.36", Version::new(8, 0, 36), MySQL));
        let v = parse_version("mysqldump  Ver 10.13 Distrib 5.7.44, for Linux (x86_64)").unwrap();
        assert_eq!((v.label.as_str(), v.flavor), ("5.7.44", MySQL));
        let v = parse_version("mysqldump  Ver 10.19 Distrib 10.11.6-MariaDB, for debian-linux-gnu (x86_64)").unwrap();
        assert_eq!((v.label.as_str(), v.flavor), ("10.11.6", MariaDB));
        let v = parse_version("mariadb-dump from 11.4.2-MariaDB, client 10.19 for Linux (x86_64)").unwrap();
        assert_eq!((v.label.as_str(), v.version, v.flavor), ("11.4.2", Version::new(11, 4, 2), MariaDB));
        let v = parse_version("mysqldump  Ver 8.0.35-27 for Linux on x86_64 (Percona Server (GPL), Release '27')").unwrap();
        assert_eq!(v.label, "8.0.35");
        assert!(parse_version("mysql  Ver 8.0.36 for Linux").is_none());
        assert!(parse_version("pg_dump (PostgreSQL) 16.2").is_none());
    }

    #[test]
    fn connection_from_url_and_dotnet() {
        let (c, notes) = connection_from(&src("mysql://us%40er:p%23w@db.example:3307/app", None)).unwrap();
        assert_eq!(c.host, "db.example");
        assert_eq!(c.port, 3307);
        assert_eq!(c.user.as_deref(), Some("us@er"));
        assert_eq!(c.password.as_deref(), Some("p#w"));
        assert_eq!(c.ssl, SslMode::Disabled);
        assert!(notes.is_empty());

        let (c, _) = connection_from(&src("Server=db;Port=3306;Database=x;Uid=root;Pwd=;SslMode=VerifyCA", None)).unwrap();
        assert_eq!(c.password, None);
        assert_eq!(c.ssl, SslMode::VerifyCa);
        let (c, _) = connection_from(&src("Server=db;Uid=root;SslMode=Required", None)).unwrap();
        assert_eq!(c.ssl, SslMode::Required);
    }

    #[test]
    fn tunnel_rewrites_address_and_downgrades_identity_check() {
        let (c, notes) = connection_from(&src("Server=db.example;Uid=u;Pwd=p;SslMode=VerifyFull", Some(41000))).unwrap();
        assert_eq!((c.host.as_str(), c.port), ("127.0.0.1", 41000));
        assert_eq!(c.ssl, SslMode::VerifyCa);
        assert_eq!(notes.len(), 1);
    }

    #[test]
    fn options_file_escapes_and_picks_tls_syntax() {
        let conn = MysqlConn {
            host: "db".into(),
            port: 3306,
            user: Some("app".into()),
            password: Some("a\"b\\c #d".into()),
            ssl: SslMode::Required,
        };
        let my = options_file(&conn, MySQL);
        assert!(my.starts_with("[client]\n"));
        assert!(my.contains("password=\"a\\\"b\\\\c #d\"\n"), "{my}");
        assert!(my.contains("ssl-mode=REQUIRED\n") && my.contains("protocol=TCP\n"));
        let maria = options_file(&conn, MariaDB);
        assert!(maria.contains("ssl\ndisable-ssl-verify-server-cert\n") && !maria.contains("ssl-mode"));
    }

    #[test]
    fn args_follow_tool_and_server() {
        let out = Path::new("/b/x.sql.part");
        let a = strs(dump_args(&opts(), &tool(MySQL, "8.0.36"), &server(MariaDB, "10.11.6"), "shop", out));
        assert!(a.contains(&"--column-statistics=0".into()) && a.contains(&"--set-gtid-purged=OFF".into()));
        assert!(a.contains(&"--routines".into()) && a.contains(&"--events".into()));
        assert!(a.contains(&"--result-file=/b/x.sql.part".into()));
        assert_eq!(a.last().unwrap(), "shop");

        let a = strs(dump_args(&opts(), &tool(MySQL, "8.0.36"), &server(MySQL, "8.0.30"), "shop", out));
        assert!(!a.contains(&"--column-statistics=0".into()));

        let a = strs(dump_args(&opts(), &tool(MariaDB, "11.4.2"), &server(MariaDB, "11.4.2"), "-odd", out));
        assert!(!a.iter().any(|x| x.starts_with("--set-gtid") || x.starts_with("--column-stat")));
        assert_eq!(&a[a.len() - 2..], &["--".to_string(), "-odd".to_string()]);

        let data_only = MysqlDumpOptions { content: DumpContent::DataOnly, create_database: true, ..opts() };
        let a = strs(dump_args(&data_only, &tool(MySQL, "8.0.36"), &server(MySQL, "8.0.36"), "shop", out));
        assert!(a.contains(&"--no-create-info".into()) && a.contains(&"--skip-triggers".into()));
        assert!(!a.contains(&"--routines".into()) && !a.contains(&"--databases".into()));

        let compressed = MysqlDumpOptions { compress: true, ..opts() };
        let a = strs(dump_args(&compressed, &tool(MySQL, "8.0.36"), &server(MySQL, "8.0.36"), "shop", out));
        assert!(a.contains(&"--compression-algorithms=zstd,zlib,uncompressed".into()));
        let a = strs(dump_args(&compressed, &tool(MariaDB, "11.4.2"), &server(MariaDB, "11.4.2"), "shop", out));
        assert!(a.contains(&"--compress".into()));
    }

    #[test]
    fn compat_warns_but_never_blocks() {
        use super::super::CompatLevel::*;
        let c = |t, s| MysqlDump.compat(&t, &s).level;
        assert_eq!(c(tool(MySQL, "8.0.36"), server(MySQL, "8.0.30")), Ok);
        assert_eq!(c(tool(MySQL, "5.7.44"), server(MySQL, "8.0.30")), Warning);
        assert_eq!(c(tool(MySQL, "8.0.36"), server(MariaDB, "10.11.6")), Warning);
        assert_eq!(c(tool(MariaDB, "11.4.2"), server(MariaDB, "10.11.6")), Ok);
    }

    #[test]
    fn classifies_stderr() {
        let k = |l| MysqlDump.classify(l);
        assert_eq!(k("-- Retrieving table structure for table `orders`..."), StderrLine::TableName("orders".into()));
        assert_eq!(k("-- Retrieving rows..."), StderrLine::TableData(None));
        assert_eq!(k("-- Connecting to 127.0.0.1..."), StderrLine::Info);
        assert_eq!(
            k("mysqldump: Got error: 1045: Access denied for user 'x'@'y' (using password: YES) when trying to connect"),
            StderrLine::Error("Got error: 1045: Access denied for user 'x'@'y' (using password: YES) when trying to connect".into())
        );
        assert_eq!(k("mysqldump: [Warning] x"), StderrLine::Warning("x".into()));
        assert!(matches!(k("mariadb-dump: Couldn't execute 'show events'"), StderrLine::Error(_)));
    }
}
