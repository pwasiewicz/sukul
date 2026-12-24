pub mod activity;
pub mod mssql;
pub mod mysql;
pub mod postgres;
pub mod progress;
pub mod rename;
pub mod security;
pub mod types;

use async_trait::async_trait;
use security::SecurityAdmin;
use types::*;

/// Sklada wiersze "jedna para kolumn na wiersz" (posortowane po kluczu) w klucze obce.
/// Krotka: (constraint, schema, table, column, ref_schema, ref_table, ref_column).
pub(crate) fn group_foreign_keys(
    rows: impl IntoIterator<Item = (String, String, String, String, String, String, String)>,
) -> Vec<ForeignKeyInfo> {
    let mut out: Vec<ForeignKeyInfo> = Vec::new();
    for (name, schema, table, col, ref_schema, ref_table, ref_col) in rows {
        match out.last_mut() {
            Some(last) if last.name == name && last.schema == schema && last.table == table => {
                last.columns.push(col);
                last.ref_columns.push(ref_col);
            }
            _ => out.push(ForeignKeyInfo {
                name,
                schema,
                table,
                columns: vec![col],
                ref_schema,
                ref_table,
                ref_columns: vec![ref_col],
            }),
        }
    }
    out
}

/// Sklada wiersze (tabela, kolumna) posortowane po tabeli w liste tabel z kolumnami.
pub(crate) fn group_table_columns(rows: impl IntoIterator<Item = (String, ColumnInfo)>) -> Vec<TableColumns> {
    let mut out: Vec<TableColumns> = Vec::new();
    for (table, column) in rows {
        match out.last_mut() {
            Some(last) if last.table == table => last.columns.push(column),
            _ => out.push(TableColumns { table, columns: vec![column] }),
        }
    }
    out
}

#[async_trait]
pub trait DatabaseBackend: Send + Sync {
    async fn test_connection(connection_string: &str) -> Result<(), DbError>
    where
        Self: Sized;

    async fn connect(connection_string: &str) -> Result<Box<dyn DatabaseBackend>, DbError>
    where
        Self: Sized;

    async fn disconnect(&self) -> Result<(), DbError>;

    /// Wykonuje SQL w dedykowanej sesji karty `query_id` (stan sesji - SET, tabele
    /// tymczasowe, transakcje - przezywa miedzy uruchomieniami w tej karcie).
    /// Kazdy wiersz odebrany z serwera idzie przez `rows` (`RowSink::accept`): limit wierszy
    /// na result set i licznik postepu na zywo w UI.
    async fn execute_query(
        &self,
        query_id: &str,
        sql: &str,
        database: Option<&str>,
        rows: &progress::RowSink<'_>,
    ) -> Result<MultiQueryResult, DbError>;

    /// Zamyka sesje karty (np. po zamknieciu karty). Brak sesji = no-op.
    /// Otwarta transakcja jest wycofywana przez serwer (zerwane polaczenie / reset w puli).
    async fn close_session(&self, query_id: &str);

    /// COMMIT albo ROLLBACK otwartej transakcji w sesji karty (MSSQL: wszystkich poziomow
    /// zagniezdzenia). Najpierw `EndTransactionResult::precheck` ze stanem sesji (brak sesji =
    /// `NoTransaction`), potem operacja; stan po niej takze po bledzie serwera.
    /// `Err` tylko dla bledu polaczenia w trakcie operacji — wtedy wynik COMMIT jest nieznany.
    async fn end_transaction(&self, query_id: &str, commit: bool) -> Result<EndTransactionResult, DbError>;

    /// Biezacy stan transakcji sesji karty, np. po `Err` z `execute_query` (KILL, zerwane
    /// polaczenie — serwer wycofal transakcje; albo odmowa przed wykonaniem — transakcja trwa).
    /// Brak sesji = `Idle`, `None` = nie udalo sie ustalic.
    async fn transaction_status(&self, query_id: &str) -> Option<TxStatus>;

    async fn cancel_query(&self, query_id: &str) -> Result<(), DbError>;

    async fn get_databases(&self) -> Result<Vec<String>, DbError>;

    async fn get_schemas(&self, database: &str) -> Result<Vec<String>, DbError>;

    async fn get_tables(&self, database: &str, schema: &str) -> Result<Vec<TableInfo>, DbError>;

    /// Kolumny, klucze, ograniczenia, indeksy i triggery tabeli/widoku (drzewo obiektow)
    /// ze skryptami CREATE/DROP. `with_definitions = false` (drzewo) pomija ciezkie
    /// definicje (ciala triggerow) - skrypt triggera jest wtedy niepelny i nie wolno go uzyc.
    async fn get_table_details(
        &self,
        database: &str,
        schema: &str,
        table: &str,
        with_definitions: bool,
    ) -> Result<TableDetails, DbError>;

    /// Kolumny wszystkich tabel i widokow schematu jednym zapytaniem (autouzupelnianie;
    /// `get_columns` per tabela to N zapytan). Posortowane po tabeli i pozycji kolumny.
    async fn get_schema_columns(
        &self,
        database: &str,
        schema: &str,
    ) -> Result<Vec<TableColumns>, DbError>;

    async fn get_routines(
        &self,
        database: &str,
        schema: &str,
    ) -> Result<Vec<RoutineInfo>, DbError>;

    /// Wszystkie tabele, widoki, funkcje i procedury bazy (bez schematow systemowych)
    /// jednym zapytaniem — indeks wyszukiwarki obiektow. Nie zostawia otwartych polaczen
    /// do baz, ktorych uzytkownik nie przegladal.
    async fn get_object_index(&self, database: &str) -> Result<Vec<ObjectInfo>, DbError>;

    /// Klucze obce tabel w schemacie (do podpowiedzi JOIN ... ON).
    async fn get_foreign_keys(
        &self,
        database: &str,
        schema: &str,
    ) -> Result<Vec<ForeignKeyInfo>, DbError>;

    async fn get_routine_definition(
        &self,
        database: &str,
        schema: &str,
        routine_name: &str,
    ) -> Result<String, DbError>;

    async fn explain_query(
        &self,
        sql: &str,
        database: Option<&str>,
    ) -> Result<ExplainResult, DbError>;

    fn build_select_query(&self, schema: &str, table: &str, limit: u32) -> String;

    fn engine(&self) -> DatabaseEngine;

    /// Skrypt CREATE tabeli albo widoku z katalogu serwera (Script as CREATE).
    async fn get_create_script(
        &self,
        database: &str,
        schema: &str,
        name: &str,
        is_view: bool,
    ) -> Result<String, DbError>;

    /// Kolumny tabeli/widoku do szablonow DML (Script as SELECT/INSERT/UPDATE/DELETE).
    async fn get_script_columns(
        &self,
        database: &str,
        schema: &str,
        name: &str,
    ) -> Result<Vec<ScriptColumn>, DbError>;

    /// Dostep do funkcji tylko dla SQL Server (restore z .bak).
    fn as_mssql(&self) -> Option<&mssql::MssqlBackend> {
        None
    }

    /// Odmiana i wersja serwera przed backupem narzedziem zewnetrznym (`crate::dump`);
    /// lekkie zapytanie, potwierdza tez, ze baza istnieje. Domyslnie: silnik nie ma
    /// takiego narzedzia.
    async fn dump_server(&self, _database: &str) -> Result<crate::dump::DumpServer, DbError> {
        Err(DbError::from("Backup to a file is not supported for this database engine".to_string()))
    }

    /// Liczba tabel z danymi i rozmiar bazy - dla okna backupu (moze byc wolne).
    async fn dump_stats(&self, _database: &str) -> Result<crate::dump::DumpStats, DbError> {
        Err(DbError::from("Backup to a file is not supported for this database engine".to_string()))
    }

    /// Usuwa baze `database`. `force` = tryb wylaczny: najpierw zamyka wszystkie
    /// polaczenia do tej bazy (takze cudze), potem DROP. Bez `force` serwer odmowi
    /// (PG/MSSQL), jesli ktos jest polaczony. Wlasne polaczenia metadanych do tej bazy
    /// sa zwalniane w obu trybach.
    async fn drop_database(&self, database: &str, force: bool) -> Result<(), DbError>;

    /// Zmienia nazwe bazy `database` na `new_name`. Serwer odmowi (PG/MSSQL), jesli ktos
    /// jest do niej polaczony (blad mowi, ile to kart aplikacji); wlasne polaczenia
    /// metadanych do tej bazy sa zwalniane. Domyslnie: silnik tego nie umie.
    ///
    /// Kontrakt: bazy domyslnej polaczenia NIE zmieniamy (`rename::default_database_error`) -
    /// kolejne polaczenia (pula, nowe karty) startuja w niej i przestalyby dzialac. Kazdy
    /// silnik ustala ja po swojemu: PG z konfiguracji, MSSQL pyta serwer (moze to byc baza
    /// domyslna loginu, nie tylko `Database=`).
    async fn rename_database(&self, _database: &str, _new_name: &rename::NewDatabaseName) -> Result<(), DbError> {
        Err(rename::unsupported(&self.engine()))
    }

    /// Migawka sesji serwera (monitor aktywnosci). Osobne polaczenie albo pula metadanych -
    /// nie blokuje drzewa; sesje kart tej aplikacji oznaczone `SessionOrigin::Tab`.
    async fn server_activity(&self) -> Result<activity::ActivitySnapshot, DbError>;

    /// Pelny tekst zapytania sesji (migawka niesie tylko poczatek), jesli to wciaz ta sama sesja.
    async fn session_query(&self, target: &activity::SessionRef) -> Result<activity::SessionQuery, DbError>;

    /// Przerywa zapytanie albo zamyka sesje `target`, jesli to wciaz ta sama sesja
    /// (`SessionRef::stamp`). Polaczenie monitora = odmowa. Zwraca karty, ktorych sesja to byla.
    async fn end_session(
        &self,
        target: &activity::SessionRef,
        mode: activity::EndSessionMode,
    ) -> Result<activity::EndSessionOutcome, DbError>;

    /// Okno monitora zamkniete - zwolnienie jego wlasnego polaczenia (jesli silnik je trzyma).
    async fn close_activity(&self) {}

    /// Konta i role (folder Security w drzewie).
    fn security(&self) -> &dyn SecurityAdmin;
}
