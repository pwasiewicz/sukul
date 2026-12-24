//! Wezel tabeli/widoku w drzewie (MySQL/MariaDB): kolumny, klucze, CHECK, indeksy
//! i triggery z INFORMATION_SCHEMA, ze skryptami CREATE/DROP.
//!
//! Wszystkie zapytania jednym wsadem (multi-statement) - przez tunel jedna runda.
//! Nazwy ida jako literaly hex (`_utf8mb4 X'..'`): bez parametrow w wsadzie tekstowym,
//! niezaleznie od NO_BACKSLASH_ESCAPES i bez konfliktu kolacji (literal = coercible).
//!
//! Trigger bez DELIMITER: serwer sam parsuje BEGIN ... END, a edytor nie dzieli
//! instrukcji wewnatrz BEGIN ... END.

use mysql_async::prelude::*;
use mysql_async::Row;

use super::{map_mysql_error, quote_ident, MysqlBackend};
use crate::db::types::{ChildScript, DbError, TableChild, TableChildKind, TableDetails, TreeColumn};

// get_opt zamiast get: get panikuje, gdy wartosci nie da sie skonwertowac
pub(super) fn opt(r: &Row, i: usize) -> Option<String> {
    r.get_opt::<Option<String>, _>(i).and_then(Result::ok).flatten()
}

pub(super) fn s(r: &Row, i: usize) -> String {
    opt(r, i).unwrap_or_default()
}

pub(super) fn opt_num(r: &Row, i: usize) -> Option<i64> {
    r.get_opt::<Option<i64>, _>(i).and_then(Result::ok).flatten()
}

pub(super) fn num(r: &Row, i: usize) -> i64 {
    opt_num(r, i).unwrap_or(0)
}

/// Literal tekstowy z samych cyfr hex - nie da sie z niego wyjsc niezaleznie od sql_mode.
pub(super) fn literal(value: &str) -> String {
    let hex: String = value.bytes().map(|b| format!("{b:02X}")).collect();
    format!("_utf8mb4 X'{hex}'")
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
            let (kind, script, references) = match s(first, 1).as_str() {
                "PRIMARY KEY" => (
                    TableChildKind::Pk,
                    ChildScript {
                        create: Some(format!("ALTER TABLE {qtable} ADD PRIMARY KEY ({});", quoted(&cols))),
                        drop: format!("ALTER TABLE {qtable} DROP PRIMARY KEY;"),
                    },
                    None,
                ),
                "UNIQUE" => (
                    TableChildKind::Unique,
                    ChildScript {
                        create: Some(format!("ALTER TABLE {qtable} ADD CONSTRAINT {qname} UNIQUE ({});", quoted(&cols))),
                        drop: format!("ALTER TABLE {qtable} DROP INDEX {qname};"),
                    },
                    None,
                ),
                _ => {
                    let ref_schema = s(first, 3);
                    let ref_table = s(first, 4);
                    let ref_cols: Vec<String> = rows.iter().map(|r| s(r, 5)).collect();
                    (
                        TableChildKind::Fk,
                        ChildScript {
                            create: Some(format!(
                                "ALTER TABLE {qtable} ADD CONSTRAINT {qname} FOREIGN KEY ({}) REFERENCES {}.{} ({}){}{};",
                                quoted(&cols),
                                quote_ident(&ref_schema),
                                quote_ident(&ref_table),
                                quoted(&ref_cols),
                                rule("DELETE", &s(first, 7)),
                                rule("UPDATE", &s(first, 6)),
                            )),
                            drop: format!("ALTER TABLE {qtable} DROP FOREIGN KEY {qname};"),
                        },
                        Some(format!("{ref_schema}.{ref_table}")),
                    )
                }
            };
            let mut key = TableChild::new(name, kind);
            key.columns = cols;
            key.references = references;
            key.script = script;
            key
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
                let sub = opt_num(r, 3).map(|n| format!("({n})")).unwrap_or_default();
                let dir = if opt(r, 5).as_deref() == Some("D") { " DESC" } else { "" };
                labels.push(format!("{}{sub}{dir}", col.as_deref().unwrap_or("(expression)")));
                if let Some(c) = col {
                    parts.push(format!("{}{sub}{dir}", quote_ident(&c)));
                }
            }

            let script = if is_primary {
                ChildScript {
                    create: Some(format!("ALTER TABLE {qtable} ADD PRIMARY KEY ({});", parts.join(", "))),
                    drop: format!("ALTER TABLE {qtable} DROP PRIMARY KEY;"),
                }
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
                ChildScript { create, drop: format!("DROP INDEX {qname} ON {qtable};") }
            };
            let mut index = TableChild::new(name, TableChildKind::Index);
            index.columns = labels;
            index.index_type = Some(index_type.to_lowercase());
            index.is_primary = is_primary;
            index.is_unique = unique;
            index.script = script;
            index
        })
        .collect()
}

/// Wiersze: name, timing, event, statement (NULL bez definicji).
fn build_triggers(schema: &str, qtable: &str, rows: &[Row]) -> Vec<TableChild> {
    rows.iter()
        .map(|r| {
            let name = s(r, 0);
            let timing = s(r, 1);
            let event = s(r, 2);
            let mut trigger = TableChild::new(name.clone(), TableChildKind::Trigger);
            trigger.script = ChildScript {
                create: opt(r, 3).map(|body| {
                    format!(
                        "CREATE TRIGGER {} {timing} {event} ON {qtable}\nFOR EACH ROW {};",
                        quote_ident(&name),
                        body.trim().trim_end_matches(';')
                    )
                }),
                drop: format!("DROP TRIGGER {}.{};", quote_ident(schema), quote_ident(&name)),
            };
            trigger.timing = Some(timing);
            trigger.events = vec![event];
            trigger
        })
        .collect()
}

fn build_checks(qtable: &str, rows: &[Row]) -> Vec<TableChild> {
    // MariaDB: nazwy CHECK sa unikalne tylko w tabeli - zlaczenie po nazwie moze zdublowac
    let mut seen = std::collections::HashSet::new();
    rows.iter()
        .filter(|r| seen.insert(s(r, 0)))
        .map(|r| {
            let name = s(r, 0);
            let clause = s(r, 1);
            let qname = quote_ident(&name);
            let mut check = TableChild::new(name, TableChildKind::Check);
            check.script = ChildScript {
                create: Some(format!("ALTER TABLE {qtable} ADD CONSTRAINT {qname} CHECK ({clause});")),
                drop: format!("ALTER TABLE {qtable} DROP CONSTRAINT {qname};"),
            };
            check.expression = Some(clause);
            check
        })
        .collect()
}

impl MysqlBackend {
    pub(super) async fn table_details(
        &self,
        schema: &str,
        table: &str,
        with_definitions: bool,
    ) -> Result<TableDetails, DbError> {
        let qtable = format!("{}.{}", quote_ident(schema), quote_ident(table));
        let (sch, tbl) = (literal(schema), literal(table));
        let statement = if with_definitions { "ACTION_STATEMENT" } else { "NULL" };
        // CHECK_CONSTRAINTS (MySQL 8.0.16 / MariaDB 10.2) na koncu: na starszym serwerze
        // blad przerywa wsad, ale wczesniejsze wyniki sa juz odebrane
        let sql = format!(
            "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE = 'YES', COLUMN_KEY = 'PRI', \
                    EXTRA LIKE '%auto_increment%' OR EXTRA LIKE '%GENERATED%' \
             FROM INFORMATION_SCHEMA.COLUMNS \
             WHERE TABLE_SCHEMA = {sch} AND TABLE_NAME = {tbl} \
             ORDER BY ORDINAL_POSITION;
             SELECT tc.CONSTRAINT_NAME, tc.CONSTRAINT_TYPE, k.COLUMN_NAME, \
                    k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME, \
                    rc.UPDATE_RULE, rc.DELETE_RULE \
             FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc \
             JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE k \
               ON k.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND k.CONSTRAINT_NAME = tc.CONSTRAINT_NAME \
              AND k.TABLE_NAME = tc.TABLE_NAME \
             LEFT JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS rc \
               ON rc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND rc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME \
              AND rc.TABLE_NAME = tc.TABLE_NAME \
             WHERE tc.TABLE_SCHEMA = {sch} AND tc.TABLE_NAME = {tbl} \
               AND tc.CONSTRAINT_TYPE IN ('PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY') \
             ORDER BY CASE tc.CONSTRAINT_TYPE WHEN 'PRIMARY KEY' THEN 0 WHEN 'UNIQUE' THEN 1 ELSE 2 END, \
                      tc.CONSTRAINT_NAME, k.ORDINAL_POSITION;
             SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, SUB_PART, INDEX_TYPE, COLLATION \
             FROM INFORMATION_SCHEMA.STATISTICS \
             WHERE TABLE_SCHEMA = {sch} AND TABLE_NAME = {tbl} \
             ORDER BY INDEX_NAME <> 'PRIMARY', INDEX_NAME, SEQ_IN_INDEX;
             SELECT TRIGGER_NAME, ACTION_TIMING, EVENT_MANIPULATION, {statement} \
             FROM INFORMATION_SCHEMA.TRIGGERS \
             WHERE EVENT_OBJECT_SCHEMA = {sch} AND EVENT_OBJECT_TABLE = {tbl} \
             ORDER BY ACTION_TIMING DESC, EVENT_MANIPULATION, ACTION_ORDER, TRIGGER_NAME;
             SELECT tc.CONSTRAINT_NAME, cc.CHECK_CLAUSE \
             FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc \
             JOIN INFORMATION_SCHEMA.CHECK_CONSTRAINTS cc \
               ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME \
             WHERE tc.TABLE_SCHEMA = {sch} AND tc.TABLE_NAME = {tbl} AND tc.CONSTRAINT_TYPE = 'CHECK' \
             ORDER BY tc.CONSTRAINT_NAME"
        );

        let mut conn = self.pool.get_conn().await.map_err(map_mysql_error)?;
        let mut result = conn.query_iter(sql).await.map_err(map_mysql_error)?;
        let col_rows: Vec<Row> = result.collect().await.map_err(map_mysql_error)?;
        let key_rows: Vec<Row> = result.collect().await.map_err(map_mysql_error)?;
        let index_rows: Vec<Row> = result.collect().await.map_err(map_mysql_error)?;
        let trigger_rows: Vec<Row> = result.collect().await.map_err(map_mysql_error)?;
        let check_rows: Vec<Row> = result.collect().await.unwrap_or_default();
        drop(result);

        if col_rows.is_empty() {
            return Err(DbError::from(format!("{qtable} not found")));
        }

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

        Ok(TableDetails {
            columns,
            keys: build_keys(&qtable, &key_rows),
            constraints: build_checks(&qtable, &check_rows),
            indexes: build_indexes(&qtable, &index_rows),
            triggers: build_triggers(schema, &qtable, &trigger_rows),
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

    #[test]
    fn literals_are_hex_only() {
        assert_eq!(literal("a'b\\"), "_utf8mb4 X'6127625C'");
        assert_eq!(literal(""), "_utf8mb4 X''");
        assert_eq!(literal("ż"), "_utf8mb4 X'C5BC'");
    }
}
