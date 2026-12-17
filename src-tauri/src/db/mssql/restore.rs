//! RESTORE DATABASE z pliku .bak (tylko SQL Server): przegladanie systemu plikow
//! serwera, odczyt zawartosci backupu, generowanie skryptu i wykonanie z postepem.
//!
//! Plik .bak czyta serwer, nie aplikacja - wszystkie sciezki sa sciezkami na hoscie
//! SQL Servera (Windows albo Linux).

use std::time::Duration;

use serde::{Deserialize, Serialize};
use tiberius::Row;

use super::{is_connection_error, map_tiberius_error, quote_ident, sql_string, MssqlBackend, MssqlClient};
use crate::db::types::DbError;

/// Maksymalna liczba wpisow katalogu - limit po stronie serwera (TOP), zeby folder
/// z dziesiatkami tysiecy plikow .trn nie szedl w calosci przez siec.
const MAX_DIR_ENTRIES: i32 = 5000;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(1000);
/// Rozmiary i daty plikow (sys.dm_os_enumerate_filesystem) sa dodatkiem - nie czekamy dlugo.
const DIR_DETAILS_TIMEOUT: Duration = Duration::from_secs(5);
/// HEADERONLY/FILELISTONLY i listowanie na udziale sieciowym moga trwac (timeout SMB).
const BACKUP_READ_TIMEOUT: Duration = Duration::from_secs(120);

/// Jeden poziom katalogu przez xp_dirtree (glebokosc 1 - nigdy rekurencyjnie).
/// Limit i filtr rozszerzen po stronie serwera. Pierwszy zestaw: liczniki (zawsze
/// 1 wiersz), drugi: wpisy. xp_dirtree milczy o nieistniejacym katalogu, wiec pusty
/// wynik sprawdzamy jeszcze przez xp_fileexist (gdy wolno; bez uprawnien - pomijamy).
const LIST_DIR_SQL: &str = "SET NOCOUNT ON;
CREATE TABLE #d (name nvarchar(4000), depth int, is_file int);
INSERT INTO #d EXEC master.sys.xp_dirtree @P1, 1, 1;
IF NOT EXISTS (SELECT 1 FROM #d)
BEGIN
    DECLARE @is_dir int = NULL;
    CREATE TABLE #fe (file_exists int, is_dir int, parent_exists int);
    BEGIN TRY
        INSERT INTO #fe EXEC master.sys.xp_fileexist @P1;
        SELECT @is_dir = is_dir FROM #fe;
    END TRY
    BEGIN CATCH
    END CATCH;
    IF @is_dir = 0
    BEGIN
        RAISERROR(N'Folder not found on the server, or the SQL Server service account cannot read it.', 16, 1);
        RETURN;
    END
END;
SELECT ISNULL(SUM(CASE WHEN is_file = 0 THEN 1 ELSE 0 END), 0) AS dirs,
       ISNULL(SUM(CASE WHEN is_file = 1 AND NOT (LOWER(name) LIKE N'%.bak' OR LOWER(name) LIKE N'%.bck' OR LOWER(name) LIKE N'%.backup') THEN 1 ELSE 0 END), 0) AS hidden,
       COUNT(*) AS total
FROM #d;
SELECT TOP (@P3) name, is_file FROM #d
WHERE is_file = 0 OR @P2 = 1
   OR LOWER(name) LIKE N'%.bak' OR LOWER(name) LIKE N'%.bck' OR LOWER(name) LIKE N'%.backup'
ORDER BY is_file, name;";

#[derive(Debug, Clone, Serialize)]
pub struct FsRoot {
    pub path: String,
    /// Wolne miejsce (xp_fixeddrives), gdy dostepne.
    pub free_mb: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RestoreServerInfo {
    /// `\` (Windows) albo `/` (Linux).
    pub separator: String,
    pub roots: Vec<FsRoot>,
    pub default_data_dir: Option<String>,
    pub default_log_dir: Option<String>,
    pub default_backup_dir: Option<String>,
    pub machine_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FsEntry {
    pub name: String,
    pub is_dir: bool,
    pub size: Option<i64>,
    /// `YYYY-MM-DD HH:MM:SS` (czas serwera).
    pub modified: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DirListing {
    pub path: String,
    pub entries: Vec<FsEntry>,
    /// Rozmiary i daty plikow dostepne.
    pub detailed: bool,
    /// Dlaczego bez rozmiarow/dat: "subfolders" (katalog ma podkatalogi - DMV moglby
    /// skanowac rekurencyjnie) albo "permissions".
    pub details_unavailable: Option<String>,
    pub dir_count: i64,
    /// Pliki ukryte filtrem (nie-backupy), gdy `all_files == false`.
    pub hidden_files: i64,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct TargetInfo {
    /// Baza istnieje (DB_ID, takze bazy systemowe).
    pub exists: bool,
    /// Jej pliki (domyslne cele MOVE przy nadpisywaniu).
    pub files: Vec<BackupFile>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BackupSet {
    pub position: i32,
    /// 1 = pelny, 2 = log, 4 = plik, 5 = roznicowy, ... (RESTORE HEADERONLY BackupType)
    pub backup_type: i32,
    pub database_name: Option<String>,
    pub server_name: Option<String>,
    pub backup_name: Option<String>,
    pub start_date: Option<String>,
    pub finish_date: Option<String>,
    pub size: Option<f64>,
    pub compressed_size: Option<f64>,
    pub software_version: Option<String>,
    pub recovery_model: Option<String>,
    pub is_copy_only: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct BackupFile {
    pub logical_name: String,
    pub physical_name: String,
    /// D = dane, L = log, F = full-text, S = FILESTREAM
    pub file_type: String,
    pub filegroup: Option<String>,
    pub size: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileMove {
    pub logical_name: String,
    pub physical_name: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RestoreOptions {
    pub backup_path: String,
    pub position: i32,
    pub database: String,
    pub files: Vec<FileMove>,
    pub replace: bool,
    pub close_connections: bool,
    pub recovery: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct RestoreProgress {
    pub percent: f64,
    pub eta_ms: Option<i64>,
}

/// Skrypt RESTORE wg opcji (podglad w oknie = to, co zostanie wykonane).
pub fn build_restore_sql(opts: &RestoreOptions) -> String {
    let db = quote_ident(&opts.database);
    let db_lit = sql_string(&opts.database);
    let mut sql = String::new();

    if opts.close_connections {
        // Tylko baza ONLINE: ALTER na bazie w stanie RESTORING konczy sie bledem
        sql.push_str(&format!(
            "IF DATABASEPROPERTYEX({db_lit}, 'Status') = 'ONLINE'\n    ALTER DATABASE {db} SET SINGLE_USER WITH ROLLBACK IMMEDIATE;\n\n"
        ));
    }

    let mut with = vec![format!("FILE = {}", opts.position)];
    for f in &opts.files {
        with.push(format!(
            "MOVE {} TO {}",
            sql_string(&f.logical_name),
            sql_string(&f.physical_name)
        ));
    }
    if opts.replace {
        with.push("REPLACE".into());
    }
    with.push(if opts.recovery { "RECOVERY" } else { "NORECOVERY" }.into());
    with.push("STATS = 5".into());

    sql.push_str(&format!(
        "RESTORE DATABASE {db}\nFROM DISK = {}\nWITH {};\n",
        sql_string(&opts.backup_path),
        with.join(",\n     ")
    ));

    if opts.close_connections && opts.recovery {
        sql.push_str(&format!(
            "\nIF DATABASEPROPERTYEX({db_lit}, 'UserAccess') = 'SINGLE_USER'\n    ALTER DATABASE {db} SET MULTI_USER;\n"
        ));
    }
    sql
}

fn col_str(row: &Row, col: &str) -> Option<String> {
    row.try_get::<&str, _>(col).ok().flatten().map(|s| s.to_string())
}

fn col_num(row: &Row, col: &str) -> Option<f64> {
    if let Ok(Some(v)) = row.try_get::<u8, _>(col) {
        return Some(v as f64);
    }
    if let Ok(Some(v)) = row.try_get::<i16, _>(col) {
        return Some(v as f64);
    }
    if let Ok(Some(v)) = row.try_get::<i32, _>(col) {
        return Some(v as f64);
    }
    if let Ok(Some(v)) = row.try_get::<i64, _>(col) {
        return Some(v as f64);
    }
    if let Ok(Some(v)) = row.try_get::<f64, _>(col) {
        return Some(v);
    }
    if let Ok(Some(v)) = row.try_get::<tiberius::numeric::Numeric, _>(col) {
        return Some(v.value() as f64 / 10f64.powi(v.scale() as i32));
    }
    None
}

fn col_bool(row: &Row, col: &str) -> bool {
    if let Ok(Some(v)) = row.try_get::<bool, _>(col) {
        return v;
    }
    col_num(row, col).is_some_and(|v| v != 0.0)
}

fn col_date(row: &Row, col: &str) -> Option<String> {
    row.try_get::<chrono::NaiveDateTime, _>(col)
        .ok()
        .flatten()
        .map(|d| d.format("%Y-%m-%d %H:%M:%S").to_string())
}

/// Katalog nadrzedny sciezki pliku (bez koncowego separatora).
fn parent_dir(path: &str) -> Option<String> {
    let idx = path.rfind(['\\', '/'])?;
    Some(path[..idx].to_string())
}

async fn first_result(client: &mut MssqlClient, sql: &str) -> Result<Vec<Row>, tiberius::error::Error> {
    client.query(sql, &[]).await?.into_first_result().await
}

/// Zapytanie z limitem czasu (blad = przekroczenie). Polaczenie po przekroczeniu jest
/// w nieznanym stanie - wolajacy je porzuca.
async fn with_timeout<T>(
    limit: Duration,
    what: &str,
    fut: impl std::future::Future<Output = Result<T, tiberius::error::Error>>,
) -> Result<T, DbError> {
    match tokio::time::timeout(limit, fut).await {
        Ok(r) => r.map_err(map_tiberius_error),
        Err(_) => Err(DbError::from(format!("{} timed out after {} s", what, limit.as_secs()))),
    }
}

/// Wyniki zapytania jako zestawy (nowy zestaw na kazde Metadata, takze pusty).
async fn result_sets(stream: tiberius::QueryStream<'_>) -> Result<Vec<Vec<Row>>, tiberius::error::Error> {
    use futures_util::TryStreamExt;
    let mut sets: Vec<Vec<Row>> = Vec::new();
    let mut stream = stream;
    while let Some(item) = stream.try_next().await? {
        match item {
            tiberius::QueryItem::Metadata(_) => sets.push(Vec::new()),
            tiberius::QueryItem::Row(row) => {
                if let Some(last) = sets.last_mut() {
                    last.push(row);
                }
            }
        }
    }
    Ok(sets)
}

impl MssqlBackend {
    /// Ustawienia serwera dla okna restore. Osobne polaczenie - nie blokuje drzewa.
    pub(crate) async fn restore_server_info(&self) -> Result<RestoreServerInfo, DbError> {
        let mut client = self.quick_client().await?;
        let client = &mut client;

        let props = first_result(
            client,
            "SELECT CAST(SERVERPROPERTY('InstanceDefaultDataPath') AS nvarchar(4000)) AS data_dir, \
                    CAST(SERVERPROPERTY('InstanceDefaultLogPath') AS nvarchar(4000)) AS log_dir, \
                    CAST(SERVERPROPERTY('InstanceDefaultBackupPath') AS nvarchar(4000)) AS backup_dir, \
                    CAST(SERVERPROPERTY('MachineName') AS nvarchar(256)) AS machine, \
                    (SELECT TOP 1 physical_name FROM sys.master_files WHERE database_id = 1 AND type = 0) AS master_data, \
                    (SELECT TOP 1 physical_name FROM sys.master_files WHERE database_id = 1 AND type = 1) AS master_log",
        )
        .await
        .map_err(map_tiberius_error)?;
        let row = props.first();
        let get = |c: &str| row.and_then(|r| col_str(r, c)).filter(|s| !s.is_empty());
        let trim = |s: String| {
            let t = s.trim_end_matches(['\\', '/']);
            if t.is_empty() || t.ends_with(':') { s } else { t.to_string() }
        };
        let master_data = get("master_data");
        let default_data_dir = get("data_dir").or_else(|| master_data.as_deref().and_then(parent_dir)).map(trim);
        let default_log_dir = get("log_dir")
            .or_else(|| get("master_log").as_deref().and_then(parent_dir))
            .map(trim);
        let default_backup_dir = get("backup_dir").map(trim);
        let machine_name = get("machine");

        // sys.dm_os_host_info: SQL Server 2017+. Starsze = zawsze Windows.
        let platform = match first_result(client, "SELECT host_platform FROM sys.dm_os_host_info").await {
            Ok(rows) => rows.first().and_then(|r| col_str(r, "host_platform")),
            Err(e) if !is_connection_error(&e) => None,
            Err(e) => return Err(map_tiberius_error(e)),
        };
        let is_linux = platform.is_some_and(|p| p.eq_ignore_ascii_case("linux"))
            || master_data.as_deref().is_some_and(|p| p.starts_with('/'));

        let mut roots = Vec::new();
        if is_linux {
            roots.push(FsRoot { path: "/".into(), free_mb: None });
        } else {
            // xp_fixeddrives zwykle wymaga sysadmin - bez tego dyski z domyslnych sciezek.
            // Limit czasu: odlaczony dysk sieciowy potrafi zawiesic odpytywanie.
            match with_timeout(DIR_DETAILS_TIMEOUT, "Listing drives", first_result(client, "EXEC master.sys.xp_fixeddrives")).await {
                Ok(rows) => {
                    for r in &rows {
                        if let Some(drive) = col_str(r, "drive") {
                            roots.push(FsRoot {
                                path: format!("{}:\\", drive.trim()),
                                free_mb: col_num(r, "MB free").map(|v| v as i64),
                            });
                        }
                    }
                }
                Err(e) => log::info!("xp_fixeddrives unavailable: {}", e.message),
            }
            if roots.is_empty() {
                for p in [&default_data_dir, &default_log_dir, &default_backup_dir].into_iter().flatten() {
                    if p.len() >= 2 && p.as_bytes()[1] == b':' {
                        let root = format!("{}\\", p[..2].to_uppercase());
                        if !roots.iter().any(|r| r.path == root) {
                            roots.push(FsRoot { path: root, free_mb: None });
                        }
                    }
                }
            }
        }

        Ok(RestoreServerInfo {
            separator: if is_linux { "/" } else { "\\" }.into(),
            roots,
            default_data_dir,
            default_log_dir,
            default_backup_dir,
            machine_name,
        })
    }

    /// Zawartosc jednego katalogu na serwerze.
    ///
    /// Struktura zawsze z xp_dirtree (glebokosc 1). sys.dm_os_enumerate_filesystem
    /// (rozmiary, daty) przeszukuje tez podkatalogi, wiec wolamy go tylko dla katalogow
    /// bez podkatalogow - wtedy przeszukuje dokladnie ten jeden poziom. Kazde wywolanie
    /// na osobnym polaczeniu: wolny udzial sieciowy nie blokuje drzewa ani podpowiedzi.
    pub(crate) async fn restore_list_dir(&self, path: &str, all_files: bool) -> Result<DirListing, DbError> {
        let mut client = self.quick_client().await?;
        let path_owned = path.to_string();
        let all = if all_files { 1i32 } else { 0i32 };
        let limit = MAX_DIR_ENTRIES + 1;

        let sets = with_timeout(BACKUP_READ_TIMEOUT, "Listing folder", async {
            let stream = client.query(LIST_DIR_SQL, &[&path_owned, &all, &limit]).await?;
            result_sets(stream).await
        })
        .await?;

        let counts = sets.first().and_then(|s| s.first());
        let dir_count = counts.and_then(|r| col_num(r, "dirs")).unwrap_or(0.0) as i64;
        let hidden_files = if all_files { 0 } else { counts.and_then(|r| col_num(r, "hidden")).unwrap_or(0.0) as i64 };

        let mut entries: Vec<FsEntry> = sets
            .get(1)
            .map(|rows| {
                rows.iter()
                    .filter_map(|r| {
                        let name = col_str(r, "name")?;
                        let is_dir = col_num(r, "is_file").is_none_or(|v| v == 0.0);
                        Some(FsEntry { name, is_dir, size: None, modified: None })
                    })
                    .filter(|e| e.name != "." && e.name != "..")
                    .collect()
            })
            .unwrap_or_default();
        let truncated = entries.len() > MAX_DIR_ENTRIES as usize;
        entries.truncate(MAX_DIR_ENTRIES as usize);

        let has_files = entries.iter().any(|e| !e.is_dir);
        let (detailed, details_unavailable) = if dir_count > 0 {
            (false, Some("subfolders".to_string()))
        } else if !has_files {
            (true, None)
        } else {
            match self.dir_file_details(&mut client, &path_owned).await {
                Ok(details) => {
                    for e in entries.iter_mut() {
                        if let Some((size, modified)) = details.get(&e.name) {
                            e.size = *size;
                            e.modified = modified.clone();
                        }
                    }
                    (true, None)
                }
                Err(e) => {
                    log::info!("dm_os_enumerate_filesystem unavailable: {}", e.message);
                    (false, Some("permissions".to_string()))
                }
            }
        };

        Ok(DirListing {
            path: path.to_string(),
            entries,
            detailed,
            details_unavailable,
            dir_count,
            hidden_files,
            truncated,
        })
    }

    /// Rozmiary i daty plikow katalogu BEZ podkatalogow (2017+, VIEW SERVER STATE).
    async fn dir_file_details(
        &self,
        client: &mut MssqlClient,
        path: &str,
    ) -> Result<std::collections::HashMap<String, (Option<i64>, Option<String>)>, DbError> {
        let path_owned = path.to_string();
        let limit = MAX_DIR_ENTRIES + 1;
        let rows = with_timeout(DIR_DETAILS_TIMEOUT, "Reading file details", async {
            client
                .query(
                    "SELECT TOP (@P2) file_or_directory_name AS name, \
                            CAST(size_in_bytes AS bigint) AS size, \
                            CONVERT(nvarchar(19), last_write_time, 120) AS modified \
                     FROM sys.dm_os_enumerate_filesystem(@P1, N'*') \
                     WHERE is_directory = 0",
                    &[&path_owned, &limit],
                )
                .await?
                .into_first_result()
                .await
        })
        .await?;
        Ok(rows
            .iter()
            .filter_map(|r| {
                Some((col_str(r, "name")?, (col_num(r, "size").map(|v| v as i64), col_str(r, "modified"))))
            })
            .collect())
    }

    /// RESTORE HEADERONLY - zestawy kopii w pliku. Osobne polaczenie: odczyt duzego albo
    /// sieciowego pliku trwa i nie moze blokowac polaczenia metadanych.
    pub(crate) async fn restore_read_headers(&self, backup_path: &str) -> Result<Vec<BackupSet>, DbError> {
        let mut client = self.quick_client().await?;
        let sql = format!("RESTORE HEADERONLY FROM DISK = {}", sql_string(backup_path));
        let rows = with_timeout(BACKUP_READ_TIMEOUT, "Reading backup header", first_result(&mut client, &sql)).await?;

        Ok(rows
            .iter()
            .map(|r| {
                let version = match (
                    col_num(r, "SoftwareVersionMajor"),
                    col_num(r, "SoftwareVersionMinor"),
                    col_num(r, "SoftwareVersionBuild"),
                ) {
                    (Some(a), Some(b), Some(c)) => Some(format!("{}.{}.{}", a, b, c)),
                    _ => None,
                };
                BackupSet {
                    position: col_num(r, "Position").unwrap_or(1.0) as i32,
                    backup_type: col_num(r, "BackupType").unwrap_or(0.0) as i32,
                    database_name: col_str(r, "DatabaseName"),
                    server_name: col_str(r, "ServerName"),
                    backup_name: col_str(r, "BackupName"),
                    start_date: col_date(r, "BackupStartDate"),
                    finish_date: col_date(r, "BackupFinishDate"),
                    size: col_num(r, "BackupSize"),
                    compressed_size: col_num(r, "CompressedBackupSize"),
                    software_version: version,
                    recovery_model: col_str(r, "RecoveryModel"),
                    is_copy_only: col_bool(r, "IsCopyOnly"),
                }
            })
            .collect())
    }

    /// RESTORE FILELISTONLY - pliki bazy w wybranym zestawie (do MOVE).
    pub(crate) async fn restore_read_files(&self, backup_path: &str, position: i32) -> Result<Vec<BackupFile>, DbError> {
        let mut client = self.quick_client().await?;
        let sql = format!(
            "RESTORE FILELISTONLY FROM DISK = {} WITH FILE = {}",
            sql_string(backup_path),
            position
        );
        let rows = with_timeout(BACKUP_READ_TIMEOUT, "Reading backup file list", first_result(&mut client, &sql)).await?;
        Ok(rows
            .iter()
            .map(|r| BackupFile {
                logical_name: col_str(r, "LogicalName").unwrap_or_default(),
                physical_name: col_str(r, "PhysicalName").unwrap_or_default(),
                file_type: col_str(r, "Type").unwrap_or_else(|| "D".into()).trim().to_string(),
                filegroup: col_str(r, "FileGroupName"),
                size: col_num(r, "Size"),
            })
            .collect())
    }

    /// Czy baza docelowa istnieje (wg serwera, takze systemowe) i jakie ma pliki.
    pub(crate) async fn restore_target_info(&self, database: &str) -> Result<TargetInfo, DbError> {
        let mut guard = self.meta_client().await?;
        let client = guard.as_mut().expect("meta client");
        let db = database.to_string();
        let stream = client
            .query(
                "SELECT CAST(CASE WHEN DB_ID(@P1) IS NULL THEN 0 ELSE 1 END AS int) AS ex; \
                 SELECT name, physical_name, \
                        CASE type WHEN 0 THEN 'D' WHEN 1 THEN 'L' WHEN 2 THEN 'S' WHEN 4 THEN 'F' ELSE 'D' END AS file_type \
                 FROM sys.master_files WHERE database_id = DB_ID(@P1) ORDER BY file_id",
                &[&db],
            )
            .await
            .map_err(|e| self.meta_err(e))?;
        let sets = result_sets(stream).await.map_err(|e| self.meta_err(e))?;
        let exists = sets
            .first()
            .and_then(|s| s.first())
            .and_then(|r| col_num(r, "ex"))
            .is_some_and(|v| v != 0.0);
        let files = sets
            .get(1)
            .map(|rows| {
                rows.iter()
                    .map(|r| BackupFile {
                        logical_name: col_str(r, "name").unwrap_or_default(),
                        physical_name: col_str(r, "physical_name").unwrap_or_default(),
                        file_type: col_str(r, "file_type").unwrap_or_else(|| "D".into()),
                        filegroup: None,
                        size: None,
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(TargetInfo { exists, files })
    }

    /// Wykonuje restore na osobnym polaczeniu (w `master`). SPID jest rejestrowany pod
    /// `restore_id`, wiec zwykle `cancel_query(restore_id)` przerywa go KILL-em.
    /// Postep z sys.dm_exec_requests drugim polaczeniem (gdy login go widzi).
    pub(crate) async fn restore_database<F>(
        &self,
        restore_id: &str,
        opts: &RestoreOptions,
        on_progress: F,
    ) -> Result<(), DbError>
    where
        F: Fn(RestoreProgress) + Send + Sync,
    {
        if opts.database.trim().is_empty() {
            return Err(DbError::from("Target database name is empty".to_string()));
        }
        // Polaczenie metadanych moze stac w nadpisywanej bazie (Database= w connection stringu)
        *self.meta.lock().await = None;

        let mut client = self.maintenance_client().await?;

        // Nadpisanie istniejacej bazy tylko jawnie (REPLACE). SQL Server sam by tego nie
        // wymusil: backup tej samej bazy w modelu SIMPLE nadpisuje ja bez REPLACE.
        let exists = client
            .query("SELECT CAST(CASE WHEN DB_ID(@P1) IS NULL THEN 0 ELSE 1 END AS int)", &[&opts.database.as_str()])
            .await
            .map_err(map_tiberius_error)?
            .into_row()
            .await
            .map_err(map_tiberius_error)?
            .and_then(|r| r.get::<i32, _>(0))
            .is_some_and(|v| v != 0);
        if exists && !opts.replace {
            return Err(DbError::from(format!(
                "Database {} already exists. Enable \"Overwrite the existing database\" (WITH REPLACE) to restore over it.",
                quote_ident(&opts.database)
            )));
        }

        let spid = super::current_spid(&mut client).await;
        let our_sessions = if opts.close_connections {
            super::sessions_in_database(&mut client, &opts.database).await
        } else {
            Vec::new()
        };
        let kill_lock = match spid {
            Some(spid) => Some(self.register_running(restore_id, spid).await),
            None => None,
        };

        let sql = build_restore_sql(opts);
        log::info!("MSSQL restore '{}' from '{}'", opts.database, opts.backup_path);

        // Postep jest opcjonalny - brak drugiego polaczenia nie blokuje restore
        let mut monitor = match spid {
            Some(_) => self.quick_client().await.ok(),
            None => None,
        };

        let result = {
            let restore = client.execute(sql.as_str(), &[]);
            tokio::pin!(restore);
            let mut tick = tokio::time::interval(PROGRESS_INTERVAL);
            tick.tick().await;
            loop {
                tokio::select! {
                    r = &mut restore => break r,
                    _ = tick.tick() => {
                        let (Some(m), Some(spid)) = (monitor.as_mut(), spid) else { continue };
                        match poll_progress(m, spid).await {
                            Ok(Some(p)) => on_progress(p),
                            Ok(None) => {}
                            Err(_) => monitor = None,
                        }
                    }
                }
            }
        };

        // Czeka na KILL w drodze, zanim polaczenie (i jego SPID) zostanie zwolnione
        self.finish_running(restore_id, kill_lock).await;

        if let Err(e) = result {
            let mut err = map_tiberius_error(e);
            if opts.close_connections {
                // Nieudany restore nie moze zostawic istniejacej bazy w SINGLE_USER
                let fix = format!(
                    "IF DATABASEPROPERTYEX({lit}, 'Status') = 'ONLINE' AND DATABASEPROPERTYEX({lit}, 'UserAccess') = 'SINGLE_USER' \
                     ALTER DATABASE {q} SET MULTI_USER",
                    lit = sql_string(&opts.database),
                    q = quote_ident(&opts.database)
                );
                let mut fixed = client.execute(fix.as_str(), &[]).await.is_ok();
                if !fixed {
                    if let Ok(mut retry) = self.maintenance_client().await {
                        fixed = retry.execute(fix.as_str(), &[]).await.is_ok();
                    }
                }
                if !fixed {
                    err.message.push_str(&format!(
                        "\n\nThe database may have been left in SINGLE_USER mode. Fix it with:\nALTER DATABASE {} SET MULTI_USER",
                        quote_ident(&opts.database)
                    ));
                }
            }
            if opts.replace {
                err.message.push_str(&format!(
                    "\n\nIf the restore was interrupted, the database may be stuck in the RESTORING state. \
                     Restore it again or drop it (DROP DATABASE {}).",
                    quote_ident(&opts.database)
                ));
            }
            return Err(err);
        }

        on_progress(RestoreProgress { percent: 100.0, eta_ms: Some(0) });
        self.mark_sessions_for_reconnect(&our_sessions).await;
        Ok(())
    }
}

async fn poll_progress(client: &mut MssqlClient, spid: i16) -> Result<Option<RestoreProgress>, tiberius::error::Error> {
    let rows = client
        .query(
            "SELECT CAST(percent_complete AS float) AS pct, CAST(estimated_completion_time AS bigint) AS eta \
             FROM sys.dm_exec_requests WHERE session_id = @P1",
            &[&spid],
        )
        .await?
        .into_first_result()
        .await?;
    Ok(rows.first().and_then(|r| {
        let percent = col_num(r, "pct")?;
        // 0% = jeszcze przygotowuje (np. zeruje pliki) - frontend pokazuje wtedy pasek nieokreslony
        Some(RestoreProgress { percent, eta_ms: col_num(r, "eta").map(|v| v as i64) })
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts() -> RestoreOptions {
        RestoreOptions {
            backup_path: r"C:\Backup\it's.bak".into(),
            position: 2,
            database: "Shop]Db".into(),
            files: vec![
                FileMove { logical_name: "Shop".into(), physical_name: r"D:\Data\Shop.mdf".into() },
                FileMove { logical_name: "Shop_log".into(), physical_name: r"D:\Log\Shop_log.ldf".into() },
            ],
            replace: true,
            close_connections: true,
            recovery: true,
        }
    }

    #[test]
    fn restore_sql_full() {
        let sql = build_restore_sql(&opts());
        assert!(sql.contains("ALTER DATABASE [Shop]]Db] SET SINGLE_USER WITH ROLLBACK IMMEDIATE"));
        assert!(sql.contains(r"FROM DISK = N'C:\Backup\it''s.bak'"));
        assert!(sql.contains("FILE = 2"));
        assert!(sql.contains(r"MOVE N'Shop_log' TO N'D:\Log\Shop_log.ldf'"));
        assert!(sql.contains("REPLACE"));
        assert!(sql.contains("RECOVERY"));
        assert!(sql.contains("SET MULTI_USER"));
    }

    #[test]
    fn restore_sql_minimal() {
        let mut o = opts();
        o.replace = false;
        o.close_connections = false;
        o.recovery = false;
        let sql = build_restore_sql(&o);
        assert!(!sql.contains("SINGLE_USER"));
        assert!(!sql.contains("REPLACE"));
        assert!(sql.contains("NORECOVERY"));
        assert!(!sql.contains("MULTI_USER"));
    }

    #[test]
    fn parent_dir_handles_both_separators() {
        assert_eq!(parent_dir(r"C:\Data\x.mdf").as_deref(), Some(r"C:\Data"));
        assert_eq!(parent_dir("/var/opt/mssql/data/x.mdf").as_deref(), Some("/var/opt/mssql/data"));
        assert_eq!(parent_dir("x.mdf"), None);
    }
}
