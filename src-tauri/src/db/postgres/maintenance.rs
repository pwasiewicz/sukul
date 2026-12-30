//! Operacje na calej bazie (DROP, RENAME) z polaczenia do innej bazy.

use tokio_postgres::error::SqlState;
use tokio_postgres::Client;

use super::errors::map_query_error;
use super::{quote_ident, PostgresBackend, MAINTENANCE_CONNECT_TIMEOUT};
use crate::db::rename::{self, NewDatabaseName};
use crate::db::types::DbError;

impl PostgresBackend {
    /// Osobne polaczenie do bazy innej niz `except` (PG nie pozwala usunac bazy,
    /// do ktorej jest sie podlaczonym).
    async fn maintenance_client(&self, except: &str) -> Result<Client, DbError> {
        let mut last_err = None;
        for db in ["postgres", "template1"] {
            if db == except {
                continue;
            }
            let mut config = self.base_config.clone();
            config.dbname(db);
            // Bez connect_timeout niedostepny host wieszalby DROP (i dialog) na czas TCP
            if config.get_connect_timeout().is_none() {
                config.connect_timeout(MAINTENANCE_CONNECT_TIMEOUT);
            }
            match config.connect(self.tls.clone()).await {
                Ok((client, connection)) => {
                    tokio::spawn(async move {
                        if let Err(e) = connection.await {
                            log::warn!("PG maintenance connection closed: {}", e);
                        }
                    });
                    return Ok(client);
                }
                Err(e) => last_err = Some(map_query_error(e)),
            }
        }
        Err(last_err.unwrap_or_else(|| DbError::from("No maintenance database available".to_string())))
    }

    pub(super) async fn drop_db(&self, database: &str, force: bool) -> Result<(), DbError> {
        let default_db = self.default_database().map(str::to_string);

        // Wlasne polaczenia metadanych do tej bazy blokowalyby DROP
        self.close_db_pool(database).await;
        if default_db.as_deref() == Some(database) {
            self.pool.retain(|_, _| false);
        }

        let result = self.drop_with_maintenance_client(database, force).await;

        // Sesje kart w usunietej bazie sa juz martwe (WITH (FORCE) / pg_terminate_backend).
        // Dopiero po sukcesie - nieudany DROP nie moze wycofac transakcji otwartych w kartach.
        if result.is_ok() {
            self.sessions.lock().await.retain(|_, s| {
                s.database.as_deref().or(default_db.as_deref()) != Some(database)
            });
        }
        result
    }

    async fn drop_with_maintenance_client(&self, database: &str, force: bool) -> Result<(), DbError> {
        let client = self.maintenance_client(database).await?;
        let quoted = quote_ident(database);

        if !force {
            return client
                .batch_execute(&format!("DROP DATABASE {}", quoted))
                .await
                .map_err(map_query_error);
        }

        let version: i32 = client
            .query_one("SELECT current_setting('server_version_num')::int", &[])
            .await
            .map_err(map_query_error)?
            .get(0);
        if version >= 130000 {
            client
                .batch_execute(&format!("DROP DATABASE {} WITH (FORCE)", quoted))
                .await
                .map_err(map_query_error)
        } else {
            // < 13: bez WITH (FORCE) - konczymy backendy recznie i od razu DROP
            client
                .execute(
                    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity \
                     WHERE datname = $1 AND pid <> pg_backend_pid()",
                    &[&database],
                )
                .await
                .map_err(map_query_error)?;
            client
                .batch_execute(&format!("DROP DATABASE {}", quoted))
                .await
                .map_err(map_query_error)
        }
    }

    pub(super) async fn rename_db(&self, database: &str, new_name: &NewDatabaseName) -> Result<(), DbError> {
        // Pula glowna (metadane, nowe sesje kart) laczy sie z baza domyslna polaczenia -
        // po zmianie jej nazwy polaczenie przestaloby dzialac
        if self.default_database() == Some(database) {
            return Err(rename::default_database_error(database));
        }
        let client = self.maintenance_client(database).await?;
        let sql = format!(
            "ALTER DATABASE {} RENAME TO {}",
            quote_ident(database),
            quote_ident(new_name.as_str())
        );
        // Wlasne polaczenia metadanych do tej bazy blokowalyby ALTER DATABASE. Zwalniane
        // tuz przed nim (po laczeniu). Wypozyczone polaczenie zamknietej puli konczy sie po
        // zwrocie - serwer czeka na takie do 5 s. Gdy rownolegle zapytanie drzewa zdazylo
        // otworzyc nowa pule, jest zamykana i proba powtarzana raz.
        self.close_db_pool(database).await;
        let mut result = client.batch_execute(&sql).await;
        if matches!(&result, Err(e) if e.code() == Some(&SqlState::OBJECT_IN_USE))
            && self.close_db_pool(database).await
        {
            result = client.batch_execute(&sql).await;
        }
        match result {
            Ok(()) => Ok(()),
            Err(e) if e.code() == Some(&SqlState::OBJECT_IN_USE) => {
                let own_tabs = self
                    .sessions
                    .lock()
                    .await
                    .values()
                    .filter(|s| !s.client.is_closed() && s.database.as_deref() == Some(database))
                    .count();
                Err(rename::database_in_use(map_query_error(e), Some(own_tabs)))
            }
            Err(e) => Err(map_query_error(e)),
        }
    }
}
