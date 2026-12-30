//! Operacje na calej bazie (DROP, RENAME) z polaczenia w `master` i ich skutki dla kart.

use std::sync::atomic::Ordering;

use super::messages::{is_connection_error, map_tiberius_error};
use super::{quote_ident, sql_string, MssqlBackend, MssqlClient};
use crate::db::rename::{self, NewDatabaseName};
use crate::db::types::DbError;

impl MssqlBackend {
    pub(super) async fn drop_db(&self, database: &str, force: bool) -> Result<(), DbError> {
        // Polaczenie metadanych moze stac w tej bazie (Database= w connection stringu)
        *self.meta.lock().await = None;

        let mut client = self.maintenance_client().await?;
        let quoted = quote_ident(database);

        if !force {
            client
                .execute(format!("DROP DATABASE {}", quoted), &[])
                .await
                .map_err(map_tiberius_error)?;
            return Ok(());
        }

        // SPID-y naszych kart w tej bazie - po udanym DROP beda rozlaczone
        let spids = sessions_in_database(&mut client, database).await;

        // Jak SSMS "Close existing connections": SINGLE_USER wycofuje transakcje
        // i rozlacza wszystkich; DROP w tym samym batchu, zanim ktos zajmie jedyne miejsce.
        let result = client
            .execute(
                format!(
                    "ALTER DATABASE {q} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE {q};",
                    q = quoted
                ),
                &[],
            )
            .await;

        if let Err(e) = result {
            // Nie zostawiamy bazy w SINGLE_USER, jesli DROP sie nie udal. Po zerwanym
            // polaczeniu probujemy z nowego (jedyne miejsce zwolnilo sie razem z nim).
            let restore = format!(
                "IF DB_ID({lit}) IS NOT NULL ALTER DATABASE {q} SET MULTI_USER",
                lit = sql_string(database),
                q = quoted
            );
            let mut restored = !is_connection_error(&e)
                && client.execute(restore.as_str(), &[]).await.is_ok();
            if !restored {
                if let Ok(mut retry) = self.maintenance_client().await {
                    restored = retry.execute(restore.as_str(), &[]).await.is_ok();
                }
            }
            let mut err = map_tiberius_error(e);
            if !restored {
                err.message.push_str(&format!(
                    "\n\nThe database may have been left in SINGLE_USER mode. Restore it with:\nALTER DATABASE {} SET MULTI_USER",
                    quoted
                ));
            }
            return Err(err);
        }

        // Dopiero po sukcesie: nieudany DROP nie moze wycofac transakcji otwartych w kartach
        self.mark_sessions_for_reconnect(&spids).await;
        Ok(())
    }

    pub(super) async fn rename_db(&self, database: &str, new_name: &NewDatabaseName) -> Result<(), DbError> {
        // Polaczenie metadanych zostaje: stoi w bazie domyslnej (inne bazy przez [db].sys.*),
        // a tej nazwy i tak nie zmieniamy (sprawdzenie nizej).

        // Nowe polaczenie startuje w bazie domyslnej (Database= albo domyslna loginu) -
        // po zmianie jej nazwy kolejne polaczenia by nie przeszly. Nazwy porownuje serwer
        // (DB_ID wg kolacji serwera, takze poza ASCII). Sprawdzenie i przejscie do master
        // jednym wsadem - literal zamiast parametru, bo USE w sp_executesql nie przetrwa wsadu.
        let mut client = self.quick_client().await?;
        let is_default: Option<i32> = client
            .simple_query(format!(
                "SELECT CASE WHEN DB_ID() = DB_ID({}) THEN 1 ELSE 0 END; USE [master];",
                sql_string(database)
            ))
            .await
            .map_err(map_tiberius_error)?
            .into_row()
            .await
            .map_err(map_tiberius_error)?
            .and_then(|r| r.get::<i32, _>(0));
        if is_default == Some(1) {
            return Err(rename::default_database_error(database));
        }
        let result = client
            .execute(
                format!(
                    "ALTER DATABASE {} MODIFY NAME = {}",
                    quote_ident(database),
                    quote_ident(new_name.as_str())
                ),
                &[],
            )
            .await;
        match result {
            Ok(_) => Ok(()),
            // 5030: "The database could not be exclusively locked" - ktos jest w tej bazie
            Err(e) if e.code() == Some(5030) => {
                let own_tabs = self.own_sessions_in_database(&mut client, database).await;
                Err(rename::database_in_use(map_tiberius_error(e), own_tabs))
            }
            Err(e) => Err(map_tiberius_error(e)),
        }
    }

    /// Po operacji, ktora rozlaczyla wszystkich w bazie (SINGLE_USER): karty, ktorych
    /// SPID byl na liscie, polacza sie od nowa zamiast zwracac blad zerwanego polaczenia.
    pub(super) async fn mark_sessions_for_reconnect(&self, spids: &[i16]) {
        if spids.is_empty() {
            return;
        }
        for session in self.sessions.lock().await.values() {
            // Zajeta = zapytanie w toku; samo oznaczy needs_reconnect po bledzie polaczenia
            if let Ok(slot) = session.conn.try_lock() {
                if slot.as_ref().and_then(|c| c.spid).is_some_and(|s| spids.contains(&s)) {
                    session.needs_reconnect.store(true, Ordering::Relaxed);
                }
            }
        }
    }

    /// Ile kart tej aplikacji ma sesje w bazie `database`. None = nie wiadomo
    /// (sys.dm_exec_sessions bez VIEW SERVER STATE widzi tylko wlasna sesje).
    async fn own_sessions_in_database(&self, client: &mut MssqlClient, database: &str) -> Option<usize> {
        let in_db = sessions_in_database(client, database).await;
        if in_db.is_empty() {
            return None;
        }
        let mut own: Vec<i16> = Vec::new();
        for session in self.sessions.lock().await.values() {
            // Zajeta = zapytanie w toku; jej SPID jest w running_spids
            if let Ok(slot) = session.conn.try_lock() {
                own.extend(slot.as_ref().and_then(|c| c.spid));
            }
        }
        own.extend(self.running_spids.lock().await.values().map(|r| r.spid));
        own.sort_unstable();
        own.dedup();
        Some(own.iter().filter(|s| in_db.contains(s)).count())
    }
}

/// SPID-y sesji w bazie (sys.dm_exec_sessions wymaga VIEW SERVER STATE - bez tego pusto).
pub(super) async fn sessions_in_database(client: &mut MssqlClient, database: &str) -> Vec<i16> {
    match client
        .query(
            "SELECT CAST(session_id AS smallint) FROM sys.dm_exec_sessions \
             WHERE database_id = DB_ID(@P1)",
            &[&database],
        )
        .await
    {
        Ok(stream) => stream
            .into_first_result()
            .await
            .map(|rows| rows.iter().filter_map(|r| r.get::<i16, _>(0)).collect())
            .unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}
