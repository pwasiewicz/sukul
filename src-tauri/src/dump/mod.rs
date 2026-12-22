//! Backup bazy do pliku LOKALNEGO narzedziem zewnetrznym (pg_dump, mysqldump / mariadb-dump).
//!
//! Wspolne: wykrywanie binarki (PATH + katalogi instalacji), `--version`, zgodnosc z
//! serwerem, zrzut do `<plik>.part` i rename po sukcesie, rozbior stderr na postep.
//! Silnik (`DumpEngine`) dostarcza tylko to, co jest jego: nazwy binarek, rozbior
//! wersji, polecenie (logowanie, argumenty, srodowisko) i klasyfikacje linii stderr.
//! Proces, postep i Stop: `commands/backup.rs`.
//!
//! Nowy silnik = plik implementujacy `DumpEngine` + wariant `DumpOptions` + `engine_for`
//! + `DatabaseBackend::dump_info` w backendzie.

pub mod mysql;
pub mod pg;

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::db::types::{DatabaseEngine, DbError, DumpServerInfo};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Wykryta (albo wskazana) binarka.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct DumpTool {
    pub path: String,
    /// Wersja z `--version`, np. "16.2", "8.0.36", "10.11.6".
    pub version: String,
    /// Wersja liczbowo, w skali `DumpServerInfo::version_num` silnika.
    pub version_num: i64,
    /// "PostgreSQL", "MySQL", "MariaDB".
    pub flavor: String,
}

/// Wynik `--version` bez sciezki.
#[derive(Debug, PartialEq)]
pub struct ToolVersion {
    pub version: String,
    pub version_num: i64,
    pub flavor: String,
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

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum DumpContent {
    All,
    SchemaOnly,
    DataOnly,
}

/// Opcje z okna - wariant musi pasowac do silnika polaczenia.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "engine", rename_all = "snake_case")]
pub enum DumpOptions {
    Postgres(pg::PgDumpOptions),
    Mysql(mysql::MysqlDumpOptions),
}

/// Wszystko, czego silnik potrzebuje do zbudowania polecenia.
pub struct DumpRequest<'a> {
    pub tool: &'a DumpTool,
    pub server: &'a DumpServerInfo,
    /// ORYGINALNY connection string (przed przepisaniem na tunel).
    pub connection_string: &'a str,
    pub database: &'a str,
    /// Lokalny port tunelu SSH, jesli polaczenie idzie przez tunel.
    pub tunnel_port: Option<u16>,
    pub out_file: &'a Path,
    pub options: &'a DumpOptions,
}

/// Gotowe polecenie. Pliki tymczasowe (np. plik opcji z haslem MySQL) sa usuwane przy
/// dropie - po zakonczeniu, bledzie, Stop i panice.
pub struct PreparedDump {
    pub command: tokio::process::Command,
    /// Uwagi dla uzytkownika (np. oslabiona weryfikacja TLS przez tunel).
    pub notes: Vec<String>,
    pub temp_files: Vec<PathBuf>,
}

impl Drop for PreparedDump {
    fn drop(&mut self) {
        for f in &self.temp_files {
            let _ = std::fs::remove_file(f);
        }
    }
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
    /// Nazwy plikow binarek (bez `.exe`).
    fn exe_names(&self) -> &'static [&'static str];
    /// Katalogi instalacji poza PATH; segmenty moga zawierac jedno `*`.
    fn install_dirs(&self) -> Vec<PathBuf>;
    /// Rozbior `--version`; `None` = to nie jest binarka tego silnika.
    fn parse_version(&self, output: &str) -> Option<ToolVersion>;
    fn compat(&self, tool: &DumpTool, server: &DumpServerInfo) -> Compat;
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

/// Wzorzec sciezki z `*` w segmentach (`/usr/lib/postgresql/*/bin`) → istniejace katalogi.
pub fn glob_dirs(pattern: &Path) -> Vec<PathBuf> {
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

/// "8.0.36-27" / "16.2" / "18beta1" → X*10000+Y*100+Z (brakujace czesci = 0).
pub fn dotted_version_num(version: &str) -> i64 {
    let numeric: String = version.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
    let mut parts = numeric.split('.').map(|p| p.parse::<i64>().unwrap_or(0));
    let (a, b, c) = (parts.next().unwrap_or(0), parts.next().unwrap_or(0), parts.next().unwrap_or(0));
    a * 10_000 + b * 100 + c
}

/// Uruchamia `<path> --version` i sprawdza, ze to binarka tego silnika.
pub async fn probe(engine: &dyn DumpEngine, path: &Path) -> Result<DumpTool, DbError> {
    let mut cmd = base_command(path);
    cmd.arg("--version")
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_secs(10), cmd.output())
        .await
        .map_err(|_| DbError::from(format!("{} did not respond to --version", path.display())))?
        .map_err(|e| DbError::from(format!("Cannot run {}: {}", path.display(), e)))?;
    let text = String::from_utf8_lossy(&out.stdout);
    let v = engine.parse_version(&text).ok_or_else(|| {
        DbError::from(format!("{} is not {} ({})", path.display(), engine.tool_name(), text.trim()))
    })?;
    Ok(DumpTool { path: path.to_string_lossy().into_owned(), version: v.version, version_num: v.version_num, flavor: v.flavor })
}

/// Wszystkie znalezione binarki silnika, od najnowszej. Ta sama binarka pod kilkoma
/// sciezkami (symlinki) liczona raz.
pub async fn discover(engine: &dyn DumpEngine) -> Vec<DumpTool> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    for pattern in engine.install_dirs() {
        dirs.extend(glob_dirs(&pattern));
    }
    let mut seen = std::collections::HashSet::new();
    let mut tools = Vec::new();
    for dir in dirs {
        for name in engine.exe_names() {
            let exe = dir.join(if cfg!(windows) { format!("{name}.exe") } else { name.to_string() });
            if !exe.is_file() {
                continue;
            }
            let key = std::fs::canonicalize(&exe).unwrap_or_else(|_| exe.clone());
            if !seen.insert(key) {
                continue;
            }
            if let Ok(tool) = probe(engine, &exe).await {
                tools.push(tool);
            }
        }
    }
    // Najnowsza pierwsza; przy rownej wersji kolejnosc wykrycia (PATH przed reszta)
    tools.sort_by_key(|t| std::cmp::Reverse(t.version_num));
    tools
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

    #[test]
    fn dotted_versions() {
        assert_eq!(dotted_version_num("8.0.36-27"), 80036);
        assert_eq!(dotted_version_num("16.2"), 160200);
        assert_eq!(dotted_version_num("18beta1"), 180000);
    }

    #[test]
    fn part_file_is_next_to_output() {
        assert_eq!(part_path(Path::new("/b/x.dump")), PathBuf::from("/b/x.dump.part"));
    }
}
