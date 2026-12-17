//! Wezel tabeli/widoku w drzewie (SQL Server): kolumny, klucze, ograniczenia (CHECK,
//! DEFAULT), indeksy i triggery z `sys.*` jednym wsadem, ze skryptami CREATE/DROP.

use tiberius::Row;

use super::rows::{col_bool, col_num, col_str, result_sets};
use super::script::{column_type, groups, key_columns, object_name, referential_action};
use super::{quote_ident, MssqlBackend};
use crate::db::types::{ChildScript, DbError, TableChild, TableChildKind, TableDetails, TreeColumn};

/// Rodzaje indeksow z `sys.indexes.type`, ktore umiemy odtworzyc.
const CLUSTERED: i64 = 1;
const NONCLUSTERED: i64 = 2;
const CLUSTERED_COLUMNSTORE: i64 = 5;
const NONCLUSTERED_COLUMNSTORE: i64 = 6;

fn names(rows: &[&Row], col: &str) -> Vec<String> {
    rows.iter().filter_map(|r| col_str(r, col)).collect()
}

fn quoted(names: &[String]) -> String {
    names.iter().map(|n| quote_ident(n)).collect::<Vec<_>>().join(", ")
}

/// Kolumny klucza do drzewa: ["A", "B DESC"].
fn key_labels(rows: &[&Row]) -> Vec<String> {
    rows.iter()
        .filter_map(|r| {
            let name = col_str(r, "col")?;
            Some(if col_bool(r, "is_descending_key") { format!("{name} DESC") } else { name })
        })
        .collect()
}

struct Indexes {
    keys: Vec<TableChild>,
    indexes: Vec<TableChild>,
}

fn build_indexes(qtable: &str, rows: &[Row]) -> Indexes {
    let mut out = Indexes { keys: Vec::new(), indexes: Vec::new() };
    for (name, rows) in groups(rows, "name") {
        let first = rows[0];
        let itype = col_num(first, "type").unwrap_or(0.0) as i64;
        let type_desc = col_str(first, "type_desc").unwrap_or_default();
        let is_pk = col_bool(first, "is_primary_key");
        let is_uq_constraint = col_bool(first, "is_unique_constraint");
        let is_unique = col_bool(first, "is_unique");
        let filter = col_str(first, "filter_definition");
        let (included, keys): (Vec<&Row>, Vec<&Row>) =
            rows.iter().copied().filter(|r| col_str(r, "col").is_some()).partition(|r| col_bool(r, "is_included_column"));
        let qname = quote_ident(&name);
        // Kolumny columnstore nie maja kolejnosci klucza - wszystkie bez ASC/DESC
        let all_cols = names(&rows, "col");

        let script = if is_pk || is_uq_constraint {
            ChildScript {
                create: Some(format!(
                    "ALTER TABLE {qtable} ADD CONSTRAINT {qname} {} {type_desc} ({});",
                    if is_pk { "PRIMARY KEY" } else { "UNIQUE" },
                    key_columns(&keys)
                )),
                drop: format!("ALTER TABLE {qtable} DROP CONSTRAINT {qname};"),
            }
        } else {
            let create = match itype {
                CLUSTERED | NONCLUSTERED => {
                    let mut s = format!(
                        "CREATE {}{type_desc} INDEX {qname} ON {qtable} ({})",
                        if is_unique { "UNIQUE " } else { "" },
                        key_columns(&keys)
                    );
                    if !included.is_empty() {
                        s.push_str(&format!(" INCLUDE ({})", quoted(&names(&included, "col"))));
                    }
                    if let Some(f) = &filter {
                        s.push_str(&format!(" WHERE {f}"));
                    }
                    Some(format!("{s};"))
                }
                CLUSTERED_COLUMNSTORE => Some(format!("CREATE CLUSTERED COLUMNSTORE INDEX {qname} ON {qtable};")),
                NONCLUSTERED_COLUMNSTORE => {
                    let mut s = format!("CREATE NONCLUSTERED COLUMNSTORE INDEX {qname} ON {qtable} ({})", quoted(&all_cols));
                    if let Some(f) = &filter {
                        s.push_str(&format!(" WHERE {f}"));
                    }
                    Some(format!("{s};"))
                }
                // XML, spatial, hash (In-Memory) - wymagaja opcji, ktorych tu nie czytamy
                _ => None,
            };
            ChildScript { create, drop: format!("DROP INDEX {qname} ON {qtable};") }
        };

        let disabled = col_bool(first, "is_disabled");
        if is_pk || is_uq_constraint {
            let mut key = TableChild::new(name.clone(), if is_pk { TableChildKind::Pk } else { TableChildKind::Unique });
            key.columns = key_labels(&keys);
            key.disabled = disabled;
            key.script = script.clone();
            out.keys.push(key);
        }
        let mut index = TableChild::new(name, TableChildKind::Index);
        index.columns = match itype {
            CLUSTERED_COLUMNSTORE => Vec::new(),
            NONCLUSTERED_COLUMNSTORE => all_cols,
            _ => key_labels(&keys),
        };
        index.included = names(&included, "col");
        index.index_type = Some(type_desc.to_lowercase());
        index.is_primary = is_pk;
        index.is_unique = is_unique;
        index.expression = filter;
        index.disabled = disabled;
        index.script = script;
        out.indexes.push(index);
    }
    // Jak w SSMS: najpierw PK, potem UNIQUE (FK dopisywane pozniej)
    out.keys.sort_by_key(|k| k.kind != TableChildKind::Pk);
    out
}

fn build_foreign_keys(qtable: &str, rows: &[Row]) -> Vec<TableChild> {
    groups(rows, "name")
        .into_iter()
        .map(|(name, rows)| {
            let first = rows[0];
            let qname = quote_ident(&name);
            let ref_schema = col_str(first, "ref_schema").unwrap_or_default();
            let ref_table = col_str(first, "ref_table").unwrap_or_default();
            let cols = names(&rows, "col");
            let ref_cols = names(&rows, "ref_col");
            let disabled = col_bool(first, "is_disabled");
            let mut create = format!(
                "ALTER TABLE {qtable} WITH {} ADD CONSTRAINT {qname} FOREIGN KEY ({}) REFERENCES {}.{} ({}){}{};",
                if col_bool(first, "is_not_trusted") { "NOCHECK" } else { "CHECK" },
                quoted(&cols),
                quote_ident(&ref_schema),
                quote_ident(&ref_table),
                quoted(&ref_cols),
                referential_action("DELETE", col_str(first, "on_delete")),
                referential_action("UPDATE", col_str(first, "on_update")),
            );
            if disabled {
                create.push_str(&format!("\nALTER TABLE {qtable} NOCHECK CONSTRAINT {qname};"));
            }
            let mut fk = TableChild::new(name, TableChildKind::Fk);
            fk.columns = cols;
            fk.references = Some(format!("{ref_schema}.{ref_table}"));
            fk.disabled = disabled;
            fk.script = ChildScript {
                create: Some(create),
                drop: format!("ALTER TABLE {qtable} DROP CONSTRAINT {qname};"),
            };
            fk
        })
        .collect()
}

fn build_triggers(schema: &str, rows: &[Row]) -> Vec<TableChild> {
    groups(rows, "name")
        .into_iter()
        .map(|(name, rows)| {
            let first = rows[0];
            let mut trigger = TableChild::new(name.clone(), TableChildKind::Trigger);
            trigger.timing = Some(if col_bool(first, "is_instead_of_trigger") { "INSTEAD OF" } else { "AFTER" }.into());
            trigger.events = names(&rows, "event");
            trigger.disabled = col_bool(first, "is_disabled");
            trigger.script = ChildScript {
                // NULL = WITH ENCRYPTION albo brak VIEW DEFINITION (albo drzewo bez definicji)
                create: col_str(first, "definition").map(|d| d.trim().to_string()),
                drop: format!("DROP TRIGGER {}.{};", quote_ident(schema), quote_ident(&name)),
            };
            trigger
        })
        .collect()
}

impl MssqlBackend {
    pub(crate) async fn table_details(
        &self,
        database: &str,
        schema: &str,
        table: &str,
        with_definitions: bool,
    ) -> Result<TableDetails, DbError> {
        let db = quote_ident(database);
        let qtable = format!("{}.{}", quote_ident(schema), quote_ident(table));
        let full = object_name(database, schema, table);
        // Ciala triggerow tylko dla Script as - drzewo ich nie potrzebuje
        // (OBJECT_DEFINITION dziala tylko w biezacej bazie polaczenia, stad sql_modules w {db})
        let (trigger_def, trigger_join) = if with_definitions {
            ("m.definition", format!("LEFT JOIN {db}.sys.sql_modules m ON m.object_id = t.object_id"))
        } else {
            ("CAST(NULL AS nvarchar(max))", String::new())
        };
        let sql = format!(
            "SET NOCOUNT ON;
DECLARE @id int = OBJECT_ID(@P1);
SELECT o.type AS obj_type FROM {db}.sys.objects o WHERE o.object_id = @id;
SELECT c.name, t.name AS type_name, ts.name AS type_schema, t.is_user_defined, c.max_length, c.precision, c.scale,
       c.is_nullable,
       CAST(CASE WHEN c.is_identity = 1 OR c.is_computed = 1 THEN 1 ELSE 0 END AS int) AS is_generated,
       CAST(CASE WHEN EXISTS (
           SELECT 1 FROM {db}.sys.indexes i
           JOIN {db}.sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
           WHERE i.object_id = c.object_id AND i.is_primary_key = 1 AND ic.column_id = c.column_id
       ) THEN 1 ELSE 0 END AS int) AS is_pk,
       CAST(CASE WHEN EXISTS (
           SELECT 1 FROM {db}.sys.foreign_key_columns f
           WHERE f.parent_object_id = c.object_id AND f.parent_column_id = c.column_id
       ) THEN 1 ELSE 0 END AS int) AS is_fk
FROM {db}.sys.columns c
JOIN {db}.sys.types t ON t.user_type_id = c.user_type_id
JOIN {db}.sys.schemas ts ON ts.schema_id = t.schema_id
WHERE c.object_id = @id ORDER BY c.column_id;
SELECT i.name, CAST(i.type AS int) AS type, i.type_desc, i.is_unique, i.is_primary_key, i.is_unique_constraint,
       i.is_disabled, i.filter_definition, col.name AS col, ic.is_descending_key, ic.is_included_column
FROM {db}.sys.indexes i
LEFT JOIN {db}.sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
LEFT JOIN {db}.sys.columns col ON col.object_id = ic.object_id AND col.column_id = ic.column_id
WHERE i.object_id = @id AND i.index_id > 0 AND i.is_hypothetical = 0
ORDER BY i.name, ic.is_included_column, ic.key_ordinal, ic.index_column_id;
SELECT fk.name, rs.name AS ref_schema, rt.name AS ref_table, pc.name AS col, rc.name AS ref_col,
       fk.delete_referential_action_desc AS on_delete, fk.update_referential_action_desc AS on_update,
       fk.is_disabled, fk.is_not_trusted
FROM {db}.sys.foreign_keys fk
JOIN {db}.sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
JOIN {db}.sys.objects rt ON rt.object_id = fk.referenced_object_id
JOIN {db}.sys.schemas rs ON rs.schema_id = rt.schema_id
JOIN {db}.sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
JOIN {db}.sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
WHERE fk.parent_object_id = @id ORDER BY fk.name, fkc.constraint_column_id;
SELECT name, definition, is_disabled, is_not_trusted FROM {db}.sys.check_constraints
WHERE parent_object_id = @id ORDER BY name;
SELECT dc.name, dc.definition, col.name AS col FROM {db}.sys.default_constraints dc
JOIN {db}.sys.columns col ON col.object_id = dc.parent_object_id AND col.column_id = dc.parent_column_id
WHERE dc.parent_object_id = @id ORDER BY dc.name;
SELECT t.name, t.is_disabled, t.is_instead_of_trigger, te.type_desc AS event, {trigger_def} AS definition
FROM {db}.sys.triggers t
LEFT JOIN {db}.sys.trigger_events te ON te.object_id = t.object_id
{trigger_join}
WHERE t.parent_id = @id ORDER BY t.name, te.type;"
        );

        let mut guard = self.meta_client().await?;
        let client = guard.as_mut().expect("meta client");
        let stream = client.query(sql.as_str(), &[&full.as_str()]).await.map_err(|e| self.meta_err(e))?;
        let sets = result_sets(stream).await.map_err(|e| self.meta_err(e))?;
        drop(guard);

        let empty: Vec<Row> = Vec::new();
        let set = |i: usize| sets.get(i).unwrap_or(&empty);
        if set(0).is_empty() {
            return Err(DbError::from(format!("{qtable} not found in database {db}")));
        }

        let columns = set(1)
            .iter()
            .map(|r| TreeColumn {
                name: col_str(r, "name").unwrap_or_default(),
                data_type: column_type(r),
                is_nullable: col_bool(r, "is_nullable"),
                is_primary_key: col_bool(r, "is_pk"),
                is_foreign_key: col_bool(r, "is_fk"),
                is_generated: col_bool(r, "is_generated"),
            })
            .collect();

        let Indexes { mut keys, indexes } = build_indexes(&qtable, set(2));
        keys.extend(build_foreign_keys(&qtable, set(3)));

        let mut constraints: Vec<TableChild> = set(4)
            .iter()
            .map(|r| {
                let name = col_str(r, "name").unwrap_or_default();
                let def = col_str(r, "definition").unwrap_or_default();
                let qname = quote_ident(&name);
                let disabled = col_bool(r, "is_disabled");
                let mut create = format!(
                    "ALTER TABLE {qtable} WITH {} ADD CONSTRAINT {qname} CHECK {def};",
                    if col_bool(r, "is_not_trusted") { "NOCHECK" } else { "CHECK" }
                );
                if disabled {
                    create.push_str(&format!("\nALTER TABLE {qtable} NOCHECK CONSTRAINT {qname};"));
                }
                let mut check = TableChild::new(name, TableChildKind::Check);
                check.expression = Some(def);
                check.disabled = disabled;
                check.script = ChildScript {
                    create: Some(create),
                    drop: format!("ALTER TABLE {qtable} DROP CONSTRAINT {qname};"),
                };
                check
            })
            .collect();
        constraints.extend(set(5).iter().map(|r| {
            let name = col_str(r, "name").unwrap_or_default();
            let def = col_str(r, "definition").unwrap_or_default();
            let col = col_str(r, "col").unwrap_or_default();
            let qname = quote_ident(&name);
            let mut default = TableChild::new(name, TableChildKind::Default);
            default.script = ChildScript {
                create: Some(format!("ALTER TABLE {qtable} ADD CONSTRAINT {qname} DEFAULT {def} FOR {};", quote_ident(&col))),
                drop: format!("ALTER TABLE {qtable} DROP CONSTRAINT {qname};"),
            };
            default.columns = vec![col];
            default.expression = Some(def);
            default
        }));

        Ok(TableDetails {
            columns,
            keys,
            constraints,
            indexes,
            triggers: build_triggers(schema, set(6)),
        })
    }
}
