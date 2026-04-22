# Sukul - Desktop SQL Client

Lekki desktop SQL client. PostgreSQL, SQL Server, MySQL.

## Tech Stack

- **Backend:** Tauri 2 (Rust) — `tokio-postgres`/`deadpool-postgres`, `tiberius` (MSSQL), `mysql_async`, `russh`/`russh-keys` (SSH), `rust_decimal`, `chrono`, `uuid`, `aes`/`cbc` (DBeaver import)
- **Frontend:** React 19, TypeScript, Monaco Editor, Tailwind CSS v4 (3 motywy: Mocha/Latte/Gray), `sql-formatter`, `html-to-image`
- **Build:** pnpm, Vite 7, dev/build z **Windows** (nie WSL): `pnpm tauri dev` / `pnpm tauri build`

## Architektura

### Rust (`src-tauri/src/`)
- `db/mod.rs` — trait `DatabaseBackend` (async_trait), każdy silnik = osobny plik
- `db/types.rs` — QueryResult, ColumnMeta, TableInfo, ColumnInfo, RoutineInfo, DbError, DatabaseEngine, SavedConnectionConfig (z `ssh_tunnel`), WorkspaceItem (serde tagged enum), Workspace
- `db/postgres.rs` — `PostgresBackend`: deadpool-postgres, per-database pool cache (`client_for_db(database)`), `normalize_connection_string()` (.NET→PG), `pg_value_to_json()`, `EwkbReader` (PostGIS EWKB→WKT), `running_pids` (cancel tracking)
- `db/mssql.rs` — `MssqlBackend`: tiberius, `Arc<Mutex<Client>>` (single conn for queries), `schema_client()` (osobne TCP dla metadanych), natywne ADO.NET parsing
- `db/mysql.rs` — `MysqlBackend`: mysql_async Pool, URL i key-value, database=schema, `running_connection_ids` (cancel tracking)
- `ssh_tunnel.rs` — local port forwarding via `russh`, transparent rewrite connection string na `localhost:random_port`
- `state.rs` — `AppState`: connections `HashMap<String, Arc<dyn DatabaseBackend>>` + tunnels `HashMap<String, SshTunnel>`
- `commands/` — connection (z SSH), query (`execute_query` + `cancel_query`), schema (`get_routines`, `get_routine_definition`, `build_select_query`), export (`write_file`, `read_file`, `read_file_raw`), workspace (load/save JSON), import (DBeaver)

### Frontend (`src/`)
- `AppLayout.tsx` — layout z recznym resize, `useTabs`, screenshot (html-to-image)
- `TopMenu.tsx` — File menu: Open/Save/SaveAs/Format/Screenshot
- `SqlEditor.tsx` — Monaco (uncontrolled, `forwardRef` → `SqlEditorHandle { getContent(), formatSql?() }`), autocomplete (CompletionItemProvider), database selector dropdown
- `PlainTextEditor.tsx` — virtual scrolling viewer dla plikow >50MB (read-only, offset-based)
- `ResultsGrid.tsx` — plain `<table>`, `table-layout: fixed`, virtual scroll (spacer rows), resizable kolumny, cell interactions (double-click=copy, single-click=peek/JSON viewer, PPM=context menu)
- `ResultsPanel.tsx` — taby Results/Messages/Plan, stacked SSMS-style dla multi-result
- `DatabaseTree.tsx` — workspace tree + schema browser (Tables/Views/Functions/Procedures), custom mouse DnD, context menu
- `ConnectionDialog.tsx` — modal z SSH Tunnel sekcja
- `SettingsModal.tsx` — motyw UI (3) + motyw Monaco (9)
- `hooks/` — `useTabs`, `useTauriCommand` (standaryzowane logi/bledy), `useTheme` (ThemeProvider + localStorage)
- `constants/tauriCommands.ts` — centralny slownik `logPrefix`/`errorMessage`

## Kluczowe mechanizmy

### execute_query — multi-result + database context
- Zwraca `MultiQueryResult { results: Vec<QueryResult>, total_execution_time_ms }`
- **PG**: `split_sql_statements()` (respektuje stringi, komentarze, $$dollar$$), kazdy osobno z `prepare()+query()`
- **MSSQL**: `stream.into_results()` (natywne multi-result), `USE [db]` osobno przez `execute()`
- **MySQL**: `conn.query_iter()` + petla po result setach, `` USE `db` ``
- DML: `columns: [], rows: [], row_count: affected`. Detection: `columns.length === 0 && row_count > 0`

### Query Cancellation
- **PG**: `pg_backend_pid()` → `pg_cancel_backend()` na osobnym kliencie
- **MSSQL**: NIE ZAIMPLEMENTOWANY
- **MySQL**: `CONNECTION_ID()` → `KILL QUERY {id}` na osobnym conn
- Cleanup: `running_pids`/`running_connection_ids` czyszczone w finally

### Trzy tryby edytora (wg rozmiaru pliku)
| Rozmiar | Edytor | Opis |
|---------|--------|------|
| <5 MB | Monaco (SqlEditor) | Pelny SQL: syntax, folding, autocomplete, formatowanie |
| 5-50 MB | Monaco (SqlEditor) | Plaintext mode, skip onChange→state |
| >50 MB | PlainTextEditor | Virtual scrolling, read-only, `window.getSelection()` |

### SQL Autocomplete
- Sequential loading (for...of, NIE Promise.all — mutex starvation na MSSQL)
- Cache: `SchemaCache { tables: Map, schemas: string[] }` w useRef
- CompletionItemProvider: `table.` → kolumny, `schema.` → tabele, po FROM/JOIN → tabele z schema prefix
- **Izolacja per-edytor**: sprawdza `model !== editorRef.current.getModel()` (provider jest globalny na `monaco.languages`)
- Cache czyszczony synchronicznie na START useEffect (przed async load)

### SSH Tunnel
- Transparent: extract host:port → start tunnel → rewrite conn string → connect through localhost
- Auth: password lub key file (`russh_keys::load_secret_key`)
- PG: URL lub key-value rewrite. MSSQL: ADO.NET `Server=tcp:host,port` regex. MySQL: URL.

### System motywow
- **UI**: CSS custom properties `--color-*` w `@theme` (Tailwind v4), nadpisywane `[data-theme]`. 3 motywy: Mocha (default), Latte (light), Gray.
- **Monaco**: 9 opcji (4 built-in + 5 custom w `monacoThemes.ts`). Auto-sync z UI theme, override po recznym wyborze.
- **Persystencja**: localStorage, synchroniczny odczyt w `index.html` <script> (no flash)
- **Dodawanie motywu UI**: `globals.css` (13 tokenow) → `SettingsModal` → `ThemeName` union → `DEFAULT_MONACO` mapping → walidacja w `useTheme` + `index.html`

### Workspace
- `%APPDATA%/com.sukul.app/workspace.json` (Rust tokio::fs)
- `WorkspaceItem`: Folder (nested) | Connection. `SavedConnectionConfig` z opcjonalnym `ssh_tunnel`
- Dwa systemy ID: `workspaceId` (UUID, persystowane) vs `connectionId` (runtime, sesyjne) — NIE mieszac
- Debounced save 500ms, disconnected = greyed out

### DBeaver Import
- PPM w drzewie → "Import from DBeaver" → `data-sources.json` + dekrypcja `credentials-config.json` (AES-128-CBC, publiczny klucz DBeaver)
- Provider mapping: `postgresql`→PG, `mysql`→MySQL, `sqlserver`/`mssql`→MSSQL, reszta skip

## Gotchas — WebView2 / Tauri

- **Re-render freeze**: Ciezkie komponenty MUSZA miec `React.memo()`. TanStack Table, react-resizable-panels, react-arborist — wszystkie wyjebane, zastapione plain HTML/custom code
- **Monaco**: uncontrolled (`defaultValue`), update przez `setValue()`. `onChange` via `Editor onChange` prop + `prevValueRef` (zapobiega petli)
- **HTML5 DnD nie dziala**: Custom mouse DnD: mousedown→mousemove→elementFromPoint→mouseup. Cursor override: inject `<style>* { cursor: move !important; }</style>`
- **Context menu**: `e.stopPropagation()` na przyciskach (inaczej window click listener zamyka przed onClick)
- **`window.confirm()`**: auto-resolves do `true` w WebView2! Uzywac `ask()` z `@tauri-apps/plugin-dialog`
- **WebView2 memory**: `--max-old-space-size=4096` w env var `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` (lib.rs) + `additionalBrowserArgs` (tauri.conf.json). Trzeba re-dodac `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`
- **IPC duze pliki**: `tauri::ipc::Response` (raw bytes) zamiast JSON — ~50% mniej peak memory
- **Large file tabs**: skip onChange→state, content zyje w Monaco/textarea, `getContent()` ref do odczytu

## Gotchas — tokio-postgres

- NIE implementuje `FromSql<String>` dla UUID, TIMESTAMP, DATE, TIME, NUMERIC, BYTEA — kazdy typ wymaga explicit konwersji (`uuid::Uuid`, `chrono::*`, `rust_decimal::Decimal`, `Vec<u8>`)
- Features: `with-chrono-0_4`, `with-uuid-1`, `with-serde_json-1`. `rust_decimal` wymaga feature `db-tokio-postgres` w swoim Cargo.toml
- Nowy typ PG → ZAWSZE dodaj arm w `pg_value_to_json()`, default branch (`_ =>`) to tylko typy tekstowe
- `RawPgBytes`: custom `FromSql` akceptujacy dowolny typ — fallback dla extension types (PostGIS itp.)
- `EwkbReader`: EWKB→WKT (POINT, LINESTRING, POLYGON, MULTI*, GEOMETRYCOLLECTION), SRID, Z/M/ZM, endianness

## Gotchas — tiberius (MSSQL)

- `ColumnType::DatetimeOffsetn` (z `n`!), nie `DatetimeOffset`
- `Config::from_ado_string()` — natywne parsowanie ADO.NET
- `client.query()` wymaga `&mut self` → `Arc<Mutex<Client>>`
- **SET nie persystuje** miedzy oddzielnymi `execute()`/`query()` — laczyc w jednym batchu
- **MSSQL explain**: `SET STATISTICS XML ON` (nie SHOWPLAN_XML), w tym samym batchu. XML namespace → `element.localName` zamiast CSS selectors
- **Mutex starvation fix**: `schema_client()` tworzy osobne TCP dla metadanych + frontend laduje sekwencyjnie (for...of)

## Gotchas — mysql_async

- `default-features = false` lamie `flate2` — zostawic defaults
- database = schema, `get_schemas(db)` → `vec![db]`
- `row.unwrap()` → `Vec<Value>` (consuming) — `into_iter().map()`

## Gotchas — Monaco

- `registerCompletionItemProvider` jest globalny — sprawdzac model per-edytor
- Custom themes (`defineTheme`) MUSZA byc w `beforeMount`, NIE `onMount` (Editor ustawia theme PRZED onMount)
- `registerCustomThemes()` jest idempotentne (flag)

## Gotchas — rozne

- **russh**: `check_server_key` → `Ok(true)`, port = `u32`, `channel.into_stream()` + `tokio::io::split`
- **initialDatabase dropdown**: SqlEditor jest memo'd, ten sam connectionId nie odpala useEffect → osobny `useEffect([initialDatabase])`
- **PG cross-database**: per-database pool cache (`client_for_db`), MSSQL uzywa `[db].INFORMATION_SCHEMA`
- **IIFE async**: `(|| async { ... })()` nie dziala z `&mut` (borrow checker) — uzywac bare `async { ... }`

## Konwencje

- Nowy silnik DB = nowy plik implementujacy `DatabaseBackend` trait
- SQL generowany w Rust (trait methods), NIE na frontendzie
- Ciezkie komponenty React MUSZA miec `memo()`
- Unikaj useEffect-driven development — callbacki i propsy
- `workspaceId` (persystowane) vs `connectionId` (sesyjne) — nie mieszac

## Skroty klawiszowe

| Skrot | Akcja |
|-------|-------|
| Ctrl+Enter / F5 | Execute query |
| Ctrl+O | Otworz SQL |
| Ctrl+S / Ctrl+Shift+S | Zapisz / Zapisz jako |
| Shift+Alt+F | Formatuj SQL |
| Ctrl+Shift+X | Screenshot do schowka |
| Ctrl+W / Middle-click | Zamknij tab |
| Ctrl+T | Nowy tab |

## Polecenia

```bash
pnpm tauri dev      # Dev (z Windows!)
pnpm tauri build    # Release (z Windows!)
```
