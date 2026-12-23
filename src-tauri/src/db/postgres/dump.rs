//! Dane dla okna "Back up database" (pg_dump): wersja serwera (lekko, przed kazdym
//! zrzutem) i statystyki bazy (osobno - `pg_database_size` stat-uje kazdy plik relacji).
//! Oba przez `query_in_db_once`: backup nie zostawia puli do zrzucanej bazy.

use super::PostgresBackend;
use crate::db::types::DbError;
use crate::dump::{DumpServer, DumpStats, Flavor};
use crate::version::Version;

const PG_DUMP_SERVER_SQL: &str =
    "SELECT current_setting('server_version'), current_setting('server_version_num')::int";

/// Tabele z danymi: zwykle tabele (takze partycje-liscie i UNLOGGED), bez katalogow
/// systemowych i tabel nalezacych do rozszerzen - przyblizenie liczby komunikatow
/// "dumping contents of table" w `pg_dump --verbose`.
const PG_DUMP_STATS_SQL: &str = "\
SELECT (SELECT count(*)
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind = 'r'
           AND c.relpersistence <> 't'
           AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND n.nspname !~ '^pg_(toast|temp_)'
           AND NOT EXISTS (SELECT 1 FROM pg_depend d
                            WHERE d.classid = 'pg_class'::regclass
                              AND d.objid = c.oid
                              AND d.deptype = 'e')),
       pg_database_size(current_database())";

fn first_row(rows: Vec<tokio_postgres::Row>) -> Result<tokio_postgres::Row, DbError> {
    rows.into_iter().next().ok_or_else(|| DbError::from("No answer from the server".to_string()))
}

impl PostgresBackend {
    pub(super) async fn pg_dump_server(&self, database: &str) -> Result<DumpServer, DbError> {
        let row = first_row(self.query_in_db_once(database, PG_DUMP_SERVER_SQL).await?)?;
        // "16.2 (Debian 16.2-1.pgdg120+2)" → "16.2"
        let label: String = row.get(0);
        let version_num: i32 = row.get(1);
        Ok(DumpServer {
            flavor: Flavor::PostgreSQL,
            version: Version::from_pg_num(version_num as i64),
            version_label: label.split_whitespace().next().unwrap_or_default().to_string(),
        })
    }

    pub(super) async fn pg_dump_stats(&self, database: &str) -> Result<DumpStats, DbError> {
        let row = first_row(self.query_in_db_once(database, PG_DUMP_STATS_SQL).await?)?;
        Ok(DumpStats { data_tables: row.get(0), database_size: row.get(1) })
    }
}
