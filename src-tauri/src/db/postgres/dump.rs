//! Dane dla okna "Back up database" (pg_dump): wersja serwera i liczba tabel,
//! ktorych dane pg_dump zrzuci (postep "tabela N z M").

use serde::Serialize;

use super::{map_query_error, PostgresBackend};
use crate::db::types::DbError;

#[derive(Debug, Clone, Serialize)]
pub struct PgDumpInfo {
    /// server_version_num, np. 160002.
    pub server_version_num: i32,
    /// Tabele z danymi do zrzutu: zwykle tabele (takze partycje-liscie i UNLOGGED),
    /// bez katalogow systemowych i tabel nalezacych do rozszerzen. Przyblizenie
    /// liczby komunikatow "dumping contents of table" w `pg_dump --verbose`.
    pub data_tables: i64,
    /// pg_database_size - tylko do informacji (zrzut ma inny rozmiar).
    pub database_size: i64,
}

const PG_DUMP_INFO_SQL: &str = "\
SELECT current_setting('server_version_num')::int,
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
    pub async fn pg_dump_info(&self, database: &str) -> Result<PgDumpInfo, DbError> {
        let client = self.client_for_db(database).await?;
        let row = client.query_one(PG_DUMP_INFO_SQL, &[]).await.map_err(map_query_error)?;
        Ok(PgDumpInfo {
            server_version_num: row.get(0),
            data_tables: row.get(1),
            database_size: row.get(2),
        })
    }
}
