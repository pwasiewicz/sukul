//! Backup bazy do pliku LOKALNEGO narzedziem zewnetrznym (pg_dump, mysqldump / mariadb-dump).
//!
//! Model: `DumpServer` (odmiana + wersja serwera), `DumpTool` (binarka + wersja),
//! `Compat` (ocena pary), `DumpOptions` (opcje okna per silnik). Silnik (`DumpEngine`)
//! dostarcza tylko to, co jest jego: nazwy binarek, rozbior wersji, ocene zgodnosci,
//! polecenie (logowanie, argumenty, srodowisko) i klasyfikacje linii stderr.
//! Wykrywanie binarek: `discovery`, proces/postep/Stop: `run`, komendy: `commands/backup.rs`.
//!
//! Nowy silnik = plik implementujacy `DumpEngine` + wariant `DumpOptions` + `engine_for`
//! + `DatabaseBackend::dump_server`/`dump_stats` w backendzie.

pub mod discovery;
pub mod mysql;
pub mod pg;
pub mod run;

use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::db::types::{DatabaseEngine, DbError};
use crate::state::ConnectionSource;
use crate::version::Version;

pub use discovery::DumpToolCache;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Odmiana serwera / narzedzia (nazwy wariantow = etykiety w UI).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Flavor {
    PostgreSQL,
    MySQL,
    MariaDB,
}

impl std::fmt::Display for Flavor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Flavor::PostgreSQL => "PostgreSQL",
            Flavor::MySQL => "MySQL",
            Flavor::MariaDB => "MariaDB",
        })
    }
}

/// Serwer, z ktorego robimy zrzut (lekki odczyt: wersja; potwierdza tez, ze baza istnieje).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DumpServer {
    pub flavor: Flavor,
    pub version: Version,
    /// Do wyswietlenia, np. "16.2", "8.0.36", "10.11.6".
    pub version_label: String,
}

/// Statystyki bazy dla okna (moga byc drogie - ladowane osobno, nie blokuja backupu).
#[derive(Debug, Clone, Serialize)]
pub struct DumpStats {
    /// Tabele z danymi do zrzutu - przyblizenie dla postepu "N z M".
    pub data_tables: i64,
    /// Rozmiar bazy wg serwera (tylko informacyjnie - zrzut ma inny).
    pub database_size: i64,
}

/// Wykryta (albo wskazana) binarka.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct DumpTool {
    pub path: String,
    pub flavor: Flavor,
    pub version: Version,
    /// Z `--version`, np. "16.2", "18beta1", "8.0.36".
    pub version_label: String,
}

/// Wynik `--version` bez sciezki.
#[derive(Debug, PartialEq)]
pub struct ToolVersion {
    pub flavor: Flavor,
    pub version: Version,
    pub label: String,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum CompatLevel {
    Ok,
    /// Zadziala, ale moze zgubic nowsze funkcje serwera / byc z innej odmiany.
    Warning,
    /// Nie zadziala (np. pg_dump starszy niz serwer) - uruchomienie zablokowane.
    Incompatible,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Compat {
    pub level: CompatLevel,
    pub message: Option<String>,
}

impl Compat {
    pub fn ok() -> Self {
        Compat { level: CompatLevel::Ok, message: None }
    }
    pub fn warning(msg: String) -> Self {
        Compat { level: CompatLevel::Warning, message: Some(msg) }
    }
    pub fn incompatible(msg: String) -> Self {
        Compat { level: CompatLevel::Incompatible, message: Some(msg) }
    }
}

/// Binarka z ocena zgodnosci z serwerem.
#[derive(Debug, Clone, Serialize)]
pub struct ToolChoice {
    #[serde(flatten)]
    pub tool: DumpTool,
    pub compat: Compat,
}

impl ToolChoice {
    pub fn new(engine: &dyn DumpEngine, tool: DumpTool, server: &DumpServer) -> Self {
        let compat = engine.compat(&tool, server);
        ToolChoice { tool, compat }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum DumpContent {
    All,
    SchemaOnly,
    DataOnly,
}

/// Opcje z okna - wariant musi pasowac do silnika polaczenia (`engine()`).
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "engine", rename_all = "snake_case")]
pub enum DumpOptions {
    Postgres(pg::PgDumpOptions),
    Mysql(mysql::MysqlDumpOptions),
}

impl DumpOptions {
    pub fn engine(&self) -> DatabaseEngine {
        match self {
            DumpOptions::Postgres(_) => DatabaseEngine::Postgres,
            DumpOptions::Mysql(_) => DatabaseEngine::Mysql,
        }
    }

    /// Zrzut do katalogu (pg_dump `--format=directory`), nie do pliku.
    pub fn writes_directory(&self) -> bool {
        matches!(self, DumpOptions::Postgres(o) if o.format == pg::PgDumpFormat::Directory)
    }
}

/// Wszystko, czego silnik potrzebuje do zbudowania polecenia.
pub struct DumpRequest<'a> {
    pub tool: &'a DumpTool,
    pub server: &'a DumpServer,
    /// ORYGINALNY connection string (przed przepisaniem na tunel) + port tunelu.
    pub source: &'a ConnectionSource,
    pub database: &'a str,
    pub out: &'a Path,
    pub options: &'a DumpOptions,
}

/// Plik tymczasowy z danymi logowania: prawa 0600 (Unix; na Windows `%TEMP%` jest w
/// profilu uzytkownika z ACL tylko dla niego), usuwany przy dropie.
#[derive(Debug)]
pub struct TempFile(PathBuf);

impl TempFile {
    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

pub fn write_private_temp_file(prefix: &str, ext: &str, text: &str) -> Result<TempFile, DbError> {
    let path = std::env::temp_dir().join(format!("{prefix}-{}.{ext}", uuid::Uuid::new_v4()));
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    let mut f = o
        .open(&path)
        .map_err(|e| DbError::from(format!("Cannot create a temporary file: {e}")))?;
    // Od tej chwili plik usuwa drop - takze przy bledzie zapisu
    let file = TempFile(path);
    f.write_all(text.as_bytes())
        .map_err(|e| DbError::from(format!("Cannot write a temporary file: {e}")))?;
    Ok(file)
}

/// Gotowe polecenie. Pliki tymczasowe (dane logowania) zyja tyle co ta wartosc -
/// usuwane po zakonczeniu, bledzie, Stop i panice.
pub struct PreparedDump {
    pub command: tokio::process::Command,
    /// Uwagi dla uzytkownika (np. oslabiona weryfikacja TLS przez tunel).
    pub notes: Vec<String>,
    /// Nie czytane - trzymane, zeby drop usunal je po zakonczeniu procesu.
    #[allow(dead_code)]
    pub temp_files: Vec<TempFile>,
}

/// Linia stderr narzedzia.
#[derive(Debug, PartialEq)]
pub enum StderrLine {
    /// Biezacy obiekt (bez liczenia postepu).
    TableName(String),
    /// Zaczely sie dane kolejnej tabeli (+1 do postepu), opcjonalnie z nazwa.
    TableData(Option<String>),
    Error(String),
    Warning(String),
    Info,
}

pub trait DumpEngine: Sync {
    /// Nazwa do komunikatow ("pg_dump", "mysqldump").
    fn tool_name(&self) -> &'static str;
    /// Nazwy plikow binarek (bez `.exe`). Tylko pliki o tych nazwach sa uruchamiane.
    fn exe_names(&self) -> &'static [&'static str];
    /// Katalogi instalacji poza PATH; segmenty moga zawierac jedno `*`.
    fn install_dirs(&self) -> Vec<PathBuf>;
    /// Rozbior `--version`; `None` = to nie jest binarka tego silnika.
    fn parse_version(&self, output: &str) -> Option<ToolVersion>;
    fn compat(&self, tool: &DumpTool, server: &DumpServer) -> Compat;
    fn prepare(&self, req: &DumpRequest) -> Result<PreparedDump, DbError>;
    fn classify(&self, line: &str) -> StderrLine;
    /// Tekst, gdy nie znaleziono zadnej binarki.
    fn install_hint(&self) -> &'static str;
}

pub fn engine_for(engine: &DatabaseEngine) -> Option<&'static dyn DumpEngine> {
    match engine {
        DatabaseEngine::Postgres => Some(&pg::PgDump),
        DatabaseEngine::Mysql => Some(&mysql::MysqlDump),
        DatabaseEngine::Mssql => None,
    }
}

/// Polecenie bez okna konsoli na Windows.
pub fn base_command(path: &Path) -> tokio::process::Command {
    #[allow(unused_mut)]
    let mut cmd = tokio::process::Command::new(path);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

/// Usuwa z srodowiska procesu zmienne aplikacji o podanych prefiksach (poza `keep`):
/// polaczenie ma byc dokladnie takie jak w aplikacji, ktora ich nie czyta.
pub fn clear_env(cmd: &mut tokio::process::Command, prefixes: &[&str], keep: &[&str]) {
    for (key, _) in std::env::vars_os() {
        if let Some(k) = key.to_str() {
            let up = k.to_ascii_uppercase();
            if prefixes.iter().any(|p| up.starts_with(p)) && !keep.iter().any(|x| up == *x) {
                cmd.env_remove(&key);
            }
        }
    }
}

/// `--name=value` jako OsString (sciezki nie musza byc UTF-8).
pub fn arg_path(name: &str, path: &Path) -> OsString {
    let mut a = OsString::from(name);
    a.push(path.as_os_str());
    a
}

/// Katalogi Program Files (Windows) - do wzorcow `install_dirs`.
pub fn program_files() -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    for var in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"] {
        if let Some(pf) = std::env::var_os(var) {
            let pf = PathBuf::from(pf);
            if !out.contains(&pf) {
                out.push(pf);
            }
        }
    }
    out
}

/// Robocza nazwa obok docelowej: zrzut trafia do `<cel>.<id>.part`, a pod docelowa nazwe
/// dopiero po sukcesie - przerwany zrzut nie nadpisze poprzedniego dobrego backupu.
/// Unikalna per zrzut: sprzatamy tylko to, co sami utworzylismy.
pub fn part_path(output: &Path, unique: &str) -> PathBuf {
    let mut s = output.as_os_str().to_os_string();
    s.push(format!(".{unique}.part"));
    PathBuf::from(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn part_file_is_next_to_output() {
        assert_eq!(part_path(Path::new("/b/x.dump"), "ab12"), PathBuf::from("/b/x.dump.ab12.part"));
    }

    #[test]
    fn temp_file_is_private_and_removed_on_drop() {
        let f = write_private_temp_file("sukul-test", "tmp", "secret").unwrap();
        let path = f.path().to_path_buf();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "secret");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        drop(f);
        assert!(!path.exists());
    }
}
