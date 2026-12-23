//! Wykrywanie binarek narzedzia (PATH + katalogi instalacji) i ich `--version`.
//!
//! Skan katalogow to blokujace I/O (udzialy sieciowe w PATH potrafia wisiec) - w
//! `spawn_blocking`; binarki sprawdzane rownolegle; wynik cache'owany per silnik
//! (`DumpToolCache`), bo okno otwiera sie wielokrotnie, a instalacje zmieniaja sie rzadko.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use futures_util::future::join_all;

use super::{base_command, DumpEngine, DumpTool};
use crate::db::types::DbError;

const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// Uruchamiane sa tylko pliki o nazwie binarki silnika (`pg_dump`, `mysqldump`...):
/// sciezka przychodzi z frontendu, wiec bez tego dalaby sie uruchomic dowolna binarka.
pub fn is_engine_executable(engine: &dyn DumpEngine, path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let name = name.to_ascii_lowercase();
    let stem = if cfg!(windows) { name.strip_suffix(".exe").unwrap_or(&name) } else { name.as_str() };
    engine.exe_names().contains(&stem)
}

/// Uruchamia `<path> --version` i sprawdza, ze to binarka tego silnika.
pub async fn probe(engine: &dyn DumpEngine, path: &Path) -> Result<DumpTool, DbError> {
    if !path.is_absolute() || !is_engine_executable(engine, path) {
        return Err(DbError::from(format!(
            "{} is not {} (expected a file named {})",
            path.display(),
            engine.tool_name(),
            engine.exe_names().join(" or ")
        )));
    }
    let mut cmd = base_command(path);
    cmd.arg("--version")
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let out = tokio::time::timeout(PROBE_TIMEOUT, cmd.output())
        .await
        .map_err(|_| DbError::from(format!("{} did not respond to --version", path.display())))?
        .map_err(|e| DbError::from(format!("Cannot run {}: {}", path.display(), e)))?;
    let text = String::from_utf8_lossy(&out.stdout);
    let v = engine.parse_version(&text).ok_or_else(|| {
        DbError::from(format!("{} is not {} ({})", path.display(), engine.tool_name(), text.trim()))
    })?;
    Ok(DumpTool { path: path.to_string_lossy().into_owned(), flavor: v.flavor, version: v.version, version_label: v.label })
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

/// Kandydaci (blokujace I/O). Tylko katalogi absolutne: pusty/wzgledny wpis w PATH
/// (`::`, `.`) to katalog biezacy - tam binarki nie szukamy. Ta sama binarka pod kilkoma
/// sciezkami (symlinki) liczona raz.
fn candidates(engine: &dyn DumpEngine) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).filter(|d| d.is_absolute()).collect())
        .unwrap_or_default();
    for pattern in engine.install_dirs() {
        dirs.extend(glob_dirs(&pattern));
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for dir in dirs {
        for name in engine.exe_names() {
            let exe = dir.join(if cfg!(windows) { format!("{name}.exe") } else { name.to_string() });
            if !exe.is_file() {
                continue;
            }
            let key = std::fs::canonicalize(&exe).unwrap_or_else(|_| exe.clone());
            if seen.insert(key) {
                out.push(exe);
            }
        }
    }
    out
}

/// Wszystkie znalezione binarki silnika, od najnowszej.
pub async fn discover(engine: &'static dyn DumpEngine) -> Vec<DumpTool> {
    let paths = tokio::task::spawn_blocking(move || candidates(engine)).await.unwrap_or_default();
    let mut tools: Vec<DumpTool> = join_all(paths.iter().map(|p| probe(engine, p)))
        .await
        .into_iter()
        .filter_map(Result::ok)
        .collect();
    // Najnowsza pierwsza; przy rownej wersji kolejnosc wykrycia (PATH przed reszta)
    tools.sort_by_key(|t| std::cmp::Reverse(t.version));
    tools
}

/// Wykryte binarki per silnik (`tool_name`). Pusty wynik tez jest zapamietywany -
/// ponowny skan na zadanie (Rescan w oknie).
#[derive(Default)]
pub struct DumpToolCache(tokio::sync::Mutex<HashMap<&'static str, Vec<DumpTool>>>);

impl DumpToolCache {
    pub async fn get(&self, engine: &'static dyn DumpEngine, rescan: bool) -> Vec<DumpTool> {
        // Lock przez caly skan: dwa okna naraz nie skanuja dwa razy
        let mut cache = self.0.lock().await;
        if !rescan {
            if let Some(tools) = cache.get(engine.tool_name()) {
                // Odinstalowane od ostatniego skanu odpadaja
                let mut alive = Vec::with_capacity(tools.len());
                for t in tools {
                    if tokio::fs::metadata(&t.path).await.map(|m| m.is_file()).unwrap_or(false) {
                        alive.push(t.clone());
                    }
                }
                return alive;
            }
        }
        let tools = discover(engine).await;
        cache.insert(engine.tool_name(), tools.clone());
        tools
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dump::{mysql::MysqlDump, pg::PgDump};

    #[test]
    fn only_engine_binaries_are_accepted() {
        let exe = if cfg!(windows) { ".exe" } else { "" };
        assert!(is_engine_executable(&PgDump, Path::new(&format!("/usr/bin/pg_dump{exe}"))));
        assert!(is_engine_executable(&MysqlDump, Path::new(&format!("/opt/x/mariadb-dump{exe}"))));
        assert!(!is_engine_executable(&PgDump, Path::new("/usr/bin/rm")));
        assert!(!is_engine_executable(&PgDump, Path::new("/usr/bin/pg_dumpall")));
        assert!(!is_engine_executable(&MysqlDump, Path::new("/usr/bin/pg_dump")));
    }

    #[tokio::test]
    async fn relative_paths_are_refused_without_running() {
        let e = probe(&PgDump, Path::new("pg_dump")).await.unwrap_err();
        assert!(e.message.contains("is not pg_dump"), "{}", e.message);
    }
}
