//! Backup bazy do pliku lokalnego narzedziem zewnetrznym (okno "Back up database").
//! Komendy tylko skladaja kroki: co jest silnika - `crate::dump::<silnik>`, wykrywanie
//! binarek - `dump::discovery`, proces i postep - `dump::run`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Instant;

use futures_util::future::join_all;
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::watch;

use crate::db::types::DbError;
use crate::db::DatabaseBackend;
use crate::dump::discovery::probe;
use crate::dump::run::{self, unless_cancelled, CancelRx};
use crate::dump::{
    self, CompatLevel, DumpEngine, DumpOptions, DumpRequest, DumpServer, DumpStats, DumpTool, ToolChoice,
};
use crate::state::AppState;

/// Kod bledu: plik docelowy istnieje, a nadpisanie nie zostalo potwierdzone.
const OUTPUT_EXISTS: &str = "output_exists";

async fn backend_and_engine(
    state: &AppState,
    connection_id: &str,
) -> Result<(Arc<dyn DatabaseBackend>, &'static dyn DumpEngine), DbError> {
    let b = state.backend(connection_id).await?;
    let engine = engine_of(&*b)?;
    Ok((b, engine))
}

fn engine_of(b: &dyn DatabaseBackend) -> Result<&'static dyn DumpEngine, DbError> {
    dump::engine_for(&b.engine())
        .ok_or_else(|| DbError::from("Backup to a file is not supported for this database engine".to_string()))
}

#[derive(Serialize)]
pub struct DumpSetup {
    pub server: DumpServer,
    pub tool_name: &'static str,
    /// Wykryte binarki i wskazane recznie (`custom_paths`), od najnowszej, z ocena zgodnosci.
    pub tools: Vec<ToolChoice>,
    pub install_hint: &'static str,
}

/// Dane do okna: serwer + narzedzia (wykryte - z cache, chyba ze `rescan` - i wskazane
/// wczesniej recznie). Statystyki bazy osobno (`dump_stats`), zeby nie blokowaly okna.
#[tauri::command]
pub async fn dump_setup(
    connection_id: String,
    database: String,
    custom_paths: Vec<String>,
    rescan: bool,
    state: State<'_, AppState>,
) -> Result<DumpSetup, DbError> {
    let (b, engine) = backend_and_engine(&state, &connection_id).await?;
    let (server, found, custom) = tokio::join!(
        b.dump_server(&database),
        state.dump_tools.get(engine, rescan),
        // Wskazane recznie, ktorych juz nie ma albo ktore przestaly byc narzedziem - pomijane
        join_all(custom_paths.iter().map(|p| probe(engine, Path::new(p)))),
    );
    let server = server?;
    let mut tools: Vec<DumpTool> = found;
    for t in custom.into_iter().flatten() {
        if !tools.iter().any(|x| x.path == t.path) {
            tools.push(t);
        }
    }
    tools.sort_by_key(|t| std::cmp::Reverse(t.version));
    Ok(DumpSetup {
        tools: tools.into_iter().map(|t| ToolChoice::new(engine, t, &server)).collect(),
        server,
        tool_name: engine.tool_name(),
        install_hint: engine.install_hint(),
    })
}

/// Liczba tabel i rozmiar bazy (postep "N z M", naglowek okna).
#[tauri::command]
pub async fn dump_stats(
    connection_id: String,
    database: String,
    state: State<'_, AppState>,
) -> Result<DumpStats, DbError> {
    state.backend(&connection_id).await?.dump_stats(&database).await
}

/// Sprawdza wskazany recznie plik (czy to narzedzie tego silnika, wersja) i ocenia go
/// wzgledem serwera z `dump_setup` - bez ponownego pytania serwera.
#[tauri::command]
pub async fn dump_probe(
    connection_id: String,
    path: String,
    server: DumpServer,
    state: State<'_, AppState>,
) -> Result<ToolChoice, DbError> {
    let (_, engine) = backend_and_engine(&state, &connection_id).await?;
    let tool = probe(engine, Path::new(&path)).await?;
    Ok(ToolChoice::new(engine, tool, &server))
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

type DumpRegistry = Arc<StdMutex<HashMap<String, watch::Sender<bool>>>>;

/// Wpis Stop dla zrzutu; usuwany przy kazdym wyjsciu (takze bledzie/panice).
struct DumpRegistration {
    dumps: DumpRegistry,
    id: String,
}

impl DumpRegistration {
    /// Stop wyslany, zanim zrzut sie zarejestrowal (wyscig IPC), zostawia wpis z `true` -
    /// wtedy zrzut konczy sie od razu.
    fn new(dumps: &DumpRegistry, id: &str) -> (Self, CancelRx) {
        let rx = {
            let mut map = dumps.lock().unwrap_or_else(|e| e.into_inner());
            match map.get(id) {
                Some(tx) => tx.subscribe(),
                None => {
                    let (tx, rx) = watch::channel(false);
                    map.insert(id.to_string(), tx);
                    rx
                }
            }
        };
        (DumpRegistration { dumps: dumps.clone(), id: id.to_string() }, rx)
    }
}

impl Drop for DumpRegistration {
    fn drop(&mut self) {
        self.dumps.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.id);
    }
}

/// Gdzie zapisac: plik docelowy nie moze byc katalogiem, istniejacy plik tylko po
/// potwierdzeniu (`overwrite`), katalog formatu directory - tylko nowy.
async fn check_output(output: &Path, options: &DumpOptions, overwrite: bool) -> Result<(), DbError> {
    let Ok(meta) = tokio::fs::metadata(output).await else {
        return Ok(());
    };
    if options.writes_directory() {
        return Err(DbError::from(format!(
            "{} already exists. The directory format needs a new directory name.",
            output.display()
        )));
    }
    if meta.is_dir() {
        return Err(DbError::from(format!("{} is a directory", output.display())));
    }
    if !overwrite {
        return Err(DbError {
            message: format!("{} already exists", output.display()),
            code: Some(OUTPUT_EXISTS.to_string()),
        });
    }
    Ok(())
}

/// Zrzut bazy `database` do lokalnego `output_path` (plik albo katalog). Postep:
/// zdarzenie `dump-progress`; przerwanie: `cancel_dump(dump_id)` - dziala od pierwszej
/// chwili, takze przed startem narzedzia. Zrzut idzie do `<cel>.<id>.part` i zmienia
/// nazwe dopiero po sukcesie.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn dump_database(
    connection_id: String,
    dump_id: String,
    database: String,
    tool_path: String,
    output_path: String,
    overwrite: bool,
    options: DumpOptions,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<DumpResult, DbError> {
    let started = Instant::now();
    let (_registration, mut cancel) = DumpRegistration::new(&state.dumps, &dump_id);

    let (b, source) = state.backend_and_source(&connection_id).await?;
    let engine = engine_of(&*b)?;
    if options.engine() != b.engine() {
        return Err(DbError::from("Backup options do not match the connection's database engine".to_string()));
    }

    let tool = unless_cancelled(&mut cancel, probe(engine, Path::new(&tool_path))).await?;
    // Ta sama runda sprawdza, ze polaczenie zyje i baza istnieje
    let server = unless_cancelled(&mut cancel, b.dump_server(&database)).await?;
    let compat = engine.compat(&tool, &server);
    if compat.level == CompatLevel::Incompatible {
        return Err(DbError::from(compat.message.unwrap_or_default()));
    }

    let output = PathBuf::from(&output_path);
    check_output(&output, &options, overwrite).await?;
    let part = dump::part_path(&output, &uuid::Uuid::new_v4().simple().to_string()[..8]);

    // Pliki tymczasowe z danymi logowania zyja tyle co `prepared`
    let prepared = engine.prepare(&DumpRequest {
        tool: &tool,
        server: &server,
        source: &source,
        database: &database,
        out: &part,
        options: &options,
    })?;
    if *cancel.borrow() {
        return Err(run::cancelled());
    }

    let finished = {
        let id = dump_id.clone();
        run::run(engine, prepared, part.clone(), &mut cancel, move |p| {
            let _ = app.emit(
                "dump-progress",
                DumpProgressEvent { dump_id: id.clone(), tables_done: p.tables_done, current_table: p.current_table, bytes: p.bytes },
            );
        })
        .await?
    };

    tokio::fs::rename(&part, &output)
        .await
        .map_err(|e| DbError::from(format!("Backup written to {}, but renaming it failed: {}", part.display(), e)))?;
    Ok(DumpResult {
        bytes: run::output_size(&output).await,
        path: output_path,
        tables: finished.tables_done,
        elapsed_ms: started.elapsed().as_millis() as u64,
        warnings: finished.warnings,
    })
}

/// Przerywa backup (zabija proces, usuwa plik roboczy). Wyslany przed rejestracja
/// zrzutu zostaje zapamietany (patrz `DumpRegistration::new`).
#[tauri::command]
pub async fn cancel_dump(dump_id: String, state: State<'_, AppState>) -> Result<(), DbError> {
    let mut map = state.dumps.lock().unwrap_or_else(|e| e.into_inner());
    map.entry(dump_id).or_insert_with(|| watch::channel(false).0).send_replace(true);
    Ok(())
}
