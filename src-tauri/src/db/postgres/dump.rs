//! Dane dla okna "Back up database" (pg_dump): wersja serwera i liczba tabel,
//! ktorych dane pg_dump zrzuci (postep "tabela N z M").

use super::{map_query_error, PostgresBackend};
use crate::db::types::{DbError, DumpServerInfo};

/// Tabele z danymi: zwykle tabele (takze partycje-liscie i UNLOGGED), bez katalogow
/// systemowych i tabel nalezacych do rozszerzen - przyblizenie liczby komunikatow
/// "dumping contents of table" w `pg_dump --verbose`.
const PG_DUMP_INFO_SQL: &str = "\
SELECT current_setting('server_version'),
       current_setting('server_version_num')::int,
       (SELECT count(*)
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

impl PostgresBackend {
    pub(super) async fn pg_dump_info(&self, database: &str) -> Result<DumpServerInfo, DbError> {
        let client = self.client_for_db(database).await?;
        let row = client.query_one(PG_DUMP_INFO_SQL, &[]).await.map_err(map_query_error)?;
        // "16.2 (Debian 16.2-1.pgdg120+2)" → "16.2"
        let version: String = row.get(0);
        let version_num: i32 = row.get(1);
        Ok(DumpServerInfo {
            flavor: "PostgreSQL".to_string(),
            version: version.split_whitespace().next().unwrap_or_default().to_string(),
            version_num: version_num as i64,
            data_tables: row.get(2),
            database_size: row.get(3),
        })
    }
}
