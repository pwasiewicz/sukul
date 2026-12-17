//! Wezel tabeli/widoku w drzewie (PostgreSQL): kolumny, klucze, ograniczenia, indeksy
//! i triggery. Definicje z pg_get_constraintdef/pg_get_indexdef/pg_get_triggerdef.
//!
//! Dwa zapytania wyslane razem (pipelining tokio-postgres) - przez tunel jedna runda.

use futures_util::future::try_join;

use super::{map_query_error, quote_ident, PostgresBackend};
use crate::db::types::{DbError, TableChild, TableChildKind, TableDetails, TreeColumn};

/// Obiekty podrzedne jednym zapytaniem: wspolny ksztalt wierszy dla ograniczen,
/// indeksow i triggerow.
const CHILDREN_SQL: &str = "\
WITH rel AS (
    SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1 AND c.relname = $2
)
SELECT con.contype::text, con.conname::text, pg_get_constraintdef(con.oid, true),
       ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(num, ord)
             JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.num ORDER BY k.ord),
       CASE WHEN con.contype = 'f' THEN con.confrelid::regclass::text END,
       false, NULL::text, 0
FROM pg_constraint con
WHERE con.conrelid = (SELECT oid FROM rel) AND con.contype IN ('p', 'u', 'f', 'c', 'x')
UNION ALL
SELECT 'i', ic.relname::text, pg_get_indexdef(i.indexrelid), ARRAY[]::text[],
       (SELECT x.conname::text FROM pg_constraint x
        WHERE x.conindid = i.indexrelid AND x.conrelid = i.indrelid AND x.contype IN ('p', 'u', 'x')),
       NOT i.indisvalid,
       CASE WHEN i.indisprimary THEN 'primary' WHEN i.indisunique THEN 'unique' END, 0
FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
WHERE i.indrelid = (SELECT oid FROM rel)
UNION ALL
SELECT 't', t.tgname::text, pg_get_triggerdef(t.oid, true), ARRAY[]::text[],
       pg_get_functiondef(t.tgfoid), t.tgenabled = 'D', NULL, t.tgtype::int
FROM pg_trigger t
WHERE t.tgrelid = (SELECT oid FROM rel) AND NOT t.tgisinternal
ORDER BY 1, 2";

struct Row {
    kind: String,
    name: String,
    def: String,
    columns: Vec<String>,
    /// fk: tabela docelowa; indeks: ograniczenie, ktore go tworzy; trigger: funkcja
    extra: Option<String>,
    disabled: bool,
    /// indeks: primary | unique
    flag: Option<String>,
    tgtype: i32,
}

/// Opis triggera z `pg_trigger.tgtype`: "BEFORE INSERT, UPDATE" (+ ", statement").
fn trigger_events(tgtype: i32) -> String {
    let timing = if tgtype & 64 != 0 {
        "INSTEAD OF"
    } else if tgtype & 2 != 0 {
        "BEFORE"
    } else {
        "AFTER"
    };
    let events: Vec<&str> = [(4, "INSERT"), (16, "UPDATE"), (8, "DELETE"), (32, "TRUNCATE")]
        .iter()
        .filter(|(bit, _)| tgtype & bit != 0)
        .map(|(_, e)| *e)
        .collect();
    let mut out = format!("{timing} {}", events.join(", "));
    if tgtype & 1 == 0 {
        out.push_str(", statement");
    }
    out
}

/// "CREATE UNIQUE INDEX x ON t USING btree (a, b)" -> "btree (a, b)".
fn index_method(def: &str) -> &str {
    def.find(" USING ").map_or(def, |i| &def[i + 7..])
}

fn build(schema: &str, table: &str, rows: Vec<Row>) -> TableDetails {
    let qtable = format!("{}.{}", quote_ident(schema), quote_ident(table));
    let add_constraint = |name: &str, def: &str| format!("ALTER TABLE {qtable} ADD CONSTRAINT {} {def};", quote_ident(name));
    let drop_constraint = |name: &str| format!("ALTER TABLE {qtable} DROP CONSTRAINT {};", quote_ident(name));

    let mut details = TableDetails {
        columns: Vec::new(),
        keys: Vec::new(),
        constraints: Vec::new(),
        indexes: Vec::new(),
        triggers: Vec::new(),
        batch_separator: "\n\n".into(),
    };

    for r in &rows {
        let constraint = |kind: TableChildKind, detail: String| TableChild {
            name: r.name.clone(),
            kind,
            detail,
            disabled: false,
            create_sql: Some(add_constraint(&r.name, &r.def)),
            drop_sql: drop_constraint(&r.name),
        };
        match r.kind.as_str() {
            "p" => details.keys.push(constraint(TableChildKind::Pk, r.columns.join(", "))),
            "u" => details.keys.push(constraint(TableChildKind::Unique, r.columns.join(", "))),
            "f" => details.keys.push(constraint(
                TableChildKind::Fk,
                format!("{} → {}", r.columns.join(", "), r.extra.as_deref().unwrap_or("?")),
            )),
            "c" => details
                .constraints
                .push(constraint(TableChildKind::Check, r.def.strip_prefix("CHECK ").unwrap_or(&r.def).to_string())),
            "x" => details
                .constraints
                .push(constraint(TableChildKind::Exclude, r.def.strip_prefix("EXCLUDE ").unwrap_or(&r.def).to_string())),
            "i" => {
                let mut detail = String::new();
                match r.flag.as_deref() {
                    Some("primary") => detail.push_str("PK, "),
                    Some("unique") => detail.push_str("unique, "),
                    _ => {}
                }
                detail.push_str(index_method(&r.def));
                // Indeks ograniczenia (PK/UNIQUE/EXCLUDE) tworzy i usuwa sie przez ALTER TABLE
                let owner = r
                    .extra
                    .as_ref()
                    .and_then(|c| rows.iter().find(|x| x.kind != "i" && x.kind != "t" && &x.name == c));
                let (create_sql, drop_sql) = match owner {
                    Some(c) => (add_constraint(&c.name, &c.def), drop_constraint(&c.name)),
                    None => (
                        format!("{};", r.def),
                        format!("DROP INDEX {}.{};", quote_ident(schema), quote_ident(&r.name)),
                    ),
                };
                details.indexes.push(TableChild {
                    name: r.name.clone(),
                    kind: TableChildKind::Index,
                    detail,
                    disabled: r.disabled,
                    create_sql: Some(create_sql),
                    drop_sql,
                });
            }
            "t" => {
                // Cialo triggera jest w funkcji - skrypt tworzy oba
                let create_sql = match &r.extra {
                    Some(func) => format!("{};\n\n{};", func.trim_end().trim_end_matches(';'), r.def),
                    None => format!("{};", r.def),
                };
                details.triggers.push(TableChild {
                    name: r.name.clone(),
                    kind: TableChildKind::Trigger,
                    detail: trigger_events(r.tgtype),
                    disabled: r.disabled,
                    create_sql: Some(create_sql),
                    drop_sql: format!("DROP TRIGGER {} ON {qtable};", quote_ident(&r.name)),
                });
            }
            _ => {}
        }
    }
    details
}

impl PostgresBackend {
    pub(super) async fn table_details(&self, database: &str, schema: &str, table: &str) -> Result<TableDetails, DbError> {
        let client = self.client_for_db(database).await?;
        // attidentity (10+) i attgenerated (12+) tylko gdy serwer je ma
        let version = self.server_version(&client).await?;
        let identity = if version >= 100_000 { "a.attidentity <> ''" } else { "false" };
        let generated = if version >= 120_000 { "a.attgenerated <> ''" } else { "false" };
        let columns_sql = format!(
            "SELECT a.attname::text, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull, \
                    EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = a.attrelid AND k.contype = 'p' \
                            AND a.attnum = ANY (k.conkey)), \
                    EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = a.attrelid AND k.contype = 'f' \
                            AND a.attnum = ANY (k.conkey)), \
                    {identity} OR {generated} \
                        OR COALESCE(pg_get_expr(d.adbin, d.adrelid) LIKE 'nextval(%', false) \
             FROM pg_attribute a \
             LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum \
             WHERE a.attrelid = (SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
                                 WHERE n.nspname = $1 AND c.relname = $2) \
               AND a.attnum > 0 AND NOT a.attisdropped \
             ORDER BY a.attnum"
        );
        let (col_rows, child_rows) = try_join(
            client.query(columns_sql.as_str(), &[&schema, &table]),
            client.query(CHILDREN_SQL, &[&schema, &table]),
        )
        .await
        .map_err(map_query_error)?;

        if col_rows.is_empty() {
            return Err(DbError::from(format!("{}.{} not found", quote_ident(schema), quote_ident(table))));
        }

        let rows = child_rows
            .iter()
            .map(|r| Row {
                kind: r.get(0),
                name: r.get(1),
                def: r.get::<_, Option<String>>(2).unwrap_or_default(),
                columns: r.get(3),
                extra: r.get(4),
                disabled: r.get(5),
                flag: r.get(6),
                tgtype: r.get(7),
            })
            .collect();
        let mut details = build(schema, table, rows);
        details.columns = col_rows
            .iter()
            .map(|r| TreeColumn {
                name: r.get(0),
                data_type: r.get(1),
                is_nullable: r.get(2),
                is_primary_key: r.get(3),
                is_foreign_key: r.get(4),
                is_generated: r.get(5),
            })
            .collect();
        Ok(details)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(kind: &str, name: &str, def: &str, extra: Option<&str>) -> Row {
        Row {
            kind: kind.into(),
            name: name.into(),
            def: def.into(),
            columns: vec!["id".into()],
            extra: extra.map(str::to_string),
            disabled: false,
            flag: None,
            tgtype: 0,
        }
    }

    #[test]
    fn trigger_event_labels() {
        // ROW | BEFORE | INSERT | UPDATE
        assert_eq!(trigger_events(1 | 2 | 4 | 16), "BEFORE INSERT, UPDATE");
        assert_eq!(trigger_events(8), "AFTER DELETE, statement");
        assert_eq!(trigger_events(1 | 64 | 4), "INSTEAD OF INSERT");
    }

    #[test]
    fn constraint_index_is_scripted_as_constraint() {
        let mut idx = row("i", "t_pkey", "CREATE UNIQUE INDEX t_pkey ON public.t USING btree (id)", Some("t_pkey"));
        idx.flag = Some("primary".into());
        let rows = vec![row("p", "t_pkey", "PRIMARY KEY (id)", None), idx, row("i", "ix", "CREATE INDEX ix ON public.t USING btree (id)", None)];
        let d = build("public", "t", rows);
        assert_eq!(d.keys[0].kind, TableChildKind::Pk);
        assert_eq!(d.indexes[0].detail, "PK, btree (id)");
        assert_eq!(d.indexes[0].create_sql.as_deref(), Some("ALTER TABLE \"public\".\"t\" ADD CONSTRAINT \"t_pkey\" PRIMARY KEY (id);"));
        assert_eq!(d.indexes[0].drop_sql, "ALTER TABLE \"public\".\"t\" DROP CONSTRAINT \"t_pkey\";");
        assert_eq!(d.indexes[1].drop_sql, "DROP INDEX \"public\".\"ix\";");
        assert_eq!(d.indexes[1].create_sql.as_deref(), Some("CREATE INDEX ix ON public.t USING btree (id);"));
    }
}
