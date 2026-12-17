//! Script as CREATE dla SQL Server: tabela skladana z katalogu `sys.*` (SQL Server nie
//! ma wbudowanego generatora DDL), widok z `sys.sql_modules`.

use tiberius::Row;

use super::rows::{col_bool, col_num, col_str, result_sets};
use super::{quote_ident, MssqlBackend};
use crate::db::types::{DbError, ScriptColumn};

/// Typ kolumny z rozmiarem jak w DDL: `nvarchar(50)`, `varchar(max)`, `decimal(10,2)`.
fn format_type(type_name: &str, max_length: i64, precision: i64, scale: i64) -> String {
    let t = type_name.to_lowercase();
    match t.as_str() {
        "varchar" | "char" | "varbinary" | "binary" => {
            if max_length < 0 { format!("{t}(max)") } else { format!("{t}({max_length})") }
        }
        "nvarchar" | "nchar" => {
            if max_length < 0 { format!("{t}(max)") } else { format!("{t}({})", max_length / 2) }
        }
        "decimal" | "numeric" => format!("{t}({precision},{scale})"),
        "datetime2" | "time" | "datetimeoffset" => format!("{t}({scale})"),
        "float" if precision != 53 => format!("float({precision})"),
        _ => t,
    }
}

pub(super) fn column_type(r: &Row) -> String {
    let name = col_str(r, "type_name").unwrap_or_default();
    if col_bool(r, "is_user_defined") {
        // Typ aliasowy niesie rozmiar w sobie
        let schema = col_str(r, "type_schema").unwrap_or_else(|| "dbo".into());
        return format!("{}.{}", quote_ident(&schema), quote_ident(&name));
    }
    format_type(
        &name,
        col_num(r, "max_length").unwrap_or(0.0) as i64,
        col_num(r, "precision").unwrap_or(0.0) as i64,
        col_num(r, "scale").unwrap_or(0.0) as i64,
    )
}

pub(super) fn referential_action(kind: &str, desc: Option<String>) -> String {
    match desc.as_deref() {
        Some("CASCADE") => format!(" ON {kind} CASCADE"),
        Some("SET_NULL") => format!(" ON {kind} SET NULL"),
        Some("SET_DEFAULT") => format!(" ON {kind} SET DEFAULT"),
        _ => String::new(),
    }
}

/// Kolejne grupy wierszy o tej samej wartosci kolumny `key` (wynik posortowany po niej).
pub(super) fn groups<'a>(rows: &'a [Row], key: &str) -> Vec<(String, Vec<&'a Row>)> {
    let mut out: Vec<(String, Vec<&Row>)> = Vec::new();
    for r in rows {
        let k = col_str(r, key).unwrap_or_default();
        match out.last_mut() {
            Some((last, items)) if *last == k => items.push(r),
            _ => out.push((k, vec![r])),
        }
    }
    out
}

pub(super) fn key_columns(rows: &[&Row]) -> String {
    rows.iter()
        .map(|r| {
            format!(
                "{} {}",
                quote_ident(&col_str(r, "col").unwrap_or_default()),
                if col_bool(r, "is_descending_key") { "DESC" } else { "ASC" }
            )
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// Nazwa obiektu w bazie `database` dla OBJECT_ID (dziala z dowolnego kontekstu).
pub(super) fn object_name(database: &str, schema: &str, name: &str) -> String {
    format!("{}.{}.{}", quote_ident(database), quote_ident(schema), quote_ident(name))
}

impl MssqlBackend {
    pub(crate) async fn create_script(
        &self,
        database: &str,
        schema: &str,
        name: &str,
        is_view: bool,
    ) -> Result<String, DbError> {
        let db = quote_ident(database);
        let qname = format!("{}.{}", quote_ident(schema), quote_ident(name));
        let full = object_name(database, schema, name);

        let sql = format!(
            "SET NOCOUNT ON;
DECLARE @id int = OBJECT_ID(@P1);
SELECT o.type AS obj_type, m.definition, CAST(DATABASEPROPERTYEX(@P2, 'Collation') AS nvarchar(128)) AS db_collation
FROM {db}.sys.objects o LEFT JOIN {db}.sys.sql_modules m ON m.object_id = o.object_id
WHERE o.object_id = @id;
SELECT c.name, t.name AS type_name, ts.name AS type_schema, t.is_user_defined, c.max_length, c.precision, c.scale,
       c.is_nullable, c.is_identity, CAST(ic.seed_value AS nvarchar(40)) AS seed,
       CAST(ic.increment_value AS nvarchar(40)) AS incr, cc.definition AS computed, cc.is_persisted,
       dc.name AS default_name, dc.definition AS default_def, c.collation_name
FROM {db}.sys.columns c
JOIN {db}.sys.types t ON t.user_type_id = c.user_type_id
JOIN {db}.sys.schemas ts ON ts.schema_id = t.schema_id
LEFT JOIN {db}.sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id
LEFT JOIN {db}.sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
LEFT JOIN {db}.sys.default_constraints dc ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
WHERE c.object_id = @id ORDER BY c.column_id;
SELECT kc.name, kc.type AS kind, i.type_desc, col.name AS col, ic.is_descending_key
FROM {db}.sys.key_constraints kc
JOIN {db}.sys.indexes i ON i.object_id = kc.parent_object_id AND i.index_id = kc.unique_index_id
JOIN {db}.sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.key_ordinal > 0
JOIN {db}.sys.columns col ON col.object_id = ic.object_id AND col.column_id = ic.column_id
WHERE kc.parent_object_id = @id ORDER BY kc.type, kc.name, ic.key_ordinal;
SELECT fk.name, rs.name AS ref_schema, rt.name AS ref_table, pc.name AS col, rc.name AS ref_col,
       fk.delete_referential_action_desc AS on_delete, fk.update_referential_action_desc AS on_update
FROM {db}.sys.foreign_keys fk
JOIN {db}.sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
JOIN {db}.sys.tables rt ON rt.object_id = fk.referenced_object_id
JOIN {db}.sys.schemas rs ON rs.schema_id = rt.schema_id
JOIN {db}.sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
JOIN {db}.sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
WHERE fk.parent_object_id = @id ORDER BY fk.name, fkc.constraint_column_id;
SELECT name, definition FROM {db}.sys.check_constraints WHERE parent_object_id = @id ORDER BY name;
SELECT i.name, i.is_unique, i.type_desc, i.filter_definition, col.name AS col, ic.is_descending_key, ic.is_included_column
FROM {db}.sys.indexes i
JOIN {db}.sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
JOIN {db}.sys.columns col ON col.object_id = ic.object_id AND col.column_id = ic.column_id
WHERE i.object_id = @id AND i.is_primary_key = 0 AND i.is_unique_constraint = 0 AND i.type IN (1, 2)
  AND i.is_hypothetical = 0
ORDER BY i.name, ic.is_included_column, ic.key_ordinal, ic.index_column_id;"
        );

        let mut guard = self.meta_client().await?;
        let client = guard.as_mut().expect("meta client");
        let stream = client
            .query(sql.as_str(), &[&full.as_str(), &database])
            .await
            .map_err(|e| self.meta_err(e))?;
        let sets = result_sets(stream).await.map_err(|e| self.meta_err(e))?;
        drop(guard);

        let empty: Vec<Row> = Vec::new();
        let set = |i: usize| sets.get(i).unwrap_or(&empty);
        let header = set(0).first().ok_or_else(|| {
            DbError::from(format!("{} not found in database {}", qname, db))
        })?;
        let obj_type = col_str(header, "obj_type").unwrap_or_default();

        if is_view || obj_type.trim() == "V" {
            let def = col_str(header, "definition").ok_or_else(|| {
                DbError::from(format!("The definition of {} is not available (WITH ENCRYPTION?)", qname))
            })?;
            return Ok(def.trim().to_string());
        }

        let db_collation = col_str(header, "db_collation");
        let mut lines: Vec<String> = Vec::new();

        for r in set(1) {
            let col = quote_ident(&col_str(r, "name").unwrap_or_default());
            if let Some(computed) = col_str(r, "computed") {
                let persisted = if col_bool(r, "is_persisted") { " PERSISTED" } else { "" };
                lines.push(format!("{col} AS {computed}{persisted}"));
                continue;
            }
            let mut line = format!("{col} {}", column_type(r));
            if let Some(collation) = col_str(r, "collation_name") {
                if db_collation.as_deref() != Some(collation.as_str()) {
                    line.push_str(&format!(" COLLATE {collation}"));
                }
            }
            if col_bool(r, "is_identity") {
                let seed = col_str(r, "seed").unwrap_or_else(|| "1".into());
                let incr = col_str(r, "incr").unwrap_or_else(|| "1".into());
                line.push_str(&format!(" IDENTITY({seed},{incr})"));
            }
            line.push_str(if col_bool(r, "is_nullable") { " NULL" } else { " NOT NULL" });
            if let Some(def) = col_str(r, "default_def") {
                match col_str(r, "default_name") {
                    Some(n) => line.push_str(&format!(" CONSTRAINT {} DEFAULT {def}", quote_ident(&n))),
                    None => line.push_str(&format!(" DEFAULT {def}")),
                }
            }
            lines.push(line);
        }

        for (name, rows) in groups(set(2), "name") {
            let first = rows[0];
            let kind = if col_str(first, "kind").as_deref().map(str::trim) == Some("PK") {
                "PRIMARY KEY"
            } else {
                "UNIQUE"
            };
            let clustered = col_str(first, "type_desc").unwrap_or_default();
            lines.push(format!(
                "CONSTRAINT {} {kind} {clustered} ({})",
                quote_ident(&name),
                key_columns(&rows)
            ));
        }

        for (name, rows) in groups(set(3), "name") {
            let first = rows[0];
            let cols: Vec<String> = rows.iter().map(|r| quote_ident(&col_str(r, "col").unwrap_or_default())).collect();
            let refs: Vec<String> = rows.iter().map(|r| quote_ident(&col_str(r, "ref_col").unwrap_or_default())).collect();
            lines.push(format!(
                "CONSTRAINT {} FOREIGN KEY ({}) REFERENCES {}.{} ({}){}{}",
                quote_ident(&name),
                cols.join(", "),
                quote_ident(&col_str(first, "ref_schema").unwrap_or_default()),
                quote_ident(&col_str(first, "ref_table").unwrap_or_default()),
                refs.join(", "),
                referential_action("DELETE", col_str(first, "on_delete")),
                referential_action("UPDATE", col_str(first, "on_update")),
            ));
        }

        for r in set(4) {
            lines.push(format!(
                "CONSTRAINT {} CHECK {}",
                quote_ident(&col_str(r, "name").unwrap_or_default()),
                col_str(r, "definition").unwrap_or_default()
            ));
        }

        let mut out = format!("CREATE TABLE {qname} (\n    {}\n);", lines.join(",\n    "));

        for (name, rows) in groups(set(5), "name") {
            let first = rows[0];
            let (included, keys): (Vec<&Row>, Vec<&Row>) =
                rows.iter().copied().partition(|r| col_bool(r, "is_included_column"));
            let mut stmt = format!(
                "CREATE {}{} INDEX {} ON {qname} ({})",
                if col_bool(first, "is_unique") { "UNIQUE " } else { "" },
                col_str(first, "type_desc").unwrap_or_default(),
                quote_ident(&name),
                key_columns(&keys)
            );
            if !included.is_empty() {
                let inc: Vec<String> =
                    included.iter().map(|r| quote_ident(&col_str(r, "col").unwrap_or_default())).collect();
                stmt.push_str(&format!(" INCLUDE ({})", inc.join(", ")));
            }
            if let Some(filter) = col_str(first, "filter_definition") {
                stmt.push_str(&format!(" WHERE {filter}"));
            }
            out.push_str(&format!("\nGO\n\n{stmt};"));
        }
        Ok(out)
    }

    pub(crate) async fn script_columns(
        &self,
        database: &str,
        schema: &str,
        name: &str,
    ) -> Result<Vec<ScriptColumn>, DbError> {
        let db = quote_ident(database);
        let full = object_name(database, schema, name);
        let sql = format!(
            "SELECT c.name, t.name AS type_name, ts.name AS type_schema, t.is_user_defined, c.max_length,
                    c.precision, c.scale, c.is_nullable,
                    CAST(CASE WHEN c.is_identity = 1 OR c.is_computed = 1 OR t.name IN ('timestamp', 'rowversion')
                              THEN 1 ELSE 0 END AS int) AS is_generated,
                    CAST(CASE WHEN EXISTS (
                        SELECT 1 FROM {db}.sys.indexes i
                        JOIN {db}.sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
                        WHERE i.object_id = c.object_id AND i.is_primary_key = 1 AND ic.column_id = c.column_id
                    ) THEN 1 ELSE 0 END AS int) AS is_pk
             FROM {db}.sys.columns c
             JOIN {db}.sys.types t ON t.user_type_id = c.user_type_id
             JOIN {db}.sys.schemas ts ON ts.schema_id = t.schema_id
             WHERE c.object_id = OBJECT_ID(@P1)
             ORDER BY c.column_id"
        );
        let mut guard = self.meta_client().await?;
        let client = guard.as_mut().expect("meta client");
        let rows = client
            .query(sql.as_str(), &[&full.as_str()])
            .await
            .map_err(|e| self.meta_err(e))?
            .into_first_result()
            .await
            .map_err(|e| self.meta_err(e))?;
        if rows.is_empty() {
            return Err(DbError::from(format!(
                "{}.{} not found in database {}",
                quote_ident(schema),
                quote_ident(name),
                quote_ident(database)
            )));
        }
        Ok(rows
            .iter()
            .map(|r| ScriptColumn {
                name: col_str(r, "name").unwrap_or_default(),
                data_type: column_type(r),
                is_nullable: col_bool(r, "is_nullable"),
                is_primary_key: col_bool(r, "is_pk"),
                is_generated: col_bool(r, "is_generated"),
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn type_formatting() {
        assert_eq!(format_type("nvarchar", 100, 0, 0), "nvarchar(50)");
        assert_eq!(format_type("nvarchar", -1, 0, 0), "nvarchar(max)");
        assert_eq!(format_type("varbinary", -1, 0, 0), "varbinary(max)");
        assert_eq!(format_type("decimal", 9, 18, 4), "decimal(18,4)");
        assert_eq!(format_type("datetime2", 8, 27, 7), "datetime2(7)");
        assert_eq!(format_type("float", 8, 53, 0), "float");
        assert_eq!(format_type("int", 4, 10, 0), "int");
    }
}
