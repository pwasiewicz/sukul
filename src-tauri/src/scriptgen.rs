//! "Script as" dla tabel i widokow: DROP i szablony SELECT/INSERT/UPDATE/DELETE.
//! CREATE pochodzi z katalogu serwera (`DatabaseBackend::get_create_script`).
//!
//! Wartosci w szablonach to parametry edytora `:nazwa` — uruchomienie pyta o nie
//! w oknie parametrow, wiec szablon dziala bez recznego podmieniania.

use std::collections::HashSet;

use serde::Deserialize;

use crate::db::types::{DatabaseEngine, ScriptColumn};
use crate::sqlgen::quote_ident;

#[derive(Debug, Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum ScriptAction {
    Create,
    Drop,
    DropCreate,
    Select,
    Insert,
    Update,
    Delete,
}

impl ScriptAction {
    pub fn needs_columns(self) -> bool {
        matches!(self, Self::Select | Self::Insert | Self::Update | Self::Delete)
    }
}

/// Script as dla klucza, ograniczenia, indeksu albo triggera tabeli.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum ChildScriptAction {
    Create,
    Drop,
    DropCreate,
}

/// Warunek WHERE bez klucza glownego: celowo niepoprawny SQL, zeby szablon UPDATE/DELETE
/// nie dal sie uruchomic przypadkiem na calej tabeli.
const NO_KEY_CONDITION: &str = "<search condition>";

pub fn qualified_name(engine: &DatabaseEngine, schema: &str, name: &str) -> String {
    format!("{}.{}", quote_ident(engine, schema), quote_ident(engine, name))
}

/// Separator miedzy instrukcjami, ktore musza byc w osobnych wsadach (CREATE VIEW w MSSQL).
pub fn batch_separator(engine: &DatabaseEngine) -> &'static str {
    match engine {
        DatabaseEngine::Mssql => "\nGO\n\n",
        _ => "\n\n",
    }
}

pub fn drop_statement(engine: &DatabaseEngine, schema: &str, name: &str, is_view: bool) -> String {
    let q = qualified_name(engine, schema, name);
    let kind = if is_view { "VIEW" } else { "TABLE" };
    match engine {
        // OBJECT_ID zamiast DROP ... IF EXISTS - dziala tez przed SQL Server 2016
        DatabaseEngine::Mssql => format!(
            "IF OBJECT_ID(N'{}', N'{}') IS NOT NULL\n    DROP {} {};",
            q.replace('\'', "''"),
            if is_view { "V" } else { "U" },
            kind,
            q
        ),
        _ => format!("DROP {} IF EXISTS {};", kind, q),
    }
}

/// Nazwy parametrow `:nazwa` z nazw kolumn: tylko [A-Za-z0-9_] (tak parsuje je edytor),
/// bez kolizji.
fn param_names(columns: &[&ScriptColumn]) -> Vec<String> {
    let mut used = HashSet::new();
    columns
        .iter()
        .map(|c| {
            let mut base: String = c
                .name
                .chars()
                .map(|ch| if ch.is_ascii_alphanumeric() || ch == '_' { ch } else { '_' })
                .collect();
            if base.is_empty() || base.starts_with(|ch: char| ch.is_ascii_digit()) {
                base.insert(0, '_');
            }
            let mut name = base.clone();
            let mut i = 2;
            while !used.insert(name.to_lowercase()) {
                name = format!("{}_{}", base, i);
                i += 1;
            }
            name
        })
        .collect()
}

fn type_comment(c: &ScriptColumn) -> String {
    if c.is_nullable {
        c.data_type.clone()
    } else {
        format!("{} NOT NULL", c.data_type)
    }
}

/// Linie listy z przecinkami i wyrownanymi komentarzami `-- ...`.
fn aligned_list(items: &[(String, Option<String>)], indent: &str) -> String {
    let width = items.iter().map(|(text, _)| text.chars().count()).max().unwrap_or(0) + 1;
    items
        .iter()
        .enumerate()
        .map(|(i, (text, comment))| {
            let sep = if i + 1 < items.len() { "," } else { "" };
            let line = format!("{}{}", text, sep);
            match comment {
                Some(c) => format!("{indent}{:<w$} -- {c}", line, w = width),
                None => format!("{indent}{line}"),
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn select_template(engine: &DatabaseEngine, schema: &str, name: &str, columns: &[ScriptColumn]) -> String {
    let cols: Vec<(String, Option<String>)> = columns
        .iter()
        .map(|c| (quote_ident(engine, &c.name), None))
        .collect();
    let list = if cols.is_empty() { "    *".to_string() } else { aligned_list(&cols, "    ") };
    format!("SELECT\n{}\nFROM {};", list, qualified_name(engine, schema, name))
}

pub fn insert_template(engine: &DatabaseEngine, schema: &str, name: &str, columns: &[ScriptColumn]) -> String {
    let q = qualified_name(engine, schema, name);
    let cols: Vec<&ScriptColumn> = columns.iter().filter(|c| !c.is_generated).collect();
    if cols.is_empty() {
        return match engine {
            DatabaseEngine::Mysql => format!("INSERT INTO {} () VALUES ();", q),
            _ => format!("INSERT INTO {} DEFAULT VALUES;", q),
        };
    }
    let params = param_names(&cols);
    let names: Vec<(String, Option<String>)> = cols.iter().map(|c| (quote_ident(engine, &c.name), None)).collect();
    let values: Vec<(String, Option<String>)> = cols
        .iter()
        .zip(&params)
        .map(|(c, p)| (format!(":{}", p), Some(type_comment(c))))
        .collect();
    format!(
        "INSERT INTO {} (\n{}\n) VALUES (\n{}\n);",
        q,
        aligned_list(&names, "    "),
        aligned_list(&values, "    ")
    )
}

/// WHERE po kluczu glownym (parametry `:nazwa`), bez klucza - celowo niepoprawny warunek.
fn key_condition(engine: &DatabaseEngine, columns: &[ScriptColumn], taken: &[&ScriptColumn]) -> String {
    let keys: Vec<&ScriptColumn> = columns.iter().filter(|c| c.is_primary_key).collect();
    if keys.is_empty() {
        return format!("    {}", NO_KEY_CONDITION);
    }
    // Nazwy parametrow liczone razem z kolumnami SET, zeby sie nie powtorzyly
    let all: Vec<&ScriptColumn> = taken.iter().copied().chain(keys.iter().copied()).collect();
    let params = param_names(&all);
    let conditions: Vec<String> = keys
        .iter()
        .zip(&params[taken.len()..])
        .map(|(c, p)| format!("{} = :{}", quote_ident(engine, &c.name), p))
        .collect();
    format!("    {}", conditions.join("\n    AND "))
}

pub fn update_template(engine: &DatabaseEngine, schema: &str, name: &str, columns: &[ScriptColumn]) -> String {
    let writable: Vec<&ScriptColumn> = columns.iter().filter(|c| !c.is_generated).collect();
    let non_key: Vec<&ScriptColumn> = writable.iter().copied().filter(|c| !c.is_primary_key).collect();
    // Tabela z samym kluczem: SET po kolumnach klucza (inaczej nie ma czego aktualizowac)
    let set_cols = if non_key.is_empty() { writable } else { non_key };
    let params = param_names(&set_cols);
    let set: Vec<(String, Option<String>)> = set_cols
        .iter()
        .zip(&params)
        .map(|(c, p)| (format!("{} = :{}", quote_ident(engine, &c.name), p), Some(type_comment(c))))
        .collect();
    format!(
        "UPDATE {}\nSET\n{}\nWHERE\n{};",
        qualified_name(engine, schema, name),
        aligned_list(&set, "    "),
        key_condition(engine, columns, &set_cols)
    )
}

pub fn delete_template(engine: &DatabaseEngine, schema: &str, name: &str, columns: &[ScriptColumn]) -> String {
    format!(
        "DELETE FROM {}\nWHERE\n{};",
        qualified_name(engine, schema, name),
        key_condition(engine, columns, &[])
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn col(name: &str, t: &str, pk: bool, generated: bool, nullable: bool) -> ScriptColumn {
        ScriptColumn {
            name: name.into(),
            data_type: t.into(),
            is_nullable: nullable,
            is_primary_key: pk,
            is_generated: generated,
        }
    }

    fn table() -> Vec<ScriptColumn> {
        vec![
            col("id", "int", true, true, false),
            col("Full Name", "nvarchar(100)", false, false, false),
            col("full_name", "varchar(10)", false, false, true),
            col("total", "decimal(10,2)", false, true, true),
        ]
    }

    #[test]
    fn insert_skips_generated_and_sanitizes_params() {
        let sql = insert_template(&DatabaseEngine::Mssql, "dbo", "Orders", &table());
        assert!(sql.starts_with("INSERT INTO [dbo].[Orders] ("));
        assert!(!sql.contains("[id]"));
        assert!(!sql.contains("[total]"));
        assert!(sql.contains(":Full_Name,"));
        // Kolizja nazw parametrow: Full Name -> Full_Name, full_name -> full_name_2
        assert!(sql.contains(":full_name_2"));
        assert!(sql.contains("-- nvarchar(100) NOT NULL"));
    }

    #[test]
    fn update_sets_non_key_and_filters_by_key() {
        let sql = update_template(&DatabaseEngine::Postgres, "public", "orders", &table());
        assert!(sql.contains("\"Full Name\" = :Full_Name"));
        assert!(sql.contains("WHERE\n    \"id\" = :id;"));
        assert!(!sql.contains("\"total\" ="));
    }

    #[test]
    fn without_key_where_is_not_runnable() {
        let cols = vec![col("a", "int", false, false, true)];
        let sql = delete_template(&DatabaseEngine::Mysql, "db", "t", &cols);
        assert_eq!(sql, "DELETE FROM `db`.`t`\nWHERE\n    <search condition>;");
    }

    #[test]
    fn composite_key_where() {
        let cols = vec![col("a", "int", true, false, false), col("b", "int", true, false, false)];
        let sql = delete_template(&DatabaseEngine::Postgres, "s", "t", &cols);
        assert!(sql.ends_with("WHERE\n    \"a\" = :a\n    AND \"b\" = :b;"), "{sql}");
    }

    #[test]
    fn insert_all_generated() {
        let cols = vec![col("id", "int", true, true, false)];
        assert_eq!(
            insert_template(&DatabaseEngine::Postgres, "s", "t", &cols),
            "INSERT INTO \"s\".\"t\" DEFAULT VALUES;"
        );
    }

    #[test]
    fn drop_per_engine() {
        assert_eq!(
            drop_statement(&DatabaseEngine::Mssql, "dbo", "it's", false),
            "IF OBJECT_ID(N'[dbo].[it''s]', N'U') IS NOT NULL\n    DROP TABLE [dbo].[it's];"
        );
        assert_eq!(drop_statement(&DatabaseEngine::Postgres, "s", "v", true), "DROP VIEW IF EXISTS \"s\".\"v\";");
    }
}
