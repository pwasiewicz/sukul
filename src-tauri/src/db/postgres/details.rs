//! Wezel tabeli/widoku w drzewie (PostgreSQL): kolumny, klucze, ograniczenia, indeksy
//! i triggery. Skrypty z pg_get_constraintdef/pg_get_indexdef/pg_get_triggerdef.
//!
//! Cztery zapytania wyslane razem (pipelining tokio-postgres) - przez tunel jedna runda.

use futures_util::future::try_join4;

use super::{map_query_error, quote_ident, PostgresBackend};
use crate::db::types::{ChildScript, DbError, TableChild, TableChildKind, TableDetails, TreeColumn};

/// Relacja `$1.$2` (schemat, nazwa) - podzapytanie wspolne dla wszystkich zapytan.
const REL: &str = "(SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
                    WHERE n.nspname = $1 AND c.relname = $2)";

struct ConstraintRow {
    contype: String,
    name: String,
    def: String,
    columns: Vec<String>,
    references: Option<String>,
}

struct IndexRow {
    name: String,
    def: String,
    method: String,
    /// Kolumny klucza, potem INCLUDE (podzial wg `key_count`)
    columns: Vec<String>,
    key_count: usize,
    predicate: Option<String>,
    /// Ograniczenie (PK/UNIQUE/EXCLUDE), ktore utworzylo indeks
    constraint: Option<String>,
    invalid: bool,
    is_primary: bool,
    is_unique: bool,
}

struct TriggerRow {
    name: String,
    def: String,
    function_def: Option<String>,
    disabled: bool,
    tgtype: i32,
}

/// Moment i zdarzenia z `pg_trigger.tgtype`.
fn trigger_timing(tgtype: i32) -> (&'static str, Vec<String>, bool) {
    let timing = if tgtype & 64 != 0 {
        "INSTEAD OF"
    } else if tgtype & 2 != 0 {
        "BEFORE"
    } else {
        "AFTER"
    };
    let events = [(4, "INSERT"), (16, "UPDATE"), (8, "DELETE"), (32, "TRUNCATE")]
        .iter()
        .filter(|(bit, _)| tgtype & bit != 0)
        .map(|(_, e)| e.to_string())
        .collect();
    (timing, events, tgtype & 1 == 0)
}

fn build(
    schema: &str,
    table: &str,
    constraints: Vec<ConstraintRow>,
    indexes: Vec<IndexRow>,
    triggers: Vec<TriggerRow>,
) -> TableDetails {
    let qtable = format!("{}.{}", quote_ident(schema), quote_ident(table));
    let constraint_script = |name: &str, def: &str| ChildScript {
        create: Some(format!("ALTER TABLE {qtable} ADD CONSTRAINT {} {def};", quote_ident(name))),
        drop: format!("ALTER TABLE {qtable} DROP CONSTRAINT {};", quote_ident(name)),
    };

    let mut details = TableDetails {
        columns: Vec::new(),
        keys: Vec::new(),
        constraints: Vec::new(),
        indexes: Vec::new(),
        triggers: Vec::new(),
    };

    for c in &constraints {
        let kind = match c.contype.as_str() {
            "p" => TableChildKind::Pk,
            "u" => TableChildKind::Unique,
            "f" => TableChildKind::Fk,
            "c" => TableChildKind::Check,
            "x" => TableChildKind::Exclude,
            _ => continue,
        };
        let mut child = TableChild::new(c.name.clone(), kind);
        child.columns = c.columns.clone();
        child.references = c.references.clone();
        child.script = constraint_script(&c.name, &c.def);
        match kind {
            TableChildKind::Check => {
                child.expression = Some(c.def.strip_prefix("CHECK ").unwrap_or(&c.def).to_string());
                details.constraints.push(child);
            }
            TableChildKind::Exclude => {
                child.expression = Some(c.def.strip_prefix("EXCLUDE ").unwrap_or(&c.def).to_string());
                details.constraints.push(child);
            }
            _ => details.keys.push(child),
        }
    }

    for i in indexes {
        let mut child = TableChild::new(i.name.clone(), TableChildKind::Index);
        let split = i.key_count.min(i.columns.len());
        child.included = i.columns[split..].to_vec();
        child.columns = i.columns[..split].to_vec();
        child.index_type = Some(i.method);
        child.expression = i.predicate;
        child.is_primary = i.is_primary;
        child.is_unique = i.is_unique;
        child.disabled = i.invalid;
        // Indeks ograniczenia (PK/UNIQUE/EXCLUDE) tworzy i usuwa sie przez ALTER TABLE
        let owner = i
            .constraint
            .as_ref()
            .and_then(|name| constraints.iter().find(|c| &c.name == name));
        child.script = match owner {
            Some(c) => constraint_script(&c.name, &c.def),
            None => ChildScript {
                create: Some(format!("{};", i.def)),
                drop: format!("DROP INDEX {}.{};", quote_ident(schema), quote_ident(&i.name)),
            },
        };
        details.indexes.push(child);
    }

    for t in triggers {
        let (timing, events, per_statement) = trigger_timing(t.tgtype);
        let mut child = TableChild::new(t.name.clone(), TableChildKind::Trigger);
        child.timing = Some(timing.into());
        child.events = events;
        child.per_statement = per_statement;
        child.disabled = t.disabled;
        // Cialo triggera jest w funkcji - skrypt tworzy oba
        child.script = ChildScript {
            create: Some(match &t.function_def {
                Some(func) => format!("{};\n\n{};", func.trim_end().trim_end_matches(';'), t.def),
                None => format!("{};", t.def),
            }),
            drop: format!("DROP TRIGGER {} ON {qtable};", quote_ident(&t.name)),
        };
        details.triggers.push(child);
    }
    details
}

impl PostgresBackend {
    pub(super) async fn table_details(
        &self,
        database: &str,
        schema: &str,
        table: &str,
        with_definitions: bool,
    ) -> Result<TableDetails, DbError> {
        let client = self.client_for_db(database).await?;
        let version = self.server_version(&client).await?;
        // attidentity (10+), attgenerated (12+), indnkeyatts (11+, INCLUDE)
        let identity = if version >= 100_000 { "a.attidentity <> ''" } else { "false" };
        let generated = if version >= 120_000 { "a.attgenerated <> ''" } else { "false" };
        let key_count = if version >= 110_000 { "i.indnkeyatts" } else { "i.indnatts" };
        let function_def = if with_definitions { "pg_get_functiondef(t.tgfoid)" } else { "NULL::text" };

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
             WHERE a.attrelid = {REL} AND a.attnum > 0 AND NOT a.attisdropped \
             ORDER BY a.attnum"
        );
        let constraints_sql = format!(
            "SELECT con.contype::text, con.conname::text, pg_get_constraintdef(con.oid, true), \
                    ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(num, ord) \
                          JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.num ORDER BY k.ord), \
                    CASE WHEN con.contype = 'f' THEN con.confrelid::regclass::text END \
             FROM pg_constraint con \
             WHERE con.conrelid = {REL} AND con.contype IN ('p', 'u', 'f', 'c', 'x') \
             ORDER BY CASE con.contype WHEN 'p' THEN 0 WHEN 'u' THEN 1 WHEN 'f' THEN 2 ELSE 3 END, con.conname"
        );
        // Kolumna indeksu: pg_get_indexdef(oid, k) (takze wyrazenie) + DESC z indoption
        let indexes_sql = format!(
            "SELECT ic.relname::text, pg_get_indexdef(i.indexrelid), am.amname::text, \
                    ARRAY(SELECT pg_get_indexdef(i.indexrelid, k, true) \
                                 || CASE WHEN k <= {key_count} AND i.indoption[k - 1] & 1 = 1 THEN ' DESC' ELSE '' END \
                          FROM generate_series(1, i.indnatts) k ORDER BY k), \
                    {key_count}::int, pg_get_expr(i.indpred, i.indrelid), \
                    (SELECT x.conname::text FROM pg_constraint x WHERE x.conindid = i.indexrelid \
                     AND x.conrelid = i.indrelid AND x.contype IN ('p', 'u', 'x')), \
                    NOT i.indisvalid, i.indisprimary, i.indisunique \
             FROM pg_index i \
             JOIN pg_class ic ON ic.oid = i.indexrelid \
             JOIN pg_am am ON am.oid = ic.relam \
             WHERE i.indrelid = {REL} \
             ORDER BY NOT i.indisprimary, ic.relname"
        );
        let triggers_sql = format!(
            "SELECT t.tgname::text, pg_get_triggerdef(t.oid, true), {function_def}, t.tgenabled = 'D', t.tgtype::int \
             FROM pg_trigger t \
             WHERE t.tgrelid = {REL} AND NOT t.tgisinternal \
             ORDER BY t.tgname"
        );

        let params: [&(dyn tokio_postgres::types::ToSql + Sync); 2] = [&schema, &table];
        let (col_rows, con_rows, idx_rows, trg_rows) = try_join4(
            client.query(columns_sql.as_str(), &params),
            client.query(constraints_sql.as_str(), &params),
            client.query(indexes_sql.as_str(), &params),
            client.query(triggers_sql.as_str(), &params),
        )
        .await
        .map_err(map_query_error)?;

        if col_rows.is_empty() {
            return Err(DbError::from(format!("{}.{} not found", quote_ident(schema), quote_ident(table))));
        }

        let constraints = con_rows
            .iter()
            .map(|r| ConstraintRow {
                contype: r.get(0),
                name: r.get(1),
                def: r.get(2),
                columns: r.get(3),
                references: r.get(4),
            })
            .collect();
        let indexes = idx_rows
            .iter()
            .map(|r| IndexRow {
                name: r.get(0),
                def: r.get(1),
                method: r.get(2),
                columns: r.get(3),
                key_count: r.get::<_, i32>(4).max(0) as usize,
                predicate: r.get(5),
                constraint: r.get(6),
                invalid: r.get(7),
                is_primary: r.get(8),
                is_unique: r.get(9),
            })
            .collect();
        let triggers = trg_rows
            .iter()
            .map(|r| TriggerRow {
                name: r.get(0),
                def: r.get(1),
                function_def: r.get(2),
                disabled: r.get(3),
                tgtype: r.get(4),
            })
            .collect();

        let mut details = build(schema, table, constraints, indexes, triggers);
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

    fn constraint(contype: &str, name: &str, def: &str) -> ConstraintRow {
        ConstraintRow {
            contype: contype.into(),
            name: name.into(),
            def: def.into(),
            columns: vec!["id".into()],
            references: None,
        }
    }

    fn index(name: &str, def: &str, constraint: Option<&str>) -> IndexRow {
        IndexRow {
            name: name.into(),
            def: def.into(),
            method: "btree".into(),
            columns: vec!["id".into(), "note".into()],
            key_count: 1,
            predicate: None,
            constraint: constraint.map(str::to_string),
            invalid: false,
            is_primary: constraint.is_some(),
            is_unique: constraint.is_some(),
        }
    }

    #[test]
    fn trigger_timing_from_tgtype() {
        // ROW | BEFORE | INSERT | UPDATE
        assert_eq!(trigger_timing(1 | 2 | 4 | 16), ("BEFORE", vec!["INSERT".to_string(), "UPDATE".to_string()], false));
        assert_eq!(trigger_timing(8), ("AFTER", vec!["DELETE".to_string()], true));
        assert_eq!(trigger_timing(1 | 64 | 4).0, "INSTEAD OF");
    }

    #[test]
    fn constraint_index_is_scripted_as_constraint() {
        let d = build(
            "public",
            "t",
            vec![constraint("p", "t_pkey", "PRIMARY KEY (id)"), constraint("c", "ck", "CHECK (id > 0)")],
            vec![
                index("t_pkey", "CREATE UNIQUE INDEX t_pkey ON public.t USING btree (id)", Some("t_pkey")),
                index("ix", "CREATE INDEX ix ON public.t USING btree (id) INCLUDE (note)", None),
            ],
            Vec::new(),
        );
        assert_eq!(d.keys[0].kind, TableChildKind::Pk);
        assert_eq!(d.constraints[0].expression.as_deref(), Some("(id > 0)"));
        let pk = &d.indexes[0];
        assert_eq!(pk.script.create.as_deref(), Some("ALTER TABLE \"public\".\"t\" ADD CONSTRAINT \"t_pkey\" PRIMARY KEY (id);"));
        assert_eq!(pk.script.drop, "ALTER TABLE \"public\".\"t\" DROP CONSTRAINT \"t_pkey\";");
        let ix = &d.indexes[1];
        assert_eq!((ix.columns.as_slice(), ix.included.as_slice()), (&["id".to_string()][..], &["note".to_string()][..]));
        assert_eq!(ix.script.drop, "DROP INDEX \"public\".\"ix\";");
        assert_eq!(ix.script.create.as_deref(), Some("CREATE INDEX ix ON public.t USING btree (id) INCLUDE (note);"));
    }
}
