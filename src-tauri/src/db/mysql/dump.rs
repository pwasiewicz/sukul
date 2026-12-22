//! Dane dla okna "Back up database" (mysqldump / mariadb-dump): wersja i odmiana
//! serwera, liczba tabel z danymi (postep "tabela N z M") i rozmiar bazy.

use mysql_async::prelude::*;
use mysql_async::Row;

use super::{map_mysql_error, MysqlBackend};
use crate::db::types::{DbError, DumpServerInfo};
use crate::dump::dotted_version_num;

impl MysqlBackend {
    pub(super) async fn mysql_dump_info(&self, database: &str) -> Result<DumpServerInfo, DbError> {
        let mut conn = self.pool.get_conn().await.map_err(map_mysql_error)?;
        let row: Option<Row> = conn
            .exec_first(
                "SELECT VERSION(), \
                        CAST(COUNT(CASE WHEN TABLE_TYPE = 'BASE TABLE' THEN 1 END) AS SIGNED), \
                        CAST(COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) AS SIGNED) \
                 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ?",
                (database,),
            )
            .await
            .map_err(map_mysql_error)?;
        let row = row.ok_or_else(|| DbError::from("No answer from the server".to_string()))?;
        let full: String = row.get_opt::<String, _>(0).and_then(Result::ok).unwrap_or_default();
        let flavor = if full.to_ascii_lowercase().contains("mariadb") { "MariaDB" } else { "MySQL" };
        // MariaDB 10.x przez replikacje potrafi zglaszac "5.5.5-10.11.6-MariaDB"
        let version = full.strip_prefix("5.5.5-").unwrap_or(&full);
        let short: String = version.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
        Ok(DumpServerInfo {
            flavor: flavor.to_string(),
            version_num: dotted_version_num(version),
            version: short,
            data_tables: row.get_opt::<i64, _>(1).and_then(Result::ok).unwrap_or(0),
            database_size: row.get_opt::<i64, _>(2).and_then(Result::ok).unwrap_or(0),
        })
    }
}
