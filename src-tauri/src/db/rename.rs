//! Zmiana nazwy bazy - reguly niezalezne od polaczenia: walidacja nowej nazwy
//! i komunikaty wspolne dla silnikow.

use super::types::{DatabaseEngine, DbError};

/// PostgreSQL: NAMEDATALEN - 1 (dluzsza nazwe serwer po cichu obcina, zglaszajac tylko NOTICE).
const PG_MAX_NAME_BYTES: usize = 63;
/// SQL Server: `sysname` = nvarchar(128), liczone w jednostkach UTF-16.
const MSSQL_MAX_NAME_UNITS: usize = 128;

/// Czy silnik umie zmienic nazwe bazy (MySQL nie ma `RENAME DATABASE`).
pub fn can_rename_database(engine: &DatabaseEngine) -> bool {
    !matches!(engine, DatabaseEngine::Mysql)
}

/// Silnik nie umie zmienic nazwy bazy (domyslna implementacja traitu i odmowa w komendzie).
pub fn unsupported(engine: &DatabaseEngine) -> DbError {
    let message = match engine {
        DatabaseEngine::Mysql => {
            "MySQL cannot rename a database. Create a new one and move the tables with RENAME TABLE old_db.t TO new_db.t."
                .to_string()
        }
        other => format!("Renaming a database is not supported for {:?}.", other),
    };
    DbError::from(message)
}

/// Nowa nazwa bazy po walidacji: przycieta, niepusta, bez NUL, w limicie silnika.
/// Tylko poprawnosc nazwy - czy silnik w ogole zmienia nazwy, mowi `can_rename_database`.
#[derive(Debug, Clone, PartialEq)]
pub struct NewDatabaseName(String);

impl NewDatabaseName {
    pub fn parse(engine: &DatabaseEngine, raw: &str) -> Result<Self, DbError> {
        let name = raw.trim();
        if name.is_empty() {
            return Err(DbError::from("Database name cannot be empty".to_string()));
        }
        if name.contains('\0') {
            return Err(DbError::from("Database name cannot contain a NUL character".to_string()));
        }
        match engine {
            DatabaseEngine::Postgres if name.len() > PG_MAX_NAME_BYTES => Err(DbError::from(format!(
                "Database name is too long ({} bytes). PostgreSQL allows at most {} bytes.",
                name.len(),
                PG_MAX_NAME_BYTES
            ))),
            DatabaseEngine::Mssql if name.encode_utf16().count() > MSSQL_MAX_NAME_UNITS => Err(DbError::from(format!(
                "Database name is too long. SQL Server allows at most {} characters.",
                MSSQL_MAX_NAME_UNITS
            ))),
            _ => Ok(Self(name.to_string())),
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Ta sama nazwa co obecna - zmiana nie jest potrzebna. Dokladne porownanie: zmiana
    /// samej wielkosci liter to prawdziwa zmiana nazwy (PG rozroznia, MSSQL ja przyjmuje).
    pub fn is_unchanged(&self, current: &str) -> bool {
        self.0 == current
    }
}

/// Bazy domyslnej polaczenia nie zmieniamy: kolejne polaczenia (pula, nowe karty) by nie przeszly.
pub fn default_database_error(database: &str) -> DbError {
    DbError::from(format!(
        "\"{}\" is the default database of this connection. Change the database in the connection settings first.",
        database
    ))
}

/// Serwer odmowil, bo ktos jest polaczony z baza. Najczesciej to karty tej aplikacji -
/// `own_tabs` = ile ich jest (None = nie wiadomo).
pub fn database_in_use(mut err: DbError, own_tabs: Option<usize>) -> DbError {
    let hint = match own_tabs {
        Some(0) => "\n\nOther sessions (outside the query tabs of this connection) are using this database.".to_string(),
        Some(1) => "\n\n1 query tab of this connection is using this database. Close it first.".to_string(),
        Some(n) => format!("\n\n{} query tabs of this connection are using this database. Close them first.", n),
        None => "\n\nConnections to this database (including query tabs that use it) must be closed first.".to_string(),
    };
    err.message.push_str(&hint);
    err
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trims_and_rejects_empty() {
        let pg = DatabaseEngine::Postgres;
        assert_eq!(NewDatabaseName::parse(&pg, "  shop  ").unwrap().as_str(), "shop");
        assert!(NewDatabaseName::parse(&pg, "   ").is_err());
        assert!(NewDatabaseName::parse(&pg, "a\0b").is_err());
    }

    #[test]
    fn mysql_is_unsupported() {
        assert!(!can_rename_database(&DatabaseEngine::Mysql));
        assert!(can_rename_database(&DatabaseEngine::Postgres));
        assert!(can_rename_database(&DatabaseEngine::Mssql));
        assert!(unsupported(&DatabaseEngine::Mysql).message.contains("RENAME TABLE"));
        assert!(!unsupported(&DatabaseEngine::Mssql).message.contains("MySQL"));
    }

    #[test]
    fn unchanged_is_exact() {
        let name = NewDatabaseName::parse(&DatabaseEngine::Mssql, " Shop ").unwrap();
        assert!(name.is_unchanged("Shop"));
        assert!(!name.is_unchanged("shop"));
    }

    #[test]
    fn postgres_limit_is_63_bytes() {
        let pg = DatabaseEngine::Postgres;
        assert!(NewDatabaseName::parse(&pg, &"a".repeat(63)).is_ok());
        assert!(NewDatabaseName::parse(&pg, &"a".repeat(64)).is_err());
        // 32 x "ą" = 64 bajty
        assert!(NewDatabaseName::parse(&pg, &"ą".repeat(32)).is_err());
    }

    #[test]
    fn mssql_limit_is_128_characters() {
        let ms = DatabaseEngine::Mssql;
        assert!(NewDatabaseName::parse(&ms, &"ą".repeat(128)).is_ok());
        assert!(NewDatabaseName::parse(&ms, &"a".repeat(129)).is_err());
    }

    #[test]
    fn in_use_hint_counts_tabs() {
        let err = || DbError::from("in use".to_string());
        assert!(database_in_use(err(), Some(2)).message.contains("2 query tabs"));
        assert!(database_in_use(err(), Some(1)).message.contains("1 query tab "));
        assert!(database_in_use(err(), None).message.starts_with("in use\n\n"));
    }
}
