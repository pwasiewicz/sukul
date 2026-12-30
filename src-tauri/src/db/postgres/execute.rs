//! Wykonanie skryptu na sesji karty: instrukcja po instrukcji, wiersze strumieniowo.

use futures_util::{pin_mut, TryStreamExt};
use std::time::Instant;
use tokio_postgres::types::{ToSql, Type};

use super::errors::{map_pool_error, map_query_error, pg_message};
use super::statements::{error_line, returns_no_rows, split_sql_statements};
use super::values::{pg_type_to_string, pg_value_to_json, RawPgBytes};
use super::PostgresBackend;
use crate::db::progress::RowSink;
use crate::db::types::*;

impl PostgresBackend {
    pub(super) async fn run_script(
        &self,
        query_id: &str,
        sql: &str,
        database: Option<&str>,
        sink: &RowSink<'_>,
    ) -> Result<MultiQueryResult, DbError> {
        let session = self.session_for(query_id, database).await?;
        let _exec = session.exec_lock.lock().await;
        let client = &session.client;

        self.running
            .lock()
            .await
            .insert(query_id.to_string(), client.cancel_token());

        let start = Instant::now();
        // NOTICE sprzed tego uruchomienia (np. z poprzedniego, przerwanego) nie naleza do niego
        session.drain_notices();

        let mut results: Vec<QueryResult> = Vec::new();
        let mut messages: Vec<QueryMessage> = Vec::new();
        // Linia (od 1) w `sql`, na ktorej zaczyna sie biezaca instrukcja — dla NOTICE i bledow
        let mut stmt_line = 1u32;
        let mut stmt_text = "";
        // Przyrostowo: instrukcje ida po kolei, wiec liczymy tylko '\n' od poprzedniej. Skan od
        // poczatku skryptu dla kazdej instrukcji byl O(n^2) — plik z 50k INSERT-ow liczylby minutami
        let mut counted_to = 0usize;

        let result: Result<(), tokio_postgres::Error> = async {
            let statements = split_sql_statements(sql);
            log::info!(
                "PG execute_query: split into {} statement(s)",
                statements.len()
            );

            for stmt_sql in &statements {
                let trimmed = stmt_sql.trim();
                if trimmed.is_empty() {
                    continue;
                }
                // Wycinki `sql` (split nie kopiuje) — offset z roznicy wskaznikow
                let offset = trimmed.as_ptr() as usize - sql.as_ptr() as usize;
                stmt_line += line_at_offset(&sql[counted_to..offset], usize::MAX) - 1;
                counted_to = offset;
                stmt_text = trimmed;

                if returns_no_rows(trimmed) {
                    let stream = client
                        .query_typed_raw(trimmed, std::iter::empty::<(&(dyn ToSql + Sync), Type)>())
                        .await?;
                    pin_mut!(stream);
                    // Do CommandComplete (liczba wierszy) i ReadyForQuery
                    while stream.try_next().await?.is_some() {}
                    let affected = stream.rows_affected().unwrap_or(0);
                    session.push_command_result(trimmed, affected, stmt_line, &mut messages, &mut results);
                    continue;
                }

                let stmt = client.prepare(trimmed).await?;

                let columns: Vec<ColumnMeta> = stmt
                    .columns()
                    .iter()
                    .map(|col| ColumnMeta {
                        name: col.name().to_string(),
                        data_type: pg_type_to_string(col.type_()),
                    })
                    .collect();

                if columns.is_empty() {
                    // DML statement (INSERT/UPDATE/DELETE/CREATE/etc.)
                    let affected = client.execute(&stmt, &[]).await?;
                    session.push_command_result(trimmed, affected, stmt_line, &mut messages, &mut results);
                } else {
                    // Strumieniowo: w pamieci trzymamy najwyzej limit wierszy (`RowSink`).
                    // Po przekroczeniu limitu stream jest porzucany, a tokio-postgres
                    // odrzuca reszte odpowiedzi serwera.
                    let stream = client
                        .query_raw(&stmt, std::iter::empty::<&(dyn ToSql + Sync)>())
                        .await?;
                    pin_mut!(stream);

                    let mut result_rows: Vec<Vec<serde_json::Value>> = Vec::new();
                    let mut truncated = false;
                    while let Some(row) = stream.try_next().await? {
                        let kept = sink.accept(&mut result_rows, &mut truncated, || {
                            stmt.columns()
                                .iter()
                                .enumerate()
                                .map(|(i, col)| pg_value_to_json(&row, i, col.type_()))
                                .collect()
                        });
                        if !kept {
                            break;
                        }
                    }

                    session.take_notices(&mut messages, stmt_line);
                    let n = result_rows.len();
                    messages.push(QueryMessage::rows(
                        format!(
                            "({} row{} returned{})",
                            n,
                            if n == 1 { "" } else { "s" },
                            if truncated { ", truncated to row limit" } else { "" }
                        ),
                        Some(stmt_line),
                    ));
                    results.push(QueryResult {
                        columns,
                        row_count: n,
                        rows: result_rows,
                        execution_time_ms: 0,
                        truncated,
                    });
                }
            }
            Ok(())
        }
        .await;

        self.running.lock().await.remove(query_id);
        session.take_notices(&mut messages, stmt_line);

        // Blad serwera konczy skrypt, ale wyniki poprzednich instrukcji zostaja (jak w psql/SSMS).
        // Bez DbError (zerwane polaczenie itp.) — zwykly Err.
        let error = match result {
            Ok(()) => None,
            Err(e) => match e.as_db_error() {
                Some(db) => {
                    let position = match db.position() {
                        Some(tokio_postgres::error::ErrorPosition::Original(p)) => Some(*p),
                        _ => None,
                    };
                    let line = error_line(position, stmt_text, stmt_line);
                    messages.push(pg_message(db, MessageKind::Error, Some(line)));
                    Some(map_query_error(e))
                }
                None => return Err(map_query_error(e)),
            },
        };

        // Po bledzie albo porzuconym strumieniu ReadyForQuery mogl jeszcze nie dojsc
        let unsynced = error.is_some() || results.last().is_some_and(|r| r.truncated);
        let transaction = session.tx_status(unsynced).await;

        Ok(MultiQueryResult {
            results,
            total_execution_time_ms: start.elapsed().as_millis() as u64,
            messages,
            error,
            transaction,
        })
    }

    pub(super) async fn cancel_running(&self, query_id: &str) -> Result<(), DbError> {
        let token = self.running.lock().await.get(query_id).cloned();
        let token = token.ok_or_else(|| {
            DbError::from(format!(
                "No running PostgreSQL query to cancel for query_id '{}'",
                query_id
            ))
        })?;

        token
            .cancel_query(self.tls.clone())
            .await
            .map_err(map_query_error)
    }

    pub(super) async fn explain(
        &self,
        sql: &str,
        database: Option<&str>,
    ) -> Result<ExplainResult, DbError> {
        let client = match database {
            Some(db) => self.client_for_db(db).await?,
            None => self.pool.get().await.map_err(map_pool_error)?,
        };

        let start = Instant::now();
        let explain_sql = format!("EXPLAIN (FORMAT JSON) {}", sql);
        // Protokol rozszerzony (Parse) przyjmuje jedna instrukcje. Simple query wykonaloby
        // naprawde wszystko po pierwszym `;`
        let rows = client.query(&explain_sql, &[]).await.map_err(map_query_error)?;
        let execution_time_ms = start.elapsed().as_millis() as u64;

        // Tekst planu wprost z bajtow (json): bez parsowania i limitu zagniezdzenia serde
        let plan_parts: Vec<String> = rows
            .iter()
            .filter_map(|r| r.try_get::<_, Option<RawPgBytes>>(0).ok().flatten())
            .map(|raw| String::from_utf8_lossy(raw.0).into_owned())
            .collect();
        let plan = if plan_parts.is_empty() { "[]".to_string() } else { plan_parts.join("\n") };

        Ok(ExplainResult {
            plan,
            execution_time_ms,
        })
    }
}
