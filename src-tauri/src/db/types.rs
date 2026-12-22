use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ColumnMeta {
    pub name: String,
    pub data_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QueryResult {
    pub columns: Vec<ColumnMeta>,
    pub rows: Vec<Vec<serde_json::Value>>,
    pub row_count: usize,
    pub execution_time_ms: u64,
    /// true gdy wynik zostal uciety do `max_rows` (serwer mial wiecej wierszy)
    #[serde(default)]
    pub truncated: bool,
}

/// Domyslny limit wierszy na jeden result set, gdy frontend nie poda wlasnego.
pub const DEFAULT_MAX_ROWS: usize = 10_000;

/// `None` = domyslny limit, `Some(0)` = bez limitu.
pub fn effective_max_rows(max_rows: Option<u32>) -> usize {
    match max_rows {
        Some(0) => usize::MAX,
        Some(n) => n as usize,
        None => DEFAULT_MAX_ROWS,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MultiQueryResult {
    pub results: Vec<QueryResult>,
    pub total_execution_time_ms: u64,
    /// Zakladka Messages w kolejnosci nadejscia: PRINT/NOTICE, ostrzezenia, bledy, "(N rows affected)"
    #[serde(default)]
    pub messages: Vec<QueryMessage>,
    /// Blad serwera, na ktorym skonczylo sie wykonanie. Wyniki sprzed niego (MSSQL: takze po nim —
    /// wiele bledow nie przerywa wsadu) zostaja w `results`. Bledy polaczenia ida jako `Err`.
    #[serde(default)]
    pub error: Option<DbError>,
    /// Stan transakcji sesji karty po wykonaniu. `None` = nie udalo sie ustalic.
    #[serde(default)]
    pub transaction: Option<TxStatus>,
}

/// Stan transakcji sesji karty (otwarta transakcja zyje miedzy uruchomieniami w karcie).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TxStatus {
    /// Brak otwartej transakcji (autocommit)
    #[default]
    Idle,
    /// Otwarta transakcja — zmiany niezatwierdzone, blokady trzymane
    Active,
    /// Transakcja po bledzie: PG "current transaction is aborted", MSSQL XACT_STATE() = -1.
    /// Zostaje tylko ROLLBACK
    Failed,
}

/// Co sie stalo przy COMMIT/ROLLBACK z karty.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TxOutcome {
    /// Wykonano zadana operacje
    Done,
    /// Nie bylo otwartej transakcji: nic nie wyslano. Po zamknieciu sesji (KILL, zerwane
    /// polaczenie) niezatwierdzone zmiany wycofal juz serwer — COMMIT niczego nie zatwierdzil
    NoTransaction,
    /// COMMIT odrzucony bez wysylania: transakcja przerwana bledem, zostaje tylko ROLLBACK
    Refused,
    /// Blad serwera przy operacji; czy transakcja trwa, mowi `status`
    Failed,
}

/// Wynik COMMIT/ROLLBACK z karty. Blad serwera (np. odroczony klucz obcy przy COMMIT w PG)
/// nie jest `Err`: transakcja mogla sie przy nim skonczyc, wiec stan po operacji jest zawsze.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EndTransactionResult {
    pub outcome: TxOutcome,
    /// Stan transakcji po operacji
    pub status: TxStatus,
    #[serde(default)]
    pub error: Option<DbError>,
}

impl EndTransactionResult {
    pub fn no_transaction() -> Self {
        Self { outcome: TxOutcome::NoTransaction, status: TxStatus::Idle, error: None }
    }

    /// Regula wspolna dla silnikow, sprawdzana przed wyslaniem COMMIT/ROLLBACK (pod blokada
    /// sesji): bez transakcji nie ma czego konczyc, a przerwanej nie wolno zatwierdzic (PG zrobilby
    /// po cichu ROLLBACK, MSSQL zglosi blad). `before` = `None`: stan nieznany — operacja idzie
    /// do serwera. `Some` = odpowiedz bez kontaktu z serwerem.
    pub fn precheck(before: Option<TxStatus>, commit: bool) -> Option<Self> {
        match before {
            Some(TxStatus::Idle) => Some(Self::no_transaction()),
            Some(TxStatus::Failed) if commit => Some(Self {
                outcome: TxOutcome::Refused,
                status: TxStatus::Failed,
                error: Some(DbError::from(
                    "The transaction was aborted by an error and cannot be committed. Roll it back.".to_string(),
                )),
            }),
            _ => None,
        }
    }

    /// Wynik po wyslaniu COMMIT/ROLLBACK.
    pub fn finished(status: TxStatus, error: Option<DbError>) -> Self {
        let outcome = if error.is_some() { TxOutcome::Failed } else { TxOutcome::Done };
        Self { outcome, status, error }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MessageKind {
    /// PRINT, RAISERROR severity <= 10, NOTICE/INFO/LOG, MySQL Note
    Info,
    Warning,
    Error,
    /// "(N rows affected)" i podobne podsumowania instrukcji
    Rows,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QueryMessage {
    pub kind: MessageKind,
    /// Naglowek w stylu silnika, np. "Msg 208, Level 16, State 1, Line 3", "NOTICE", "Warning 1265"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
    pub text: String,
    /// Linia (od 1) w WYSLANYM tekscie SQL — frontend przelicza na linie edytora.
    /// None, gdy nieznana albo komunikat pochodzi z wnetrza procedury.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
}

impl QueryMessage {
    pub fn new(kind: MessageKind, prefix: Option<String>, text: impl Into<String>, line: Option<u32>) -> Self {
        QueryMessage { kind, prefix, text: text.into(), line }
    }

    pub fn rows(text: impl Into<String>, line: Option<u32>) -> Self {
        Self::new(MessageKind::Rows, None, text, line)
    }
}

/// "(1 row affected)" / "(N rows affected)" jak w SSMS.
pub fn rows_affected_text(n: u64) -> String {
    format!("({} row{} affected)", n, if n == 1 { "" } else { "s" })
}

/// Linia (od 1) bajtowego offsetu w `text`.
pub fn line_at_offset(text: &str, offset: usize) -> u32 {
    let end = offset.min(text.len());
    text.as_bytes()[..end].iter().filter(|&&b| b == b'\n').count() as u32 + 1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExplainResult {
    pub plan: String,
    pub execution_time_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TableInfo {
    pub name: String,
    pub table_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ColumnInfo {
    pub name: String,
    pub data_type: String,
    pub is_nullable: bool,
    pub is_primary_key: bool,
    pub ordinal_position: i32,
}

/// Kolumna w drzewie obiektow (wezel tabeli/widoku).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TreeColumn {
    pub name: String,
    /// Typ z rozmiarem, np. `nvarchar(50)`, `numeric(10,2)`.
    pub data_type: String,
    pub is_nullable: bool,
    pub is_primary_key: bool,
    pub is_foreign_key: bool,
    /// IDENTITY / serial / auto_increment / kolumna wyliczana.
    pub is_generated: bool,
}

/// Rodzaj obiektu podrzednego tabeli (frontend: `TableChildKind`).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum TableChildKind {
    Pk,
    Unique,
    Fk,
    Check,
    /// DEFAULT jako nazwane ograniczenie (MSSQL)
    Default,
    /// EXCLUDE (PG)
    Exclude,
    Index,
    Trigger,
}

/// Obiekt podrzedny tabeli w drzewie: klucz, ograniczenie, indeks albo trigger.
/// Dane strukturalne - etykiete sklada frontend. Skrypty nie ida do drzewa
/// (`script` pomijany w serializacji), tylko do Script as (`script_table_child`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TableChild {
    pub name: String,
    pub kind: TableChildKind,
    /// Wylaczony (MSSQL: indeks/klucz/ograniczenie/trigger, PG: trigger albo niewazny indeks).
    pub disabled: bool,
    /// Klucz/indeks: kolumny (z ` DESC`, prefiksem dlugosci w MySQL); FK: kolumny lokalne;
    /// DEFAULT: kolumna.
    pub columns: Vec<String>,
    /// Indeks: kolumny INCLUDE.
    pub included: Vec<String>,
    /// FK: tabela docelowa `schema.tabela`.
    pub references: Option<String>,
    /// Indeks: rodzaj/metoda (btree, clustered, nonclustered columnstore, fulltext...).
    pub index_type: Option<String>,
    pub is_primary: bool,
    pub is_unique: bool,
    /// CHECK/EXCLUDE/DEFAULT: wyrazenie; indeks: warunek filtra (WHERE).
    pub expression: Option<String>,
    /// Trigger: BEFORE / AFTER / INSTEAD OF.
    pub timing: Option<String>,
    /// Trigger: INSERT, UPDATE, DELETE, TRUNCATE.
    pub events: Vec<String>,
    /// Trigger PG `FOR EACH STATEMENT`.
    pub per_statement: bool,
    #[serde(skip)]
    pub script: ChildScript,
}

impl TableChild {
    pub fn new(name: String, kind: TableChildKind) -> Self {
        TableChild {
            name,
            kind,
            disabled: false,
            columns: Vec::new(),
            included: Vec::new(),
            references: None,
            index_type: None,
            is_primary: false,
            is_unique: false,
            expression: None,
            timing: None,
            events: Vec::new(),
            per_statement: false,
            script: ChildScript::default(),
        }
    }
}

/// Skrypty obiektu podrzednego. `create: None` = rodzaju nie da sie odtworzyc (np. indeks
/// XML) albo definicja jest niewidoczna (WITH ENCRYPTION, brak uprawnien).
#[derive(Debug, Clone, Default)]
pub struct ChildScript {
    pub create: Option<String>,
    pub drop: String,
}

/// Wszystko pod wezlem tabeli/widoku w drzewie — jedno wywolanie.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TableDetails {
    pub columns: Vec<TreeColumn>,
    /// PK, UNIQUE, FK
    pub keys: Vec<TableChild>,
    /// CHECK, EXCLUDE (PG), DEFAULT (MSSQL)
    pub constraints: Vec<TableChild>,
    pub indexes: Vec<TableChild>,
    pub triggers: Vec<TableChild>,
}

impl TableDetails {
    pub fn find(&self, kind: TableChildKind, name: &str) -> Option<&TableChild> {
        [&self.keys, &self.constraints, &self.indexes, &self.triggers]
            .into_iter()
            .flatten()
            .find(|c| c.kind == kind && c.name == name)
    }
}

/// Klucz obcy: `schema.table(columns)` -> `ref_schema.ref_table(ref_columns)`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ForeignKeyInfo {
    pub name: String,
    pub schema: String,
    pub table: String,
    pub columns: Vec<String>,
    pub ref_schema: String,
    pub ref_table: String,
    pub ref_columns: Vec<String>,
}

/// Kolumny jednej tabeli — wynik zbiorczego `get_schema_columns`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TableColumns {
    pub table: String,
    pub columns: Vec<ColumnInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoutineInfo {
    pub name: String,
    pub routine_type: String,
    pub data_type: Option<String>,
}

/// Obiekt bazy w indeksie wyszukiwarki (Ctrl+T). `kind`: table | view | function | procedure.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ObjectInfo {
    pub schema: String,
    pub name: String,
    pub kind: String,
}

/// Kolumna do szablonow "Script as" (SELECT/INSERT/UPDATE/DELETE).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScriptColumn {
    pub name: String,
    /// Typ z rozmiarem, np. `nvarchar(50)`, `numeric(10,2)` (komentarz przy parametrze).
    pub data_type: String,
    pub is_nullable: bool,
    pub is_primary_key: bool,
    /// Wartosc nadaje serwer: IDENTITY/serial/auto_increment, kolumna wyliczana, rowversion.
    /// Pomijana w INSERT i SET.
    pub is_generated: bool,
}

/// Serwer i baza przed backupem narzedziem zewnetrznym (pg_dump, mysqldump).
#[derive(Debug, Clone, Serialize)]
pub struct DumpServerInfo {
    /// "PostgreSQL", "MySQL", "MariaDB".
    pub flavor: String,
    /// Wersja do wyswietlenia, np. "16.2", "8.0.36", "10.11.6".
    pub version: String,
    /// Wersja liczbowo: PG server_version_num (160002), MySQL/MariaDB X*10000+Y*100+Z.
    pub version_num: i64,
    /// Tabele z danymi do zrzutu - przyblizenie dla postepu "N z M".
    pub data_tables: i64,
    /// Rozmiar bazy wg serwera (tylko informacyjnie - zrzut ma inny).
    pub database_size: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum DatabaseEngine {
    Postgres,
    Mssql,
    Mysql,
}


#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DbError {
    pub message: String,
    pub code: Option<String>,
}

impl std::fmt::Display for DbError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for DbError {}

impl From<String> for DbError {
    fn from(s: String) -> Self {
        DbError {
            message: s,
            code: None,
        }
    }
}

// SSH Tunnel types

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SshTunnelConfig {
    pub ssh_host: String,
    pub ssh_port: u16,
    pub ssh_username: String,
    pub auth_method: SshAuthMethod,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum SshAuthMethod {
    Password { password: String },
    KeyFile { key_path: String, passphrase: Option<String> },
}

// Workspace persistence types

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SavedConnectionConfig {
    pub engine: DatabaseEngine,
    pub connection_string: String,
    pub display_name: String,
    pub ssh_tunnel: Option<SshTunnelConfig>,
    /// Kolor polaczenia (np. "red" dla produkcji) — nazwa z palety frontendu.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// Tylko w pliku workspace.json: hasla sa w systemowym keyringu, a
    /// `connection_string`/`ssh_tunnel` w pliku maja je wyciete.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub secrets_in_keyring: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum WorkspaceItem {
    Folder {
        id: String,
        name: String,
        children: Vec<WorkspaceItem>,
        expanded: bool,
    },
    Connection {
        id: String,
        config: SavedConnectionConfig,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Workspace {
    pub version: u32,
    pub items: Vec<WorkspaceItem>,
}

impl Default for Workspace {
    fn default() -> Self {
        Workspace {
            version: 1,
            items: Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn precheck_without_transaction_sends_nothing() {
        for commit in [true, false] {
            let r = EndTransactionResult::precheck(Some(TxStatus::Idle), commit).expect("early answer");
            assert_eq!(r.outcome, TxOutcome::NoTransaction);
            assert_eq!(r.status, TxStatus::Idle);
            assert!(r.error.is_none());
        }
    }

    #[test]
    fn precheck_refuses_commit_of_failed_transaction() {
        let r = EndTransactionResult::precheck(Some(TxStatus::Failed), true).expect("refused");
        assert_eq!(r.outcome, TxOutcome::Refused);
        assert_eq!(r.status, TxStatus::Failed);
        assert!(r.error.is_some());
        // ROLLBACK przerwanej transakcji idzie do serwera
        assert!(EndTransactionResult::precheck(Some(TxStatus::Failed), false).is_none());
    }

    #[test]
    fn precheck_sends_active_and_unknown() {
        for commit in [true, false] {
            assert!(EndTransactionResult::precheck(Some(TxStatus::Active), commit).is_none());
            assert!(EndTransactionResult::precheck(None, commit).is_none());
        }
    }

    #[test]
    fn finished_outcome_follows_error() {
        assert_eq!(EndTransactionResult::finished(TxStatus::Idle, None).outcome, TxOutcome::Done);
        let failed = EndTransactionResult::finished(TxStatus::Idle, Some(DbError::from("x".to_string())));
        assert_eq!(failed.outcome, TxOutcome::Failed);
    }

    #[test]
    fn outcome_serializes_snake_case() {
        let json = serde_json::to_string(&EndTransactionResult::no_transaction()).unwrap();
        assert!(json.contains(r#""outcome":"no_transaction""#), "{json}");
        assert!(json.contains(r#""status":"idle""#), "{json}");
    }
}
