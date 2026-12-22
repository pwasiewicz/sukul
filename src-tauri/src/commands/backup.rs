//! Backup bazy do pliku lokalnego narzedziem zewnetrznym (okno "Back up database").
//! Wspolne dla silnikow: proces, postep, Stop, plik `.part`. Co jest silnika
//! (logowanie, argumenty, wersje, komunikaty) - `crate::dump::<silnik>`.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, BufReader};

use crate::db::types::{DbError, DumpServerInfo};
use crate::db::DatabaseBackend;
use crate::dump::{self, CompatLevel, DumpEngine, DumpOptions, DumpRequest, StderrLine, ToolChoice};
use crate::state::AppState;

async fn backend_and_engine(
    state: &AppState,
    connection_id: &str,
) -> Result<(Arc<dyn DatabaseBackend>, &'static dyn DumpEngine), DbError> {
    let b = state
        .connections
        .lock()
        .await
        .get(connection_id)
        .cloned()
        .ok_or_else(|| DbError::from("Not connected".to_string()))?;
    let engine = dump::engine_for(&b.engine())
        .ok_or_else(|| DbError::from("Backup to a file is not supported for this database engine".to_string()))?;
    Ok((b, engine))
}

fn choice(engine: &dyn DumpEngine, tool: dump::DumpTool, server: &DumpServerInfo) -> ToolChoice {
    let compat = engine.compat(&tool, server);
    ToolChoice { tool, compat }
}

#[derive(Serialize)]
pub struct DumpSetup {
    pub server: DumpServerInfo,
    pub tool_name: &'static str,
    /// Znalezione binarki (PATH + katalogi instalacji), od najnowszej, z ocena zgodnosci.
    pub tools: Vec<ToolChoice>,
    pub install_hint: &'static str,
}

/// Dane do okna: serwer, baza i znalezione narzedzia.
#[tauri::command]
pub async fn dump_setup(
    connection_id: String,
    database: String,
    state: State<'_, AppState>,
) -> Result<DumpSetup, DbError> {
    let (b, engine) = backend_and_engine(&state, &connection_id).await?;
    let (server, tools) = tokio::join!(b.dump_info(&database), dump::discover(engine));
    let server = server?;
    Ok(DumpSetup {
        tools: tools.into_iter().map(|t| choice(engine, t, &server)).collect(),
        server,
        tool_name: engine.tool_name(),
        install_hint: engine.install_hint(),
    })
}

/// Sprawdza wskazany recznie plik (czy to narzedzie tego silnika, wersja, zgodnosc).
#[tauri::command]
pub async fn dump_probe(
    connection_id: String,
    database: String,
    path: String,
    state: State<'_, AppState>,
) -> Result<ToolChoice, DbError> {
    let (b, engine) = backend_and_engine(&state, &connection_id).await?;
    let tool = dump::probe(engine, Path::new(&path)).await?;
    let server = b.dump_info(&database).await?;
    Ok(choice(engine, tool, &server))
}

#[derive(Clone, Serialize)]
struct DumpProgressEvent {
    dump_id: String,
    tables_done: u32,
    current_table: Option<String>,
    bytes: u64,
}

#[derive(Serialize)]
pub struct DumpResult {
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
    /// Ostatnie linie - gdy narzedzie padnie bez rozpoznanego bledu.
    tail: VecDeque<String>,
}

const MAX_LINES: usize = 30;

impl StderrState {
    fn push(&mut self, engine: &dyn DumpEngine, line: &str) {
        if line.trim().is_empty() {
            return;
        }
        if self.tail.len() == 8 {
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
            StderrLine::Error(e) if self.errors.len() < MAX_LINES => self.errors.push(e),
            StderrLine::Warning(w) if self.warnings.len() < MAX_LINES => self.warnings.push(w),
            _ => {}
        }
    }

    fn failure_message(&self, tool: &str, status: std::process::ExitStatus) -> String {
        let lines = if self.errors.is_empty() { self.tail.iter().cloned().collect() } else { self.errors.clone() };
        if lines.is_empty() {
            format!("{tool} failed ({status})")
        } else {
            lines.join("\n")
        }
    }
}

type DumpRegistry = Arc<tokio::sync::Mutex<std::collections::HashMap<String, tokio::sync::oneshot::Sender<()>>>>;

/// Usuwa wpis przerwania przy kazdym wyjsciu (takze bledzie/panice).
struct DumpRegistration {
    dumps: DumpRegistry,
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

/// Zrzut bazy `database` do pliku lokalnego `output_path`. Postep jako zdarzenie
/// `dump-progress`; przerwanie przez `cancel_dump(dump_id)`. Zrzut idzie do
/// `<plik>.part` i zmienia nazwe dopiero po sukcesie.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn dump_database(
    connection_id: String,
    dump_id: String,
    database: String,
    tool_path: String,
    output_path: String,
    options: DumpOptions,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<DumpResult, DbError> {
    let started = Instant::now();
    let (b, engine) = backend_and_engine(&state, &connection_id).await?;

    let tool = dump::probe(engine, Path::new(&tool_path)).await?;
    // Ta sama runda sprawdza, ze polaczenie zyje i baza istnieje
    let server = b.dump_info(&database).await?;
    let compat = engine.compat(&tool, &server);
    if compat.level == CompatLevel::Incompatible {
        return Err(DbError::from(compat.message.unwrap_or_default()));
    }

    let source_cs = state
        .sources
        .lock()
        .await
        .get(&connection_id)
        .map(|s| s.connection_string.clone())
        .ok_or_else(|| DbError::from("Not connected".to_string()))?;
    let tunnel_port = state.tunnels.lock().await.get(&connection_id).map(|t| t.local_port);

    let output = PathBuf::from(&output_path);
    let part = dump::part_path(&output);
    let _ = tokio::fs::remove_file(&part).await;

    // Pliki tymczasowe (np. haslo MySQL) zyja do konca funkcji - drop je usuwa
    let mut prepared = engine.prepare(&DumpRequest {
        tool: &tool,
        server: &server,
        connection_string: &source_cs,
        database: &database,
        tunnel_port,
        out_file: &part,
        options: &options,
    })?;

    let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel();
    state.dumps.lock().await.insert(dump_id.clone(), cancel_tx);
    let _registration = DumpRegistration { dumps: state.dumps.clone(), id: dump_id.clone() };

    prepared
        .command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let mut child = prepared
        .command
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
                st.lock().unwrap().push(engine, line.trim_end_matches(['\r', '\n']));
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
                        "dump-progress",
                        DumpProgressEvent { dump_id: id.clone(), tables_done, current_table, bytes },
                    );
                }
            }
        }))
    };

    let status = tokio::select! {
        status = child.wait() => Some(status.map_err(|e| DbError::from(format!("{}: {}", engine.tool_name(), e)))?),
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
        let msg = stderr_state.lock().unwrap().failure_message(engine.tool_name(), status);
        return Err(DbError::from(msg));
    }

    tokio::fs::rename(&part, &output)
        .await
        .map_err(|e| DbError::from(format!("Backup written to {}, but renaming it failed: {}", part.display(), e)))?;
    let bytes = tokio::fs::metadata(&output).await.map(|m| m.len()).unwrap_or(0);
    let s = stderr_state.lock().unwrap();
    let mut warnings = std::mem::take(&mut prepared.notes);
    warnings.extend(s.warnings.iter().cloned());
    Ok(DumpResult {
        path: output_path,
        bytes,
        tables: s.tables_done,
        elapsed_ms: started.elapsed().as_millis() as u64,
        warnings,
    })
}

/// Przerywa trwajacy backup (zabija proces, usuwa plik roboczy).
#[tauri::command]
pub async fn cancel_dump(dump_id: String, state: State<'_, AppState>) -> Result<(), DbError> {
    if let Some(tx) = state.dumps.lock().await.remove(&dump_id) {
        let _ = tx.send(());
    }
    Ok(())
}
