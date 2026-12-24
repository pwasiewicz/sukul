# Sukul - Desktop SQL Client

Lekki desktop SQL client. PostgreSQL, SQL Server, MySQL.

## Tech Stack

- **Backend:** Tauri 2 (Rust) — `tokio-postgres`/`deadpool-postgres` + `postgres-native-tls`, `tiberius` (MSSQL), `mysql_async`, `russh` (SSH, klucze w `russh::keys`), `keyring` (hasla), `rust_decimal`, `chrono`, `uuid`, `aes`/`cbc` (DBeaver import)
- **Frontend:** React 19, TypeScript, Monaco Editor, Tailwind CSS v4 (4 motywy: Nova/Mocha/Latte/Gray), `sql-formatter`, `html-to-image`
- **Build:** pnpm, Vite 8 (rolldown), TypeScript 7. Windows (nie WSL): `pnpm tauri dev` / `pnpm tauri build`. Linux: `scripts/install-linux.sh` (build + instalacja do `~/.local`, wpis w launcherze; `--pull`, `--uninstall`)

## Architektura

### Rust (`src-tauri/src/`)
- `db/mod.rs` — trait `DatabaseBackend` (async_trait), każdy silnik = osobny plik
- `db/types.rs` — QueryResult, ColumnMeta, TableInfo, ColumnInfo, RoutineInfo, DbError, DatabaseEngine, SavedConnectionConfig (z `ssh_tunnel`), WorkspaceItem (serde tagged enum), Workspace
- `db/postgres.rs` — `PostgresBackend`: `sessions` (dedykowany `Client` per karta), pula tylko na metadane/EXPLAIN + per-database pool cache (`client_for_db`), `parse_pg_config()` (sslmode/sslrootcert → TLS), `normalize_connection_string()` (.NET→PG), `parse_pg_kv`/`format_pg_kv`, `pg_value_to_json()`, `EwkbReader` (PostGIS EWKB→WKT), `running` (CancelToken per karta)
- `db/mssql.rs` — `MssqlBackend`: tiberius, `sessions` (polaczenie per karta, `needs_reconnect`), `meta` (jedno cache'owane polaczenie na metadane), `fresh_client()` (KILL, EXPLAIN), natywne ADO.NET parsing
- `db/mysql.rs` — `MysqlBackend`: mysql_async Pool, `sessions` (Conn per karta), URL i key-value (+ `SslMode`), database=schema, `running_connection_ids` (cancel tracking)
- `db/mssql/restore.rs` — RESTORE z .bak (tylko MSSQL, przez `DatabaseBackend::as_mssql()`): `restore_server_info` (separator wg `sys.dm_os_host_info`, dyski `xp_fixeddrives`, domyslne katalogi z `SERVERPROPERTY`), `restore_list_dir` (struktura ZAWSZE z `xp_dirtree @p, 1, 1` przez `INSERT #d EXEC` + `TOP` i filtr rozszerzen na serwerze; rozmiary/daty z `sys.dm_os_enumerate_filesystem` tylko dla katalogow BEZ podkatalogow — ten DMV skanuje rekurencyjnie, na `C:\` przeszedlby caly dysk), HEADERONLY/FILELISTONLY, `build_restore_sql()`, wykonanie na polaczeniu w `master` (SPID w `running_spids` pod `restore_id` → zwykly `cancel_query`), postep z `sys.dm_exec_requests.percent_complete` drugim polaczeniem → zdarzenie `restore-progress`. Odczyty (HEADERONLY, listowanie) na osobnych polaczeniach z timeoutem, nie na `meta`. Istnienie bazy docelowej wg `DB_ID` (lista z drzewa pomija systemowe); istniejaca baza bez `replace` = odmowa w Rust
- `sqlgen.rs` — SQL z wynikow (Copy as INSERT): `sql_literal()` wg silnika i typu kolumny (bool MSSQL=1/0, N'' w MSSQL, `\\` w MySQL, bytea/0x), niezalezne od polaczenia
- `scriptgen.rs` — "Script as" (PPM tabela/widok → podmenu): `ScriptAction` (create/drop/drop_create/select/insert/update/delete), DROP per silnik (MSSQL `IF OBJECT_ID ... DROP`), szablony DML z parametrami edytora `:nazwa` (nazwy oczyszczone do `[A-Za-z0-9_]`, bez kolizji), INSERT/SET bez kolumn generowanych, WHERE po PK, bez PK celowo niepoprawne `<search condition>`. CREATE z katalogu serwera: trait `get_create_script` + `get_script_columns` (`ScriptColumn`) — PG `db/postgres/script.rs` (2 zapytania: obiekt z ograniczeniami/indeksami jako `ARRAY(...)` + kolumny; `server_version_num` cache'owany w `PostgresBackend.server_version`; `serial` tylko gdy sekwencja nalezy do kolumny (pg_depend 'a'); literaly komentarzy przez `pg_string` — `E''` przy `\\`, bo `standard_conforming_strings` moze byc off; tabela obca/sekwencja = czytelny blad), MSSQL `db/mssql/script.rs` (`sys.*`, jeden batch, indeksy po `GO`), MySQL `SHOW CREATE`. Komenda `script_object`
- Drzewo pod tabela/widokiem: trait `get_table_details(.., with_definitions)` → `TableDetails` (kolumny `TreeColumn` + `keys`/`constraints`/`indexes`/`triggers` jako `TableChild` — dane strukturalne: kolumny, INCLUDE, `references`, `index_type`, `expression`, `timing`/`events`; etykiete sklada frontend `childDetail()`). Skrypty w `TableChild.script` (`#[serde(skip)]` — nie ida do drzewa); komenda `script_table_child` laduje szczegoly z `with_definitions = true` (ciala triggerow), szuka obiektu (`TableDetails::find`) i sklada DROP+CREATE z `batch_separator`. Drzewo (`false`) nie pobiera cial triggerow. Per silnik `db/<silnik>/details.rs`: PG cztery zapytania pipelined (`try_join4`) — jedna runda, kolumny indeksu z `pg_get_indexdef(oid, k)` + DESC z `indoption`, INCLUDE wg `indnkeyatts` (11+), indeks ograniczenia (PK/UNIQUE/EXCLUDE) skryptowany jako `ALTER TABLE ... ADD/DROP CONSTRAINT`, trigger razem z funkcja (`pg_get_functiondef`); MSSQL jeden wsad `sys.*` (PK/UQ z `sys.indexes`, DEFAULT jako ograniczenie, XML/spatial/hash bez CREATE, ciala triggerow z `{db}.sys.sql_modules` — NIE `OBJECT_DEFINITION`, ten dziala tylko w biezacej bazie), MySQL jeden wsad multi-statement z nazwami jako literaly `_utf8mb4 X'..'` (bez escapowania zaleznego od NO_BACKSLASH_ESCAPES, literal nie powoduje konfliktu kolacji z I_S); `CHECK_CONSTRAINTS` na koncu wsadu i opcjonalne (starsze serwery = pusto); flaga FK kolumny z pobranych kluczy, nie skorelowany `EXISTS` po I_S; indeks na wyrazeniu bez CREATE; trigger bez DELIMITER; `Row::get_opt` zamiast panikujacego `get`
- `db/security.rs` — folder Security (konta i role): typy (`SecurityFolder` = tagged enum, foldery bazy MSSQL niosa `database`; `PrincipalRef { folder, name, host }`; `Principal` = tagged enum `MssqlLogin`/`MssqlServerRole`/`MssqlDbUser`/`MssqlDbRole`/`PgRole`/`MysqlAccount`; `SecurityOptions` = listy wyboru per rodzaj; enumy `MssqlLoginType`/`MssqlUserType`; `Privilege` = nazwa uprawnienia MySQL walidowana przy deserializacji) i czyste generatory `security/{mssql,pg,mysql}.rs`: `alter_statements(original, desired, PasswordChange, ScriptOpts)` → `Vec<Statement>` (`sql()` do wykonania, `shown()` z haslem `********` — skrypt, komunikat bledu `failed_at`, `Debug`), `drop_statements`. **Haslo nie jest czescia stanu**: `Secret` (redagowany `Debug`, bez `Serialize`) jako osobny parametr Apply; `PasswordChange::Masked` = skrypt z maska bez cudzyslowow (nie wykona sie bez podmiany). Trait `SecurityAdmin` (`list/load/apply/drop_principal`), `DatabaseBackend::security()`; Apply zaczyna od `verified_original` — ponowny odczyt z serwera, inny niz `original` z okna = odmowa (roznica zawsze od stanu serwera). Per silnik `db/<silnik>/security.rs`: MSSQL — katalog na `meta`, login (mapowanie we WSZYSTKICH dostepnych bazach jednym dynamicznym `sp_executesql`, COLLATE DATABASE_DEFAULT) na osobnym `quick_client` z timeoutem (nie blokuje drzewa), Apply instrukcja po instrukcji na `maintenance_client` (USE w skrypcie; bez transakcji — blad mowi, ile juz wykonano); PG — `pg_roles`/`pg_auth_members`/`aclexplode(datacl)` pipelined, Apply w jednej transakcji, haslo jako weryfikator SCRAM-SHA-256/MD5 wg `password_encryption` (`postgres-protocol`, jak `\password` w psql — jawne haslo nie trafia do logu serwera); MySQL — `Flavor` (kolumny `mysql.user`, tabele rol) raz na polaczenie (`security_flavor`), okno jednym wsadem multi-statement (MySQL 8 nie ma `is_role`: rola = zablokowane konto bez hasla; role z `role_edges` / `roles_mapping`), haslo wg `NO_BACKSLASH_ESCAPES` z sesji. MySQL GRANT na baze: zwykla nazwa escapowana (`my\_db` — `_`/`%` to wzorzec przy `partial_revokes=OFF`), wpisy z katalogu z niecytowanym `_`/`%` = `MysqlSchemaAccess.pattern` (zapisywane bez zmian, `parse_schema_pattern`). Komendy `security_*` w `commands/security.rs`
- `dump/` + `commands/backup.rs` — backup bazy narzedziem zewnetrznym do pliku/katalogu LOKALNEGO (PPM baza PG/MySQL → Back Up Database; MSSQL nie — tam BACKUP jest po stronie serwera). Model w `dump/mod.rs`: `Flavor` (enum, nie string), `Version` (`version.rs`, porownywalna — nie liczby w roznych skalach), `DumpServer` (lekki odczyt wersji przed KAZDYM zrzutem, `DatabaseBackend::dump_server`) vs `DumpStats` (liczba tabel/rozmiar — drogie: `pg_database_size`, I_S.TABLES na 5.7/MariaDB; osobna komenda `dump_stats`, okno nie czeka), `DumpTool`/`ToolChoice`/`Compat`, `DumpOptions` (tagged `engine`, `engine()` sprawdzane w komendzie). Trait `DumpEngine`: nazwy binarek, katalogi instalacji, `parse_version`, `compat()`, `prepare()` → `PreparedDump` (polecenie + `TempFile` usuwane przy dropie + uwagi), `classify()` linii stderr. `dump/discovery.rs`: kandydaci w `spawn_blocking` (tylko absolutne wpisy PATH — bez katalogu biezacego), `--version` rownolegle z timeoutem, cache per silnik w `AppState.dump_tools` (Rescan = `rescan: true`); `probe` uruchamia TYLKO pliki o nazwie binarki silnika (sciezka przychodzi z frontendu). `dump/run.rs`: proces, stderr → postep, rozmiar (plik albo katalog), Stop (`watch`), sprzatanie `.part`; test z prawdziwym procesem. Komendy `dump_setup` (serwer + wykryte + `custom_paths` jednym wywolaniem)/`dump_stats`/`dump_probe` (ocenia wzgledem `DumpServer` z frontendu, bez zapytania)/`dump_database`/`cancel_dump`. `dump_database`: rejestracja Stop jako PIERWSZY krok (Stop przed rejestracja zostawia wpis `true` — zrzut konczy sie od razu), istniejacy plik tylko z `overwrite` (inaczej blad z kodem `output_exists` → frontend pyta `ask()`; sciezka z okna zapisu = juz potwierdzona), format directory tylko do NOWEGO katalogu; zrzut do `<cel>.<losowe>.part` (sprzatamy tylko wlasny) i rename po sukcesie, zdarzenie `dump-progress`. Logowanie ze zrodla polaczenia (`ConnectionSource` w `state::Connection`: ORYGINALNY connection string + port tunelu — backend trzyma juz przepisany na tunel). **PG** (`dump/pg.rs`): conninfo kv bez hasla w `--dbname`, haslo w tymczasowym pliku hasel `PGPASSFILE` (`*:*:*:*:haslo`, 0600; haslo z nowa linia — awaryjnie `PGPASSWORD`), `--no-password`, zmienne `PG*` usuwane (poza `PGPASSFILE`), `LC_MESSAGES=C`; przez tunel `host`=prawdziwy + `hostaddr=127.0.0.1` (verify-full dziala); formaty custom/directory/plain/tar, `--jobs` (directory), `--compress` (lz4/zstd od pg_dump 16 — starszy = blad w `prepare`); pg_dump starszy niz serwer = incompatible; odczyty `dump_server`/`dump_stats` przez `query_in_db_once` (bez puli na zrzucana baze). **MySQL** (`dump/mysql.rs`): parametry z `parse_mysql_opts` (ten sam parser co backend), tymczasowy plik opcji przez `--defaults-file` (pierwszy argument; haslo poza argumentami, bez ~/.my.cnf), `protocol=TCP`, TLS: MySQL `ssl-mode`, MariaDB `ssl`/`ssl-verify-server-cert`; przez tunel VERIFY_IDENTITY → VERIFY_CA z uwaga; `--set-gtid-purged=OFF`, `--column-statistics=0` (mysqldump 8 na MariaDB/MySQL<8), `--no-tablespaces`, kompresja ruchu (`--compression-algorithms=zstd,zlib,uncompressed` od mysqldump 8.0.18, inaczej `--compress`); inna odmiana/starsza wersja = tylko ostrzezenie. Nowy silnik: plik w `dump/`, wariant `DumpOptions`, `engine_for`, `dump_server`/`dump_stats` w backendzie, panel opcji we froncie
- `db/activity.rs` + `commands/activity.rs` — monitor aktywnosci (PPM serwer → Activity Monitor...). Model wspolny: `ActivitySnapshot { sessions, notes, can_cancel_query }`, `ServerSession` (`SessionState` znormalizowany + `state_label` serwera, `blocked_by`, czasy w ms liczone NA SERWERZE, `origin` = `monitor`/`tab`/`other`), `SessionRef { id, started }` — `started` = znacznik polaczenia (PG `backend_start` w µs, MSSQL `login_time` 121), bo PID/SPID wraca do uzycia: konczenie sesji sprawdza id+znacznik w TYM SAMYM zapytaniu co sygnal/KILL. Trait `server_activity`/`end_session(target, EndSessionMode::CancelQuery|Terminate)`, polaczenie monitora = odmowa. Per silnik `db/<silnik>/activity.rs`: PG — `pg_stat_activity` na puli, `pg_blocking_pids` TYLKO dla `wait_event_type = 'Lock'` (bierze blokady menedzera blokad), `backend_type` od 10, <9.6 = blad, sesje kart po `Client::backend_pid()` (latka vendor); MSSQL — jeden wsad `sys.dm_exec_sessions` + `OUTER APPLY TOP 1` zadania/polaczenia (MARS), transakcje, biezaca instrukcja z offsetow, czasy przez `DATEDIFF` odporne na przepelnienie int; wlasne polaczenie `MssqlBackend.monitor` (nie `meta` — drzewo nie czeka) z timeoutem 20 s (porzucone = wymiana), tylko KILL (`can_cancel_query = false`), po KILL karty `mark_sessions_for_reconnect`; MySQL — `I_S.PROCESSLIST` + `INNODB_TRX` (bez PROCESS: fallback bez transakcji + uwaga), blokady wg odmiany z `server_version()` (8/9: `performance_schema.data_lock_waits` + oczekiwania na metadata locks, 5.7/MariaDB: `I_S.INNODB_LOCK_WAITS`), `KILL [QUERY]`. Frontend: `Sidebar/ActivityMonitorDialog.tsx` (lazy; auto-odswiezanie setTimeout PO zakonczeniu poprzedniego, filtry zakresu z licznikami, baner najwiekszego lancucha blokad, szczegoly + Cancel/Kill przez `ask()`, dwuklik = zapytanie w nowej karcie), logika bez Reacta w `utils/activity.ts` (`analyzeBlocking` — poczatek lancucha, cykle, `sortSessions` "priority", ustawienia w localStorage)
- `ssh_tunnel.rs` — local port forwarding via `russh`, weryfikacja klucza hosta (known_hosts, TOFU), `Drop` zamyka tunel, transparent rewrite connection string na `localhost:random_port`
- `state.rs` — `AppState`: `connections` `HashMap<String, Connection>` — agregat `Connection { backend, source: ConnectionSource, tunnel }` (jeden wpis, jeden lock; drop wpisu zamyka tunel). Dostep: `state.backend(id)` / `try_backend` / `backend_and_source`. Do tego `dumps` (Stop backupow) i `dump_tools` (cache wykrytych narzedzi)
- `commands/` — connection (z SSH, `open_tunnel()`), query (`execute_query` + `cancel_query` + `close_query_session`), schema (`get_table_details` — wezel tabeli/widoku w drzewie, `script_table_child` — Script as klucza/ograniczenia/indeksu/triggera, `get_routines`, `get_routine_definition`, `get_foreign_keys`, `get_schema_columns` — kolumny calego schematu jednym zapytaniem dla autouzupelniania, `get_object_index` — wszystkie tabele/widoki/procedury bazy jednym zapytaniem dla Ctrl+T (PG: do baz bez puli jednorazowe polaczenie, zeby indeks klastra nie zostawial puli na kazda baze), `build_select_query`, `drop_database` — tryb normalny/wylaczny: PG `WITH (FORCE)` (<13 `pg_terminate_backend`) z bazy `postgres`/`template1`, MSSQL `SINGLE_USER WITH ROLLBACK IMMEDIATE` z `master`, MySQL `KILL` z PROCESSLIST + `lock_wait_timeout`), `rename_database` (F2 w drzewie — PG `ALTER DATABASE .. RENAME TO` z bazy `postgres`/`template1`, MSSQL `MODIFY NAME` z `master`; baza domyslna polaczenia = odmowa, bo kolejne polaczenia by padly; MySQL nie umie — domyslna implementacja traitu = blad. Reguly bez polaczenia w `db/rename.rs`: `NewDatabaseName::parse` (tylko poprawnosc nazwy: trim, NUL, PG 63 bajty — dluzsza serwer obcina po cichu, MSSQL 128), `can_rename_database` (sprawdzane w komendzie przed parse), komunikaty; baza domyslna — MSSQL porownuje serwer (`DB_ID() = DB_ID(N'..')`, kolacja), PG z konfiguracji; PG zamyka pule bazy przed ALTER i powtarza raz, gdy w miedzyczasie powstala nowa; baza zajeta (PG 55006, MSSQL 5030) = blad z liczba kart aplikacji w tej bazie), export (`write_file`, `read_file`, `read_file_raw`, `generate_insert_sql`, `export_xlsx` przez `rust_xlsxwriter`), workspace (load/save JSON), import (DBeaver, `type` prod/test → kolor)

### Frontend (`src/`)
- `AppLayout.tsx` — layout w stylu IDE: pasek glowny (`bg-header`: File, polaczenie karty, Run/Explain/Stop przez `SqlEditorHandle.execute/explain`), pionowy pasek narzedzi (Explorer Alt+1), "wyspy" (`.island`) na tle `bg-app`, pasek statusu; reczny resize, `useTabs`, screenshot (html-to-image)
- `ui/Icons.tsx` (ikony SVG, bez zaleznosci), `ui/EngineBadge.tsx` (plakietka PG/MS/MY + logo)
- `TopMenu.tsx` — File menu: Open/Save/SaveAs/Format/Screenshot
- `SqlEditor.tsx` — Monaco (uncontrolled, `forwardRef` → `SqlEditorHandle { getContent(), setContent?(), formatSql?(), execute?(), executeAll?(), explain?() }`), `resolveQuery()` (zaznaczenie / zapytanie pod kursorem / calosc + okno parametrow `:name`), pasek-breadcrumb z selektorem bazy i kolorem polaczenia
- `Editor/sqlCompletion.ts` — `provideSqlCompletions()`: kontekst z zapytania pod kursorem (aliasy, tabele z FROM/JOIN), kolumny, JOIN ... ON z kluczy obcych, funkcje (uzytkownika + wbudowane per silnik), snippety, slowa kluczowe per silnik. Tokeny cache'owane per `model.getVersionId()`; dokument >200 KB — analizowane okno ±50 KB wokol kursora. Pozycje tabel i indeks nazw (`derive()`) liczone raz na `SchemaCache.version`, nie na kazdy klawisz
- `Editor/schemaMetadata.ts` — cache metadanych podpowiedzi (modulowy, klucz `connectionId|baza`, wspolny dla kart) + lista baz per polaczenie. Ladowanie per polaczenie w kolejce (MSSQL mutex). Uniewaznianie: Refresh w drzewie (`invalidateSchemaCache`), rozlaczenie (`pruneSchemaCaches` w AppLayout). Bez importu Monaco
- `Editor/editorModels.ts` — modele Monaco per karta: `tabModelPath(tabId)` (prop `path`), `disposeTabModel()` przy zamknieciu karty. Bez importu Monaco w runtime
- `utils/virtualScroll.ts` — `scaledWindow()`: listy wyzsze niz limit wysokosci elementu (~33,5 mln px) — scroll skalowany (ResultsGrid, PlainTextEditor)
- `utils/sqlLexer.ts` — wspolny lekser (stringi, komentarze, `$$`, `[x]`, `` `x` ``, `#` MySQL, GO, DELIMITER), `splitStatements()` (`;` poza BEGIN..END/CASE..END, GO, DELIMITER, opcjonalnie pusta linia), `statementAt()`, `findParams`/`substituteParams` (`:name`, nie `::`/`:=`), `guessSourceTable()`
- `utils/snippets.ts` (snippety + zapamietane wartosci parametrow, localStorage), `utils/sqlKeywords.ts`, `utils/resultFormat.ts` (TSV/CSV/JSON/Markdown), `utils/connectionColors.ts` (paleta; w configu zapisywana nazwa koloru)
- `PlainTextEditor.tsx` — virtual scrolling viewer dla plikow >50MB (read-only, offset-based)
- `ResultsGrid.tsx` — plain `<table>`, `table-layout: fixed`, virtual scroll wierszy (spacer rows, `startIndex` skokowo co `SCROLL_STEP`; >`MAX_SCROLL_HEIGHT` scroll skalowany) i kolumn (`colRange` skokowo co `COL_STEP`, `<col>`/`<td>` odstepy po bokach, `col[data-c]`), wiersze `GridRow` i naglowek `GridHeader` memo (zaznaczenie jako prymitywy `selFrom`/`selTo`), komorka pokazuje max `DISPLAY_MAX` znakow, zdarzenia komorek przez delegacje na `<tbody>` (`data-r`/`data-c`/`data-rn`), resizable kolumny, zaznaczenie prostokatne (przeciaganie, Shift, naglowki, numery wierszy, strzalki), Copy as TSV/CSV/JSON/Markdown/INSERT, eksport CSV/JSON porcjami + `write_file_raw` (bajty w ciele IPC, sciezka w naglowku) / XLSX, cell interactions (double-click=copy, single-click=peek/JSON viewer, PPM=context menu)
- `ResultsPanel.tsx` — taby Results/Messages/Plan, stacked SSMS-style dla multi-result (siatki montowane leniwie — `LazyMount`, IntersectionObserver)
- `PlanViewer.tsx` — graficzny plan (PG JSON, MySQL JSON, MSSQL XML → `ParsedPlan[]`): koszt wlasny wezla (`finalize()` odejmuje koszt dzieci dla PG/MSSQL), % i hotspoty (top 3 ≥10%), wiersze faktyczne vs szacowane (MSSQL STATISTICS XML = plan rzeczywisty), ostrzezenia i Missing Index z MSSQL, wybor instrukcji, zoom (Ctrl+scroll/Fit), widok Raw
- `DatabaseTree.tsx` — workspace tree + schema browser (Tables/Views/Functions/Procedures), custom mouse DnD, context menu. Drzewo splaszczone do `rows` i wirtualizowane (`ROW_H` 26px, okno skokowo co `SCROLL_STEP`), wiersze `TreeRow` memo. Tabela/widok: foldery Columns/Keys/Constraints/Indexes/Triggers (widok — tylko niepuste poza Columns; pierwsze rozwiniecie otwiera Columns), obiekty jako wezly `child` (`meta.child`: PPM Script as CREATE/DROP/DROP and CREATE przez `script_table_child` ze spinnerem na wierszu, dwuklik = CREATE, wylaczone przekreslone). F2/Rename = edycja nazwy w wierszu (`RenameInput`: baza PG/MSSQL — `utils/engineCapabilities.ts` — albo folder workspace; Enter zatwierdza, Escape anuluje, blur zatwierdza tylko folder (baza: anuluje — bez przypadkowego ALTER DATABASE), blad serwera zostawia pole; `renamingRef` chroni przed podwojnym zatwierdzeniem przez blur, `renameDraftRef` trzyma tekst po odmontowaniu wiersza przy przewijaniu). Po zmianie nazwy drzewo tylko oglasza `emitDatabaseRenamed` (`utils/databaseEvents.ts`); skutki rejestruja odbiorcy: `schemaMetadata` (cache podpowiedzi), `objectIndex` (Ctrl+T), `useTabs` (karty), `SqlEditor` (selektor bazy) — nowy skutek = nowy subskrybent, nie kolejne wywolanie w drzewie. DROP/RESTORE/RENAME: `reloadServerAfterDatabaseChange` zwija wezly zmienionej bazy (id potomkow z danych drzewa, nie z prefiksu id) i przeladowuje serwer z `loadChildren(.., { keepExcept })` — zaladowane dzieci pozostalych baz i Security zostaja. Zwykly Refresh serwera zwija poddrzewa baz (inaczej rozwiniete wezly bylyby puste). Stan rozwiniecia wezlow DB w `openNodes` (Set w DatabaseTree, przetrwa odmontowanie), folderow — w workspace. Filtr (debounce 150 ms, `filterTree()`): tylko zaladowane wezly, kolumny od 2 znakow, przodkowie trafien rozwinieci przez `forceOpen`; klik zwija ich tylko na czas filtra (`filterCollapsed`, bez zapisu do workspace)
- Security w drzewie: `Sidebar/useSecurityTree.tsx` (hook: okno, DROP, Script as, menu PPM, przeladowanie) + `utils/principal.ts` (foldery, etykiety `principalLabel`). Kategoria "Security" (`sec-…`, `meta.hideCount`) na koncu listy baz serwera (MSSQL: Logins/Server Roles, PG: Login/Group Roles, MySQL: Users/Roles) i pod baza MSSQL (Users/Roles); foldery typu `security` (`meta.security` = `SecurityFolder`) laduja wpisy (`principal`) leniwie. PPM: New…/Properties…/Script as CREATE|DROP/Drop… (wbudowane bez DROP), dwuklik = Properties. Po zapisie przeladowany folder i inne zaladowane foldery Security serwera (`loadedSecurityRef` — takze puste). `Sidebar/SecurityDialog.tsx` (lazy) — okno jak w SSMS (strony wg rodzaju), edytuje kopie `PrincipalEditor.principal`; haslo osobno: OK = `security_apply(original, draft, password)` (polaczenie produkcyjne — `ask()`), Script = `security_script(original, draft, passwordSet)` (haslo nie opuszcza okna)
- `Sidebar/Backup/BackupDatabaseDialog.tsx` (lazy) — okno backupu wspolne dla silnikow: plik (domyslnie `<baza>_<data>.<ext>` w Pobranych / ostatnim katalogu polaczenia), wybor narzedzia z ocena zgodnosci z backendu, postep (`BackupProgress` memo z wlasnym licznikiem czasu), Stop, Rescan. Opcje silnika w panelach `PgDumpOptionsPanel`/`MysqlDumpOptionsPanel` (wspolne kontrolki `OptionControls`) — jedyne miejsce w oknie zalezne od silnika (`OptionsPanel`). Domyslne opcje, rozszerzenia, ustawienia per silnik w localStorage: `utils/backup.ts`; dostepnosc w menu: `canBackupDatabase` (`utils/engineCapabilities.ts`)
- `Sidebar/RestoreDatabaseDialog.tsx` (lazy) — restore MSSQL (PPM serwer/baza): plik → zestawy (na razie tylko pelne), cel + MOVE (domyslnie pliki istniejacej bazy albo katalogi instancji), REPLACE/zamkniecie polaczen/NORECOVERY, podglad skryptu, postep, Stop. `ServerFileBrowser.tsx` — przegladarka plikow HOSTA SQL Servera (breadcrumb, miejsca/dyski/ostatnie, sortowanie, filtr, klawiatura). Sciezki serwera: `utils/serverPath.ts`, historia: `utils/restoreHistory.ts`
- `ConnectionDialog.tsx` — modal z SSH Tunnel sekcja; tryb "Parameters" (pola host/port/db/user/haslo/SSL) albo "Connection string". Pola skladane do stringa w `utils/connectionParams.ts` (PG: libpq key=value, a przy `;` w wartosci URL — backend bierze kazdy string PG z `;` za .NET; MSSQL: ADO.NET z '...'; MySQL: URL). Nieznane opcje → `extra` (bez strat); string nierozbieralny bez strat = zostaje tryb tekstowy. Zapisywany jest tylko connection string
- `Search/ObjectSearch.tsx` — paleta Ctrl+T (lazy chunk): fuzzy (`utils/fuzzy.ts`) po nazwie, tokeny pasujace tez do serwera/bazy/schematu, `schemat.nazwa`. Indeks w `utils/objectIndex.ts`: modulowy cache per runtime `connectionId` (przetrwa zamkniecie palety, rozlaczone usuwane), bazy po kolei (najpierw baza aktywnej karty), kazda jednym `get_object_index`
- `SettingsModal.tsx` — motyw UI (4) + motyw Monaco (11), limit wierszy, przelaczniki edytora (pusta linia = separator, parametry `:name`), `SnippetsModal.tsx`
- `hooks/` — `useTabs`, `useTauriCommand` (standaryzowane logi/bledy), `useTheme` (ThemeProvider + localStorage)
- `constants/tauriCommands.ts` — centralny slownik `logPrefix`/`errorMessage`

## Kluczowe mechanizmy

### execute_query — sesja per karta, multi-result, limit wierszy
- **Sesja per karta**: `query_id` = id karty = klucz dedykowanego polaczenia. `SET`, tabele tymczasowe, `USE` i otwarte transakcje zyja miedzy uruchomieniami w karcie i nie przeciekaja do innych. Zamkniecie karty → `close_query_session`. PG: zmiana bazy w karcie = nowa sesja.
- **Stan transakcji karty**: po kazdym wykonaniu → `MultiQueryResult.transaction` (`TxStatus` idle/active/failed, `null` = nieznany). PG: status z ReadyForQuery (latka `vendor/tokio-postgres`, `Client::transaction_status()`) — bez zapytania probnego (SELECT pobieralby snapshot: psuje `BEGIN` + osobne `SET TRANSACTION ISOLATION LEVEL`); po bledzie/porzuconym strumieniu najpierw `simple_query("")` (`Session::tx_status(sync)`); zmiana bazy w karcie z otwarta transakcja = odmowa. MSSQL: bez otwartej transakcji wg ENVCHANGE (`Client::transaction_open()`, latka tiberius) = idle bez rundy; w transakcji `@@TRANCOUNT` + `XACT_STATE()` (-1 = failed); po KILL/bledzie krytycznym idle. MySQL: flaga `SERVER_STATUS_IN_TRANS` z ostatniego pakietu OK/EOF, `DO 0` tylko po bledzie (brak stanu failed). `end_transaction` → `EndTransactionResult { outcome, status, error }`: najpierw wspolna regula `EndTransactionResult::precheck` (brak transakcji/sesji = `no_transaction` bez wysylania — po Stop/zerwaniu COMMIT NIE zglasza sukcesu; COMMIT transakcji failed = `refused`), blad serwera = `failed` (nie `Err`, np. odroczony FK przy COMMIT w PG konczy transakcje); MSSQL zatwierdza wszystkie poziomy (`WHILE @@TRANCOUNT > 0 AND XACT_STATE() = 1`). `get_transaction_status` — odswiezenie po `Err` z `execute_query` (tylko gdy karta ma otwarta transakcje). Frontend: `hooks/useTabTransactions.ts` (Commit/Rollback, pytania przy zamknieciu karty — Commit/Roll back/Cancel, rozlaczeniu, usunieciu i zmianie parametrow polaczenia, zamknieciu okna przez `onCloseRequested`, wymaga `core:window:allow-destroy`), czyste funkcje w `utils/transactions.ts` (`openTx` — stan wazny tylko dla runtime id, na ktorym go odczytano; komunikaty `endTxFeedback`), UI w `Layout/TransactionControls.tsx` (plakietka TX, pasek, status)
- **Postep na zywo**: trait `execute_query(.., rows: &RowSink)` (`db/progress.rs`) — silnik oddaje KAZDY wiersz odebrany z serwera do `RowSink::accept` (limit `max_rows` na result set + licznik atomowy `QueryProgress`, takze wiersze odrzucane ponad limit; konwersja do JSON tylko w limicie, `false` = PG porzuca strumien), komenda co 250 ms wysyla `query-progress { query_id, run_id, rows }` (tylko przy zmianie; ticker w `AbortOnDrop` — konczy sie takze przy panice). Frontend: `utils/queryProgress.ts` (jeden globalny nasluch; `trackQueryProgress(tabId, runId => promise)` w `api.executeQuery`/`api.explainQuery` — `runId` z frontendu, zdarzenia innego uruchomienia karty pomijane; `isQueryRunning(tabId)` blokuje drugie uruchomienie w karcie, takze ze skrotu klawiszowego; `useQueryProgress`), `Results/QueryProgressLabel.tsx` (wlasny interwal 100 ms — nie re-renderuje rodzica) w pasku statusu i we wspolnym widoku ladowania `ResultsPanel` (siatka/Messages/Plan nie maja juz wlasnego)
- **Limit wierszy**: `max_rows` z frontendu (Settings, localStorage `sukul-max-rows`, domyslnie 10 000, 0 = bez limitu). Wyniki sa streamowane; po limicie `QueryResult.truncated = true`. PG porzuca stream (tokio-postgres odrzuca reszte), MSSQL/MySQL doczytuja i odrzucaja (protokol tego wymaga).
- Zwraca `MultiQueryResult { results, total_execution_time_ms, messages: Vec<QueryMessage>, error: Option<DbError> }`. Blad SERWERA nie jest `Err` — wyniki sprzed niego (MSSQL: takze po nim, wiele bledow nie przerywa wsadu) zostaja, blad w `error` + komunikat. `Err` tylko dla bledow polaczenia
- **Messages** (`QueryMessage { kind: info|warning|error|rows, prefix, text, line }`, `line` = linia w WYSLANYM tekscie): MSSQL — INFO/ERROR/DONE z latki tiberius (`client.collect_messages`/`take_messages`, format SSMS `Msg N, Level, State, Line`, linia tylko poza procedura, 5701/5703 pomijane); PG — `AsyncMessage::Notice` z taska polaczenia sesji (bufor `Session.notices`, linia instrukcji; blad: linia z `position`), "(N rows affected)" tylko dla DML (`reports_row_count`); MySQL — OK packet (`affected_rows` + `info()`), `SHOW WARNINGS` tylko dla ostatniej instrukcji (wczesniejsze: sama liczba), bez linii. Frontend: `SqlEditor` przelicza `line` → `editorLine` (start uruchomionego fragmentu), markery Monaco (`sukul-messages`) dla bledow/ostrzezen, dwuklik w Messages = `revealLine`. Bez siatek (DML/PRINT) wyniki otwieraja sie na zakladce Messages
- **PG**: `split_sql_statements()` (respektuje stringi, `E'\''`, komentarze, $$dollar$$, `$1`), instrukcje bez wierszy (`returns_no_rows()`: DML/DDL/SET/BEGIN… bez RETURNING) jedna runda przez `query_typed_raw` (nienazwany Parse+Bind+Execute+Sync), reszta `prepare()` + `query_raw()` — NIE `query_typed` dla zapytan z wynikiem: nieznany typ kolumny (enum, PostGIS) rozwiazywany zapytaniem w trakcie strumienia, przy duzym wyniku zakleszczenie
- **MSSQL**: `QueryStream` po `QueryItem` (Metadata = nowy result set, takze pusty), `USE [db]` osobno przez `execute()`
- **MySQL**: `conn.query_iter()` + `next()` po wierszach, `` USE `db` ``
- DML: `columns: [], rows: [], row_count: affected`. Detection: `columns.length === 0 && row_count > 0`

### Query Cancellation
- **PG**: `client.cancel_token()` → `cancel_query(tls)` (protokol PG, bez puli)
- **MSSQL**: `KILL {spid}` na `fresh_client()` (tiberius nie ma ATTENTION) — ginie tylko sesja tej karty, `needs_reconnect`
- **MSSQL KILL bez wyscigu**: `running_spids` trzyma `RunningQuery { spid, kill_lock }`. `cancel_query` trzyma `kill_lock` od sprawdzenia wpisu do wyslania KILL; wykonujacy (`finish_running`) najpierw usuwa wpis, potem czeka na `kill_lock` — polaczenie (SPID) zyje, az KILL dojdzie, wiec nie trafi w cudza sesje
- **MySQL**: `conn.id()` → `KILL QUERY {id}` na osobnym conn
- Cleanup: `running`/`running_spids`/`running_connection_ids` czyszczone po zapytaniu

### Trzy tryby edytora (wg rozmiaru pliku)
| Rozmiar | Edytor | Opis |
|---------|--------|------|
| <5 MB | Monaco (SqlEditor) | Pelny SQL: syntax, folding, autocomplete, formatowanie |
| 5-50 MB | Monaco (SqlEditor) | Plaintext mode, skip onChange→state |
| >50 MB | PlainTextEditor | Virtual scrolling, read-only, `window.getSelection()` |

### SQL Autocomplete
- Sequential loading (for...of, NIE Promise.all — mutex starvation na MSSQL), kolejka per polaczenie w `schemaMetadata.ts`
- Cache: `SchemaCache { tables: Map, schemas, foreignKeys, routines, version }` modulowy per `connectionId|baza` (przetrwa przelaczanie kart), w SqlEditor tylko referencja w useRef
- CompletionItemProvider: `table.` → kolumny, `schema.` → tabele, po FROM/JOIN → tabele z schema prefix
- **Izolacja per-edytor**: sprawdza `model !== editorRef.current.getModel()` (provider jest globalny na `monaco.languages`)
- Nowa baza/obiekt nie pojawi sie w podpowiedziach i liscie baz edytora, dopoki nie ma Refresh w drzewie (uniewaznia cache)

### SSH Tunnel
- Transparent: extract host:port → start tunnel → rewrite conn string → connect through localhost
- Auth: password lub key file (`russh_keys::load_secret_key`)
- PG: URL lub (po normalizacji .NET) key-value przez `parse_pg_kv`. MSSQL: ADO.NET `Server=tcp:host,port`. MySQL: URL lub ADO.NET `Server=;Port=`.
- **Klucz hosta**: najpierw `~/.ssh/known_hosts` (tylko odczyt), potem `<app_data>/known_hosts`. Nieznany → zapis do pliku aplikacji (TOFU, jak `accept-new`). Zmieniony → odmowa z komunikatem plik:linia.
- `key_path` z `~/` jest rozwijany. Tunel zamyka sie przy dropie (takze gdy polaczenie z baza padnie przez `?`).

### TLS
- **PG**: `sslmode` jak libpq: `disable`, `prefer` (domyslnie), `require` (bez weryfikacji certyfikatu), `verify-ca`, `verify-full`; .NET `SSL Mode=VerifyFull` tez. `sslrootcert=<PEM>` = wlasne CA. tokio-postgres nie zna `verify-*` ani `sslrootcert` → `extract_tls_params()` wycina je przed parsowaniem.
- **MSSQL**: `Encrypt`/`TrustServerCertificate` z ADO.NET (tiberius, na Linuxie OpenSSL — stare serwery z TLS 1.0 moga nie przejsc).
- **MySQL**: URL (`require_ssl=true` itd.) albo key-value `SslMode=None|Required|VerifyCA|VerifyFull`.

### System motywow
- **UI**: CSS custom properties `--color-*` w `@theme` (Tailwind v4), nadpisywane `[data-theme]`. 4 motywy: Nova (default), Mocha, Latte (light), Gray. Wspolne klasy w `globals.css`: `.island`, `.popover`, `.menu-item`/`.menu-shortcut`/`.menu-separator`, `.tool-btn` (`data-active`), `.resize-h`/`.resize-v`. Sa poza `@layer`, wiec wygrywaja z utility Tailwinda — nadpisanie wymaga `!` (np. `p-0!`).
- **Monaco**: 11 opcji (4 built-in + 7 custom w `monacoThemes.ts`, w tym `nova-dark`/`nova-light`). Auto-sync z UI theme, override po recznym wyborze.
- **Persystencja**: localStorage, synchroniczny odczyt w `index.html` <script> (no flash)
- **Dodawanie motywu UI**: `globals.css` (16 tokenow, m.in. `bg-app`, `bg-header`, `on-accent` = tekst na przycisku accent) → `SettingsModal` → `ThemeName` union → `DEFAULT_MONACO` mapping → walidacja w `useTheme` + `index.html`

### Workspace
- `app_data_dir()/workspace.json` (Windows `%APPDATA%/com.sukul.app`, Linux `~/.local/share/com.sukul.app`), zapis atomowy (tmp + fsync + rename)
- **Hasla w keyringu** (`keyring`: Credential Manager / Secret Service / Keychain), serwis `com.sukul.app`, konto = `workspaceId`, wartosc = JSON `{connection_string, ssh_password, ssh_passphrase}`. W pliku: connection string bez hasla + `secrets_in_keyring: true`. `load_workspace` odtwarza hasla (frontend widzi pelne dane) i migruje stare jawne hasla. Keyring niedostepny → zostaje jawny tekst w pliku (bez utraty danych). Zapis do keyringa tylko przy zmianie (`KEYRING_CACHE`).
- `WorkspaceItem`: Folder (nested) | Connection. `SavedConnectionConfig` z opcjonalnym `ssh_tunnel`
- Dwa systemy ID: `workspaceId` (UUID, persystowane) vs `connectionId` (runtime, sesyjne) — NIE mieszac
- Debounced save 500ms, disconnected = greyed out

### DBeaver Import
- PPM w drzewie → "Import from DBeaver" → `data-sources.json` + dekrypcja `credentials-config.json` (AES-128-CBC, publiczny klucz DBeaver)
- Provider mapping: `postgresql`→PG, `mysql`→MySQL, `sqlserver`/`mssql`→MSSQL, reszta skip

## Gotchas — WebView2 / WebKitGTK / Tauri

- **Monaco z bundla** (`src/monacoSetup.ts`: `loader.config({ monaco })` + workery `?worker`), NIE z CDN — dziala offline i pod CSP. Nowy jezyk z workerem → dodaj do `getWorker`.
- **Monaco ladowany leniwie**: `monacoSetup` NIE jest w `main.tsx` — importuja go `SqlEditor.tsx` (lazy w `AppLayout`, preload 300 ms po starcie) i `Results/ReadOnlyCodeViewer.tsx` (lazy). Kazdy nowy komponent z `<Editor>` MUSI importowac `monacoSetup` i byc ladowany leniwie — bez tego loader siegnie po CDN (blokada CSP) i Monaco wroci do chunku startowego.
- **Odchudzony Monaco** (`src/monacoSlim.ts`, alias `monaco-editor-esm` w `vite.config.ts` + `paths` w tsconfig): tylko sql/json/xml (pelny `monaco-editor` = +9 MB workerow TS/CSS/HTML). Nowy jezyk → import `languages/definitions/<lang>/register.js`. Po podbiciu monaco porownaj liste kontrybucji z `esm/vs/index.js`.
- **CSP** w `tauri.conf.json` (`devCsp: null` dla HMR). Zewnetrzne zasoby (fonty, CDN) zostana zablokowane.
- **Linux (WebKitGTK)**: `additionalBrowserArgs`/`WEBVIEW2_*` dzialaja tylko na Windows. Dialog plikow GTK: nie uzywac `extensions: ["*"]` (robi sie `*.*` i chowa pliki bez kropki, np. `id_ed25519`).

- **Re-render freeze**: Ciezkie komponenty MUSZA miec `React.memo()`. TanStack Table, react-resizable-panels, react-arborist — wszystkie wyjebane, zastapione plain HTML/custom code
- **Monaco**: uncontrolled (`defaultValue`), update przez `setValue()`. `onChange` via `Editor onChange` prop + `prevValueRef` (zapobiega petli)
- **HTML5 DnD nie dziala**: Custom mouse DnD: mousedown→mousemove→elementFromPoint→mouseup. Cursor override: inject `<style>* { cursor: move !important; }</style>`
- **Context menu**: `e.stopPropagation()` na przyciskach (inaczej window click listener zamyka przed onClick)
- **`window.confirm()`**: auto-resolves do `true` w WebView2! Uzywac `ask()` z `@tauri-apps/plugin-dialog`
- **WebView2 memory**: `--max-old-space-size=4096` w env var `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` (lib.rs) + `additionalBrowserArgs` (tauri.conf.json). Trzeba re-dodac `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`
- **IPC duze pliki**: `tauri::ipc::Response` (raw bytes) zamiast JSON — ~50% mniej peak memory
- **Tresc karty zyje w modelu Monaco karty** (`path={tabModelPath(id)}`, `keepCurrentModel`): przelaczenie karty = `setModel` (undo, kursor, scroll zostaja), bez kopiowania tekstu do stanu. `tab.sqlContent` = tylko tresc poczatkowa (`defaultValue` przy tworzeniu modelu) i dla PlainTextEditor. `<Editor>` BEZ `onChange` — @monaco-editor/react robi wtedy `getValue()` na kazdy klawisz. Odczyt `sqlEditorRef.getContent()`, zapis z zewnatrz `setContent()` (executeEdits — zachowuje undo).
- **Callbacki wynikow z id karty**: `onQueryResult(tabId, …)` itd. — id karty uchwycone przy starcie zapytania, wynik trafia do niej nawet po przelaczeniu karty.
- **Kontekst** (`ToastProvider`): wartosc przez `useMemo` — nowy obiekt re-renderuje wszystkich konsumentow (`useTauriCommand` prawie wszedzie) mimo memo.
- **Resize paneli**: w trakcie przeciagania styl w DOM (ref), stan React raz przy mouseup.

## Gotchas — repo

- **Mieszane konce linii**: czesc plikow ma CRLF (np. `src/App.tsx`, `commands/schema.rs`, `commands/export.rs`). Edycja skryptem (Python `open()` w trybie tekstowym) po cichu zamienia na LF i diff obejmuje caly plik — uzywac `newline=''`.
- **Tauri: komendy bez `async` dzialaja w watku glownym** — ciezsza praca (generowanie SQL, eksport) jako `async`/`spawn_blocking`.

## Gotchas — tokio-postgres

- NIE implementuje `FromSql<String>` dla UUID, TIMESTAMP, DATE, TIME, NUMERIC, BYTEA — kazdy typ wymaga explicit konwersji (`uuid::Uuid`, `chrono::*`, `rust_decimal::Decimal`, `Vec<u8>`)
- Features: `with-chrono-0_4`, `with-uuid-1`, `with-serde_json-1`. `rust_decimal` wymaga feature `db-tokio-postgres` w swoim Cargo.toml
- Nowy typ PG → ZAWSZE dodaj arm w `pg_value_to_json()`, default branch (`_ =>`) to tylko typy tekstowe
- **Vendor z latka**: `src-tauri/vendor/tokio-postgres` (`[patch.crates-io]`), zmiany `[Sukul patch]`, opis w `vendor/tokio-postgres/SUKUL_PATCH.md` — status transakcji z ReadyForQuery (`Client::transaction_status()`). Podbicie tokio-postgres = przeniesc latke
- `RawPgBytes`: custom `FromSql` akceptujacy dowolny typ — fallback dla extension types (PostGIS itp.)
- `EwkbReader`: EWKB→WKT (POINT, LINESTRING, POLYGON, MULTI*, GEOMETRYCOLLECTION), SRID, Z/M/ZM, endianness

## Gotchas — tiberius (MSSQL)

- **Vendor z latka**: `src-tauri/vendor/tiberius` (`[patch.crates-io]`), zmiany oznaczone `[Sukul patch]`, opis w `vendor/tiberius/SUKUL_PATCH.md` — komunikaty serwera zbierane na polaczeniu (upstream gubi INFO) + `Client::transaction_open()` (deskryptor z ENVCHANGE). Podbicie tiberius = przeniesc latke
- `ColumnType::DatetimeOffsetn` (z `n`!), nie `DatetimeOffset`
- `Config::from_ado_string()` — natywne parsowanie ADO.NET
- **Windows auth** (`Integrated Security=true`): feature `winauth` tylko dla `cfg(windows)` (SSPI, biezace konto). Poza Windows `parse_mssql_config` odrzuca to z czytelnym bledem (tiberius po cichu zrobilby logowanie SQL z pustym loginem). Formularz: pole Authentication; `Trusted_Connection` parsowane jako integrated, skladane jako `Integrated Security=true`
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

- **russh**: `check_server_key(&PublicKeyOrCertificate)` → known_hosts (patrz SSH Tunnel), port = `u32`, `channel.into_stream()` + `copy_bidirectional_with_sizes`, `nodelay: true`. Auth zwraca `AuthResult` (`.success()`), klucz RSA przez `PrivateKeyWithHashAlg` + `best_supported_rsa_hash()`. `learn_known_hosts_path` jest w `russh::keys::known_hosts`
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
| Ctrl+Enter | Uruchom zaznaczenie albo zapytanie pod kursorem |
| F5 / Ctrl+Shift+Enter | Uruchom caly skrypt (albo zaznaczenie) |
| Ctrl+C / Ctrl+Shift+C (siatka) | Kopiuj zaznaczenie (TSV) / z naglowkami |
| Ctrl+A (siatka) | Zaznacz caly wynik |
| Ctrl+O | Otworz SQL |
| Ctrl+S / Ctrl+Shift+S | Zapisz / Zapisz jako |
| Shift+Alt+F | Formatuj SQL |
| Ctrl+Shift+X | Screenshot do schowka |
| Ctrl+W / Middle-click | Zamknij tab |
| Ctrl+T | Go to object — wyszukiwarka tabel/widokow/funkcji/procedur/baz wszystkich polaczen (Enter = dane/definicja, Shift+Enter = wstaw nazwe, F5 = przeindeksuj) |
| Ctrl+N | New SQL — nowa karta (polaczenie aktywnej karty → zaznaczone w drzewie → pierwsze aktywne) |
| Alt+1 | Pokaz/ukryj Explorer |

## Polecenia

```bash
pnpm tauri dev                  # Dev (Windows: z Windows, nie WSL)
pnpm tauri build                # Release
pnpm test                       # Testy frontendu (Vitest, `src/**/*.test.ts`, srodowisko node, localStorage w pamieci z `src/test/setup.ts`)
cd src-tauri && cargo test      # Testy Rust (moduly `#[cfg(test)]`, bez serwerow baz)
scripts/install-linux.sh        # Linux: build + instalacja/aktualizacja w ~/.local (launcher)
sukul-update                    # Linux: git pull + build + reinstalacja (instalowane przez skrypt wyzej)
```
