//! Uruchomienie przygotowanego polecenia: stderr → postep/bledy, rozmiar wyniku,
//! przerwanie (Stop), sprzatanie pliku roboczego.

use std::collections::VecDeque;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::watch;

use super::{DumpEngine, PreparedDump, StderrLine};
use crate::db::types::DbError;

/// Bledy/ostrzezenia zachowywane z stderr (reszta odrzucana).
const MAX_MESSAGES: usize = 30;
/// Ostatnie linie stderr - komunikat, gdy narzedzie padnie bez rozpoznanego bledu.
const TAIL_LINES: usize = 8;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(300);

/// Sygnal Stop: `true` = przerwij.
pub type CancelRx = watch::Receiver<bool>;

pub fn cancelled() -> DbError {
    DbError::from("Backup cancelled".to_string())
}

/// `fut`, chyba ze wczesniej przyjdzie Stop.
pub async fn unless_cancelled<T>(
    cancel: &mut CancelRx,
    fut: impl Future<Output = Result<T, DbError>>,
) -> Result<T, DbError> {
    tokio::select! {
        r = fut => r,
        _ = cancel.wait_for(|c| *c) => Err(cancelled()),
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Progress {
    pub tables_done: u32,
    pub current_table: Option<String>,
    pub bytes: u64,
}

pub struct Finished {
    pub tables_done: u32,
    pub warnings: Vec<String>,
}

#[derive(Default)]
struct StderrState {
    tables_done: u32,
    current_table: Option<String>,
    errors: Vec<String>,
    warnings: Vec<String>,
    tail: VecDeque<String>,
}

impl StderrState {
    fn push(&mut self, engine: &dyn DumpEngine, line: &str) {
        if line.trim().is_empty() {
            return;
        }
        if self.tail.len() == TAIL_LINES {
            self.tail.pop_front();
        }
        self.tail.push_back(line.to_string());
        match engine.classify(line) {
            StderrLine::TableName(t) => self.current_table = Some(t),
            StderrLine::TableData(t) => {
                self.tables_done += 1;
                if t.is_some() {
                    self.current_table = t;
                }
            }
            StderrLine::Error(e) if self.errors.len() < MAX_MESSAGES => self.errors.push(e),
            StderrLine::Warning(w) if self.warnings.len() < MAX_MESSAGES => self.warnings.push(w),
            _ => {}
        }
    }

    fn failure_message(&self, tool: &str, status: std::process::ExitStatus) -> String {
        let lines: Vec<String> = if self.errors.is_empty() { self.tail.iter().cloned().collect() } else { self.errors.clone() };
        if lines.is_empty() {
            format!("{tool} failed ({status})")
        } else {
            lines.join("\n")
        }
    }
}

/// Rozmiar wyniku: plik albo katalog (format directory - pliki bez podkatalogow).
pub async fn output_size(path: &Path) -> u64 {
    match tokio::fs::metadata(path).await {
        Ok(m) if m.is_dir() => {
            let path = path.to_path_buf();
            tokio::task::spawn_blocking(move || {
                std::fs::read_dir(&path)
                    .map(|entries| entries.flatten().filter_map(|e| e.metadata().ok()).map(|m| m.len()).sum())
                    .unwrap_or(0)
            })
            .await
            .unwrap_or(0)
        }
        Ok(m) => m.len(),
        Err(_) => 0,
    }
}

/// Usuwa wynik roboczy (plik albo katalog utworzony przez TEN zrzut).
pub async fn remove_output(path: &Path) {
    match tokio::fs::metadata(path).await {
        Ok(m) if m.is_dir() => {
            let _ = tokio::fs::remove_dir_all(path).await;
        }
        Ok(_) => {
            let _ = tokio::fs::remove_file(path).await;
        }
        Err(_) => {}
    }
}

struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Uruchamia narzedzie zapisujace do `part`. Postep co `PROGRESS_INTERVAL` (tylko przy
/// zmianie). Po bledzie albo Stop `part` jest usuwany; po sukcesie zostaje - rename
/// robi wolajacy.
pub async fn run(
    engine: &'static dyn DumpEngine,
    mut prepared: PreparedDump,
    part: PathBuf,
    cancel: &mut CancelRx,
    on_progress: impl Fn(Progress) + Send + 'static,
) -> Result<Finished, DbError> {
    prepared
        .command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let mut child = prepared
        .command
        .spawn()
        .map_err(|e| DbError::from(format!("Cannot start {}: {}", engine.tool_name(), e)))?;

    let state = Arc::new(Mutex::new(StderrState::default()));
    let reader = {
        let stderr = child.stderr.take().expect("stderr piped");
        let st = state.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr);
            let mut buf = Vec::new();
            // Bajty, nie `lines()`: nazwy obiektow moga nie byc w UTF-8 (strona kodowa Windows)
            while let Ok(n) = reader.read_until(b'\n', &mut buf).await {
                if n == 0 {
                    break;
                }
                let line = String::from_utf8_lossy(&buf);
                st.lock().unwrap().push(engine, line.trim_end_matches(['\r', '\n']));
                buf.clear();
            }
        })
    };

    let _ticker = {
        let st = state.clone();
        let part = part.clone();
        AbortOnDrop(tokio::spawn(async move {
            let mut last: Option<Progress> = None;
            let mut interval = tokio::time::interval(PROGRESS_INTERVAL);
            loop {
                interval.tick().await;
                let bytes = output_size(&part).await;
                let progress = {
                    let s = st.lock().unwrap();
                    Progress { tables_done: s.tables_done, current_table: s.current_table.clone(), bytes }
                };
                if last.as_ref() != Some(&progress) {
                    on_progress(progress.clone());
                    last = Some(progress);
                }
            }
        }))
    };

    let status = tokio::select! {
        status = child.wait() => Some(status),
        _ = cancel.wait_for(|c| *c) => None,
    };
    let status = match status {
        Some(Ok(status)) => status,
        Some(Err(e)) => {
            let _ = child.kill().await;
            remove_output(&part).await;
            return Err(DbError::from(format!("{}: {}", engine.tool_name(), e)));
        }
        None => {
            let _ = child.kill().await;
            let _ = reader.await;
            remove_output(&part).await;
            return Err(cancelled());
        }
    };
    let _ = reader.await;

    let outcome = {
        let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
        if status.success() {
            let mut warnings = std::mem::take(&mut prepared.notes);
            warnings.append(&mut s.warnings);
            Ok(Finished { tables_done: s.tables_done, warnings })
        } else {
            Err(DbError::from(s.failure_message(engine.tool_name(), status)))
        }
    };
    if outcome.is_err() {
        remove_output(&part).await;
    }
    outcome
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::dump::{Compat, DumpRequest, DumpServer, DumpTool, ToolVersion};

    /// Silnik testowy: "error: ..." = blad, reszta bez znaczenia.
    struct Fake;

    impl DumpEngine for Fake {
        fn tool_name(&self) -> &'static str {
            "fake"
        }
        fn exe_names(&self) -> &'static [&'static str] {
            &["sh"]
        }
        fn install_dirs(&self) -> Vec<PathBuf> {
            Vec::new()
        }
        fn parse_version(&self, _: &str) -> Option<ToolVersion> {
            None
        }
        fn compat(&self, _: &DumpTool, _: &DumpServer) -> Compat {
            Compat::ok()
        }
        fn prepare(&self, _: &DumpRequest) -> Result<PreparedDump, DbError> {
            unreachable!()
        }
        fn classify(&self, line: &str) -> StderrLine {
            match line.strip_prefix("error: ") {
                Some(e) => StderrLine::Error(e.to_string()),
                None => StderrLine::TableData(None),
            }
        }
        fn install_hint(&self) -> &'static str {
            ""
        }
    }

    fn shell(script: &str, part: &Path) -> PreparedDump {
        let mut command = tokio::process::Command::new("sh");
        command.arg("-c").arg(script).arg("sh").arg(part);
        PreparedDump { command, notes: vec!["note".into()], temp_files: Vec::new() }
    }

    fn part() -> PathBuf {
        std::env::temp_dir().join(format!("sukul-run-test-{}.part", uuid::Uuid::new_v4()))
    }

    #[tokio::test]
    async fn success_keeps_output_and_counts_tables() {
        let p = part();
        let (_tx, mut rx) = watch::channel(false);
        let done = run(&Fake, shell("echo t1 >&2; echo t2 >&2; echo data > \"$1\"", &p), p.clone(), &mut rx, |_| {})
            .await
            .unwrap();
        assert_eq!(done.tables_done, 2);
        assert_eq!(done.warnings, vec!["note".to_string()]);
        assert!(p.exists());
        std::fs::remove_file(&p).unwrap();
    }

    #[tokio::test]
    async fn failure_reports_errors_and_removes_output() {
        let p = part();
        let (_tx, mut rx) = watch::channel(false);
        let err = run(&Fake, shell("echo x > \"$1\"; echo 'error: boom' >&2; exit 1", &p), p.clone(), &mut rx, |_| {})
            .await
            .err()
            .unwrap();
        assert_eq!(err.message, "boom");
        assert!(!p.exists());
    }

    #[tokio::test]
    async fn stop_kills_the_tool_and_removes_output() {
        let p = part();
        let (tx, mut rx) = watch::channel(false);
        let started = std::time::Instant::now();
        let stopper = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(200)).await;
            tx.send_replace(true);
            tx
        });
        let err = run(&Fake, shell("mkdir \"$1\"; echo x > \"$1/a\"; sleep 30", &p), p.clone(), &mut rx, |_| {})
            .await
            .err()
            .unwrap();
        let _ = stopper.await;
        assert_eq!(err.message, cancelled().message);
        assert!(started.elapsed() < Duration::from_secs(10));
        assert!(!p.exists(), "directory output removed");
    }

    #[tokio::test]
    async fn stop_before_start_wins() {
        let (tx, mut rx) = watch::channel(false);
        tx.send_replace(true);
        let r = unless_cancelled(&mut rx, async { Ok::<_, DbError>(()) }).await;
        // Gotowy wynik i Stop naraz: select! wybiera losowo - liczy sie, ze nie wisi
        assert!(r.is_ok() || r.unwrap_err().message == cancelled().message);
        let r = unless_cancelled(&mut rx, std::future::pending::<Result<(), DbError>>()).await;
        assert!(r.is_err());
    }
}
