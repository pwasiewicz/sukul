//! Wezel tabeli/widoku w drzewie (MySQL/MariaDB): kolumny, klucze, CHECK, indeksy
//! i triggery z INFORMATION_SCHEMA, ze skryptami CREATE/DROP.
//!
//! Trigger bez DELIMITER: serwer sam parsuje BEGIN ... END, a edytor nie dzieli
//! instrukcji wewnatrz BEGIN ... END.

use mysql_async::prelude::*;
use mysql_async::Row;

use super::{map_mysql_error, quote_ident, MysqlBackend};
use crate::db::types::{DbError, TableChild, TableChildKind, TableDetails, TreeColumn};

// get_opt zamiast get: get panikuje, gdy wartosci nie da sie skonwertowac
fn opt(r: &Row, i: usize) -> Option<String> {
    r.get_opt::<Option<String>, _>(i).and_then(Result::ok).flatten()
}

fn s(r: &Row, i: usize) -> String {
    opt(r, i).unwrap_or_default()
}

fn opt_num(r: &Row, i: usize) -> Option<i64> {
    r.get_opt::<Option<i64>, _>(i).and_then(Result::ok).flatten()
}

fn num(r: &Row, i: usize) -> i64 {
    opt_num(r, i).unwrap_or(0)
}

/// Kolejne grupy wierszy o tej samej nazwie (kolumna 0), w kolejnosci wyniku.
fn groups(rows: &[Row]) -> Vec<(String, Vec<&Row>)> {
    let mut out: Vec<(String, Vec<&Row>)> = Vec::new();
    for r in rows {
        let k = s(r, 0);
        match out.last_mut() {
            Some((last, items)) if *last == k => items.push(r),
            _ => out.push((k, vec![r])),
        }
    }
    out
}

fn quoted(names: &[String]) -> String {
    names.iter().map(|n| quote_ident(n)).collect::<Vec<_>>().join(", ")
}

/// ON DELETE/UPDATE tylko gdy rozni sie od domyslnego (NO ACTION = RESTRICT).
fn rule(kind: &str, value: &str) -> String {
    match value {
        "CASCADE" | "SET NULL" | "SET DEFAULT" => format!(" ON {kind} {value}"),
        _ => String::new(),
    }
}

/// Wiersze: name, type, col, ref_schema, ref_table, ref_col, update_rule, delete_rule.
fn build_keys(qtable: &str, rows: &[Row]) -> Vec<TableChild> {
    groups(rows)
        .into_iter()
        .map(|(name, rows)| {
            let first = rows[0];
            let cols: Vec<String> = rows.iter().map(|r| s(r, 2)).collect();
            let qname = quote_ident(&name);
            match s(first, 1).as_str() {
                "PRIMARY KEY" => TableChild {
                    name,
                    kind: TableChildKind::Pk,
                    detail: cols.join(", "),
                    disabled: false,
                    create_sql: Some(format!("ALTER TABLE {qtable} ADD PRIMARY KEY ({});", quoted(&cols))),
                    drop_sql: format!("ALTER TABLE {qtable} DROP PRIMARY KEY;"),
                },
                "UNIQUE" => TableChild {
                    name,
                    kind: TableChildKind::Unique,
                    detail: cols.join(", "),
                    disabled: false,
                    create_sql: Some(format!("ALTER TABLE {qtable} ADD CONSTRAINT {qname} UNIQUE ({});", quoted(&cols))),
                    drop_sql: format!("ALTER TABLE {qtable} DROP INDEX {qname};"),
                },
                _ => {
                    let ref_schema = s(first, 3);
                    let ref_table = s(first, 4);
                    let ref_cols: Vec<String> = rows.iter().map(|r| s(r, 5)).collect();
                    TableChild {
                        create_sql: Some(format!(
                            "ALTER TABLE {qtable} ADD CONSTRAINT {qname} FOREIGN KEY ({}) REFERENCES {}.{} ({}){}{};",
                            quoted(&cols),
                            quote_ident(&ref_schema),
                            quote_ident(&ref_table),
                            quoted(&ref_cols),
                            rule("DELETE", &s(first, 7)),
                            rule("UPDATE", &s(first, 6)),
                        )),
                        drop_sql: format!("ALTER TABLE {qtable} DROP FOREIGN KEY {qname};"),
                        name,
                        kind: TableChildKind::Fk,
                        detail: format!("{} → {ref_schema}.{ref_table}", cols.join(", ")),
                        disabled: false,
                    }
                }
            }
        })
        .collect()
}

/// Wiersze: name, non_unique, column (NULL = wyrazenie), sub_part, index_type, collation.
fn build_indexes(qtable: &str, rows: &[Row]) -> Vec<TableChild> {
    groups(rows)
        .into_iter()
        .map(|(name, rows)| {
            let first = rows[0];
            let is_primary = name == "PRIMARY";
            let unique = num(first, 1) == 0;
            let index_type = s(first, 4);
            let qname = quote_ident(&name);
            let functional = rows.iter().any(|r| opt(r, 2).is_none());

            let mut labels = Vec::new();
            let mut parts = Vec::new();
            for r in &rows {
                let col = opt(r, 2);
                let sub = opt_num(r, 3);
                let desc = opt(r, 5).as_deref() == Some("D");
                let label = col.clone().unwrap_or_else(|| "(expression)".into());
                let sub_label = sub.map(|n| format!("({n})")).unwrap_or_default();
                let dir = if desc { " DESC" } else { "" };
                labels.push(format!("{label}{sub_label}{dir}"));
                if let Some(c) = col {
                    parts.push(format!("{}{sub_label}{dir}", quote_ident(&c)));
                }
            }

            let mut detail = String::new();
            if is_primary {
                detail.push_str("PK, ");
            } else if unique {
                detail.push_str("unique, ");
            }
            detail.push_str(&format!("{} ({})", index_type.to_lowercase(), labels.join(", ")));

            let (create_sql, drop_sql) = if is_primary {
                (
                    Some(format!("ALTER TABLE {qtable} ADD PRIMARY KEY ({});", parts.join(", "))),
                    format!("ALTER TABLE {qtable} DROP PRIMARY KEY;"),
                )
            } else {
                // Indeks na wyrazeniu: INFORMATION_SCHEMA.STATISTICS.EXPRESSION jest tylko od 8.0.13
                let create = (!functional).then(|| {
                    let prefix = match index_type.as_str() {
                        "FULLTEXT" => "FULLTEXT ",
                        "SPATIAL" => "SPATIAL ",
                        _ if unique => "UNIQUE ",
                        _ => "",
                    };
                    let using = if index_type == "HASH" { " USING HASH" } else { "" };
                    format!("CREATE {prefix}INDEX {qname} ON {qtable} ({}){using};", parts.join(", "))
                });
                (create, format!("DROP INDEX {qname} ON {qtable};"))
            };
            TableChild { name, kind: TableChildKind::Index, detail, disabled: false, create_sql, drop_sql }
        })
        .collect()
}

/// Wiersze: name, timing, event, statement.
fn build_triggers(schema: &str, qtable: &str, rows: &[Row]) -> Vec<TableChild> {
    rows.iter()
        .map(|r| {
            let name = s(r, 0);
            let timing = s(r, 1);
            let event = s(r, 2);
            let body = s(r, 3);
            TableChild {
                create_sql: Some(format!(
                    "CREATE TRIGGER {} {timing} {event} ON {qtable}\nFOR EACH ROW {};",
                    quote_ident(&name),
                    body.trim().trim_end_matches(';')
                )),
                drop_sql: format!("DROP TRIGGER {}.{};", quote_ident(schema), quote_ident(&name)),
                name,
                kind: TableChildKind::Trigger,
                detail: format!("{timing} {event}"),
                disabled: false,
            }
        })
        .collect()
}

impl MysqlBackend {
    pub(super) async fn table_details(&self, schema: &str, table: &str) -> Result<TableDetails, DbError> {
        let mut conn = self.pool.get_conn().await.map_err(map_mysql_error)?;
        let qtable = format!("{}.{}", quote_ident(schema), quote_ident(table));

        let col_rows: Vec<Row> = conn
            .exec(
                "SELECT c.COLUMN_NAME, c.COLUMN_TYPE, c.IS_NULLABLE = 'YES', c.COLUMN_KEY = 'PRI', \
                        c.EXTRA LIKE '%auto_increment%' OR c.EXTRA LIKE '%GENERATED%' \
                 FROM INFORMATION_SCHEMA.COLUMNS c \
                 WHERE c.TABLE_SCHEMA = ? AND c.TABLE_NAME = ? \
                 ORDER BY c.ORDINAL_POSITION",
                (schema, table),
            )
            .await
            .map_err(map_mysql_error)?;
        if col_rows.is_empty() {
            return Err(DbError::from(format!("{qtable} not found")));
        }

        let key_rows: Vec<Row> = conn
            .exec(
                "SELECT tc.CONSTRAINT_NAME, tc.CONSTRAINT_TYPE, k.COLUMN_NAME, \
                        k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME, \
                        rc.UPDATE_RULE, rc.DELETE_RULE \
                 FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc \
                 JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE k \
                   ON k.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND k.CONSTRAINT_NAME = tc.CONSTRAINT_NAME \
                  AND k.TABLE_NAME = tc.TABLE_NAME \
                 LEFT JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS rc \
                   ON rc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND rc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME \
                  AND rc.TABLE_NAME = tc.TABLE_NAME \
                 WHERE tc.TABLE_SCHEMA = ? AND tc.TABLE_NAME = ? \
                   AND tc.CONSTRAINT_TYPE IN ('PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY') \
                 ORDER BY CASE tc.CONSTRAINT_TYPE WHEN 'PRIMARY KEY' THEN 0 WHEN 'UNIQUE' THEN 1 ELSE 2 END, \
                          tc.CONSTRAINT_NAME, k.ORDINAL_POSITION",
                (schema, table),
            )
            .await
            .map_err(map_mysql_error)?;

        // Flaga FK z pobranych kluczy - skorelowany EXISTS po KEY_COLUMN_USAGE na 5.7
        // otwiera pliki tabel dla kazdej kolumny
        let fk_columns: std::collections::HashSet<String> = key_rows
            .iter()
            .filter(|r| s(r, 1) == "FOREIGN KEY")
            .map(|r| s(r, 2))
            .collect();
        let columns = col_rows
            .iter()
            .map(|r| TreeColumn {
                name: s(r, 0),
                data_type: s(r, 1),
                is_nullable: num(r, 2) != 0,
                is_primary_key: num(r, 3) != 0,
                is_foreign_key: fk_columns.contains(s(r, 0).as_str()),
                is_generated: num(r, 4) != 0,
            })
            .collect();

        // CHECK_CONSTRAINTS jest od MySQL 8.0.16 / MariaDB 10.2 - na starszych brak = pusto
        let check_rows: Vec<Row> = conn
            .exec(
                "SELECT tc.CONSTRAINT_NAME, cc.CHECK_CLAUSE \
                 FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc \
                 JOIN INFORMATION_SCHEMA.CHECK_CONSTRAINTS cc \
                   ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME \
                 WHERE tc.TABLE_SCHEMA = ? AND tc.TABLE_NAME = ? AND tc.CONSTRAINT_TYPE = 'CHECK' \
                 ORDER BY tc.CONSTRAINT_NAME",
                (schema, table),
            )
            .await
            .unwrap_or_default();

        let index_rows: Vec<Row> = conn
            .exec(
                "SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, SUB_PART, INDEX_TYPE, COLLATION \
                 FROM INFORMATION_SCHEMA.STATISTICS \
                 WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? \
                 ORDER BY INDEX_NAME <> 'PRIMARY', INDEX_NAME, SEQ_IN_INDEX",
                (schema, table),
            )
            .await
            .map_err(map_mysql_error)?;

        let trigger_rows: Vec<Row> = conn
            .exec(
                "SELECT TRIGGER_NAME, ACTION_TIMING, EVENT_MANIPULATION, ACTION_STATEMENT \
                 FROM INFORMATION_SCHEMA.TRIGGERS \
                 WHERE EVENT_OBJECT_SCHEMA = ? AND EVENT_OBJECT_TABLE = ? \
                 ORDER BY ACTION_TIMING DESC, EVENT_MANIPULATION, ACTION_ORDER, TRIGGER_NAME",
                (schema, table),
            )
            .await
            .map_err(map_mysql_error)?;

        // MariaDB: nazwy CHECK sa unikalne tylko w tabeli - zlaczenie po nazwie moze zdublowac
        let mut seen = std::collections::HashSet::new();
        let constraints = check_rows
            .iter()
            .filter(|r| seen.insert(s(r, 0)))
            .map(|r| {
                let name = s(r, 0);
                let clause = s(r, 1);
                let qname = quote_ident(&name);
                TableChild {
                    create_sql: Some(format!("ALTER TABLE {qtable} ADD CONSTRAINT {qname} CHECK ({clause});")),
                    drop_sql: format!("ALTER TABLE {qtable} DROP CONSTRAINT {qname};"),
                    name,
                    kind: TableChildKind::Check,
                    detail: clause,
                    disabled: false,
                }
            })
            .collect();

        Ok(TableDetails {
            columns,
            keys: build_keys(&qtable, &key_rows),
            constraints,
            indexes: build_indexes(&qtable, &index_rows),
            triggers: build_triggers(schema, &qtable, &trigger_rows),
            batch_separator: "\n\n".into(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn referential_rules() {
        assert_eq!(rule("DELETE", "CASCADE"), " ON DELETE CASCADE");
        assert_eq!(rule("UPDATE", "NO ACTION"), "");
        assert_eq!(rule("UPDATE", "RESTRICT"), "");
    }
}
