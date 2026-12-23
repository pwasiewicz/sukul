//! Dane dla okna "Back up database" (mysqldump / mariadb-dump): wersja i odmiana
//! serwera (lekko, przed kazdym zrzutem) i statystyki bazy (osobno - na MySQL 5.7 /
//! MariaDB `DATA_LENGTH` z INFORMATION_SCHEMA otwiera kazda tabele).

use mysql_async::prelude::*;
use mysql_async::Row;

use super::{map_mysql_error, MysqlBackend};
use crate::db::types::DbError;
use crate::dump::{DumpServer, DumpStats, Flavor};
use crate::version::Version;

impl MysqlBackend {
    pub(super) async fn mysql_dump_server(&self, database: &str) -> Result<DumpServer, DbError> {
        let mut conn = self.pool.get_conn().await.map_err(map_mysql_error)?;
        let row: Option<Row> = conn
            .exec_first(
                "SELECT VERSION(), EXISTS(SELECT 1 FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ?)",
                (database,),
            )
            .await
            .map_err(map_mysql_error)?;
        let row = row.ok_or_else(|| DbError::from("No answer from the server".to_string()))?;
        if row.get_opt::<i64, _>(1).and_then(Result::ok).unwrap_or(0) == 0 {
            return Err(DbError::from(format!("Database '{database}' does not exist")));
        }
        let full: String = row.get_opt::<String, _>(0).and_then(Result::ok).unwrap_or_default();
        Ok(server_from_version(&full))
    }

    pub(super) async fn mysql_dump_stats(&self, database: &str) -> Result<DumpStats, DbError> {
        let mut conn = self.pool.get_conn().await.map_err(map_mysql_error)?;
        let row: Option<Row> = conn
            .exec_first(
                "SELECT CAST(COUNT(CASE WHEN TABLE_TYPE = 'BASE TABLE' THEN 1 END) AS SIGNED), \
                        CAST(COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) AS SIGNED) \
                 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ?",
                (database,),
            )
            .await
            .map_err(map_mysql_error)?;
        let row = row.ok_or_else(|| DbError::from("No answer from the server".to_string()))?;
        Ok(DumpStats {
            data_tables: row.get_opt::<i64, _>(0).and_then(Result::ok).unwrap_or(0),
            database_size: row.get_opt::<i64, _>(1).and_then(Result::ok).unwrap_or(0),
        })
    }
}

/// `VERSION()` → odmiana i wersja. MariaDB 10.x przez replikacje potrafi zglaszac
/// "5.5.5-10.11.6-MariaDB".
fn server_from_version(full: &str) -> DumpServer {
    let flavor = if full.to_ascii_lowercase().contains("mariadb") { Flavor::MariaDB } else { Flavor::MySQL };
    let version = full.strip_prefix("5.5.5-").unwrap_or(full);
    let label: String = version.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
    DumpServer { flavor, version: Version::parse_dotted(version).unwrap_or(Version::new(0, 0, 0)), version_label: label }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_flavor_and_version() {
        let s = server_from_version("5.5.5-10.11.6-MariaDB-1:10.11.6+maria~ubu2204");
        assert_eq!((s.flavor, s.version, s.version_label.as_str()), (Flavor::MariaDB, Version::new(10, 11, 6), "10.11.6"));
        let s = server_from_version("8.0.36-0ubuntu0.22.04.1");
        assert_eq!((s.flavor, s.version), (Flavor::MySQL, Version::new(8, 0, 36)));
    }
}
