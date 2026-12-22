//! Backup bazy PostgreSQL przez pg_dump (okno "Back up database").
//! Logika bez procesu (conninfo, wersje, argumenty) w `crate::pg_dump`.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, BufReader};

use crate::db::postgres::PgDumpInfo;
use crate::db::types::DbError;
use crate::db::DatabaseBackend;
use crate::pg_dump::{self, classify, Conninfo, DumpOptions, PgDumpTool, StderrLine};
use crate::state::AppState;

async fn pg_backend(state: &AppState, connection_id: &str) -> Result<Arc<dyn DatabaseBackend>, DbError> {
    let b = state
        .connections
        .lock()
        .await
        .get(connection_id)
        .cloned()
        .ok_or_else(|| DbError::from("Not connected".to_string()))?;
    if b.as_postgres().is_none() {
        return Err(DbError::from("Backup with pg_dump is only available for PostgreSQL".to_string()));
    }
    Ok(b)
}

/// Znalezione binarki pg_dump (PATH + typowe katalogi instalacji), od najnowszej.
#[tauri::command]
pub async fn pg_dump_tools() -> Vec<PgDumpTool> {
    pg_dump::discover().await
}

/// Sprawdza wskazany recznie plik (czy to pg_dump i w jakiej wersji).
#[tauri::command]
pub async fn pg_dump_probe(path: String) -> Result<PgDumpTool, DbError> {
    pg_dump::probe(Path::new(&path)).await
}

/// Wersja serwera i liczba tabel do zrzutu (postep).
#[tauri::command]
pub async fn pg_dump_info(
    connection_id: String,
    database: String,
    state: State<'_, AppState>,
) -> Result<PgDumpInfo, DbError> {
    let b = pg_backend(&state, &connection_id).await?;
    b.as_postgres().unwrap().pg_dump_info(&database).await
}

#[derive(Clone, Serialize)]
struct DumpProgressEvent {
    dump_id: String,
    tables_done: u32,
    current_table: Option<String>,
    bytes: u64,
}

#[derive(Serialize)]
pub struct PgDumpResult {
    pub path: String,
    pub bytes: u64,
    pub tables: u32,
    pub elapsed_ms: u64,
    pub warnings: Vec<String>,
}

#[derive(Default)]
struct StderrState {
    tables_done: u32,
    current_table: Option<String>,
    errors: Vec<String>,
    warnings: Vec<String>,
    /// Ostatnie linie - gdy pg_dump padnie bez rozpoznanego `error:`.
    tail: VecDeque<String>,
}

impl StderrState {
    fn push(&mut self, line: &str) {
        if line.trim().is_empty() {
            return;
        }
        if self.tail.len() == 8 {
            self.tail.pop_front();
        }
        self.tail.push_back(line.to_string());
        match classify(line) {
            StderrLine::Table(t) => {
                self.tables_done += 1;
                self.current_table = Some(t);
            }
            // Kontynuacje bez prefiksu licza sie tylko po bledzie (inaczej to szum)
            StderrLine::Error(e)
                if (line.starts_with("pg_dump: ") || !self.errors.is_empty()) && self.errors.len() < 30 =>
            {
                self.errors.push(e)
            }
            StderrLine::Warning(w) if self.warnings.len() < 30 => self.warnings.push(w),
            _ => {}
        }
    }

    fn failure_message(&self, status: std::process::ExitStatus) -> String {
        let lines: Vec<&str> = if self.errors.is_empty() {
            self.tail.iter().map(String::as_str).collect()
        } else {
            self.errors.iter().map(String::as_str).collect()
        };
        if lines.is_empty() {
            format!("pg_dump failed ({})", status)
        } else {
            lines.join("\n")
        }
    }
}

/// Usuwa wpis przerwania przy kazdym wyjsciu (takze bledzie/panice).
struct DumpRegistration {
    dumps: Arc<tokio::sync::Mutex<std::collections::HashMap<String, tokio::sync::oneshot::Sender<()>>>>,
    id: String,
}

impl Drop for DumpRegistration {
    fn drop(&mut self) {
        let dumps = self.dumps.clone();
        let id = std::mem::take(&mut self.id);
        tauri::async_runtime::spawn(async move {
            dumps.lock().await.remove(&id);
        });
    }
}

struct AbortOnDrop(tauri::async_runtime::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Zrzut bazy `database` do pliku `output_path` (lokalnie). Postep jako zdarzenie
/// `pg-dump-progress`; przerwanie przez `cancel_pg_dump(dump_id)`. Zrzut idzie do
/// `<plik>.part` i zmienia nazwe dopiero po sukcesie.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn pg_dump_database(
    connection_id: String,
    dump_id: String,
    database: String,
    tool_path: String,
    output_path: String,
    options: DumpOptions,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<PgDumpResult, DbError> {
    let started = Instant::now();
    let b = pg_backend(&state, &connection_id).await?;

    let tool = pg_dump::probe(Path::new(&tool_path)).await?;
    // Ta sama runda sprawdza, ze polaczenie zyje i baza istnieje
    let info = b.as_postgres().unwrap().pg_dump_info(&database).await?;
    pg_dump::check_compatible(&tool, info.server_version_num)?;

    let source_cs = state
        .sources
        .lock()
        .await
        .get(&connection_id)
        .map(|s| s.connection_string.clone())
        .ok_or_else(|| DbError::from("Not connected".to_string()))?;
    let tunnel_port = state.tunnels.lock().await.get(&connection_id).map(|t| t.local_port);
    let conninfo: Conninfo = pg_dump::build_conninfo(&source_cs, &database, tunnel_port)?;

    let output = PathBuf::from(&output_path);
    let part = pg_dump::part_path(&output);
    let _ = tokio::fs::remove_file(&part).await;

    let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel();
    state.dumps.lock().await.insert(dump_id.clone(), cancel_tx);
    let _registration = DumpRegistration { dumps: state.dumps.clone(), id: dump_id.clone() };

    let mut cmd = pg_dump::dump_command(Path::new(&tool.path), &conninfo, pg_dump::dump_args(&options, &part));
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd
        .spawn()
        .map_err(|e| DbError::from(format!("Cannot start {}: {}", tool.path, e)))?;

    let stderr_state = Arc::new(StdMutex::new(StderrState::default()));
    let reader = {
        let stderr = child.stderr.take().expect("stderr piped");
        let st = stderr_state.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr);
            let mut buf = Vec::new();
            // Bajty, nie `lines()`: nazwy obiektow moga nie byc w UTF-8 (strona kodowa Windows)
            while let Ok(n) = reader.read_until(b'\n', &mut buf).await {
                if n == 0 {
                    break;
                }
                let line = String::from_utf8_lossy(&buf);
                st.lock().unwrap().push(line.trim_end_matches(['\r', '\n']));
                buf.clear();
            }
        })
    };

    let _ticker = {
        let st = stderr_state.clone();
        let part = part.clone();
        let id = dump_id.clone();
        let app = app.clone();
        AbortOnDrop(tauri::async_runtime::spawn(async move {
            let mut last: Option<(u32, u64)> = None;
            let mut interval = tokio::time::interval(Duration::from_millis(300));
            loop {
                interval.tick().await;
                let bytes = tokio::fs::metadata(&part).await.map(|m| m.len()).unwrap_or(0);
                let (tables_done, current_table) = {
                    let s = st.lock().unwrap();
                    (s.tables_done, s.current_table.clone())
                };
                if last != Some((tables_done, bytes)) {
                    last = Some((tables_done, bytes));
                    let _ = app.emit(
                        "pg-dump-progress",
                        DumpProgressEvent { dump_id: id.clone(), tables_done, current_table, bytes },
                    );
                }
            }
        }))
    };

    let status = tokio::select! {
        status = child.wait() => Some(status.map_err(|e| DbError::from(format!("pg_dump: {}", e)))?),
        _ = &mut cancel_rx => None,
    };
    let Some(status) = status else {
        let _ = child.kill().await;
        let _ = reader.await;
        let _ = tokio::fs::remove_file(&part).await;
        return Err(DbError::from("Backup cancelled".to_string()));
    };
    let _ = reader.await;

    if !status.success() {
        let _ = tokio::fs::remove_file(&part).await;
        let msg = stderr_state.lock().unwrap().failure_message(status);
        return Err(DbError::from(msg));
    }

    tokio::fs::rename(&part, &output)
        .await
        .map_err(|e| DbError::from(format!("Backup written to {}, but renaming it failed: {}", part.display(), e)))?;
    let bytes = tokio::fs::metadata(&output).await.map(|m| m.len()).unwrap_or(0);
    let s = stderr_state.lock().unwrap();
    Ok(PgDumpResult {
        path: output_path,
        bytes,
        tables: s.tables_done,
        elapsed_ms: started.elapsed().as_millis() as u64,
        warnings: s.warnings.clone(),
    })
}

/// Przerywa trwajacy backup (zabija pg_dump, usuwa plik roboczy).
#[tauri::command]
pub async fn cancel_pg_dump(dump_id: String, state: State<'_, AppState>) -> Result<(), DbError> {
    if let Some(tx) = state.dumps.lock().await.remove(&dump_id) {
        let _ = tx.send(());
    }
    Ok(())
}
