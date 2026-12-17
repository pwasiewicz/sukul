//! Generowanie SQL z wynikow zapytania (Copy as INSERT). Niezalezne od polaczenia —
//! dziala tez dla karty, ktorej polaczenie zostalo zamkniete.

use crate::db::types::{ColumnMeta, DatabaseEngine};
use serde_json::Value;

pub(crate) fn quote_ident(engine: &DatabaseEngine, name: &str) -> String {
    match engine {
        DatabaseEngine::Postgres => format!("\"{}\"", name.replace('"', "\"\"")),
        DatabaseEngine::Mssql => format!("[{}]", name.replace(']', "]]")),
        DatabaseEngine::Mysql => format!("`{}`", name.replace('`', "``")),
    }
}

fn is_numeric_type(data_type: &str) -> bool {
    let t = data_type.to_ascii_lowercase();
    [
        "int", "serial", "numeric", "decimal", "real", "float", "double", "money", "number",
    ]
    .iter()
    .any(|k| t.contains(k))
        && !t.contains("interval")
        && !t.contains("point")
}

/// Liczba dziesietna (opcjonalnie z wykladnikiem). Nie `parse::<f64>()` — ten przepuszcza
/// "NaN"/"inf", ktore bez cudzyslowu bylyby identyfikatorem, a nie wartoscia.
fn is_plain_number(s: &str) -> bool {
    let body = s.strip_prefix(['-', '+']).unwrap_or(s);
    let (mantissa, exponent) = match body.find(['e', 'E']) {
        Some(i) => (&body[..i], Some(&body[i + 1..])),
        None => (body, None),
    };
    let digits = mantissa.replacen('.', "", 1);
    let exponent_ok = exponent.map_or(true, |e| {
        let e = e.strip_prefix(['-', '+']).unwrap_or(e);
        !e.is_empty() && e.bytes().all(|b| b.is_ascii_digit())
    });
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) && exponent_ok
}

fn is_binary_type(data_type: &str) -> bool {
    let t = data_type.to_ascii_lowercase();
    t.contains("binary") || t.contains("blob") || t == "image" || t == "bytea"
}

fn quote_string(engine: &DatabaseEngine, s: &str) -> String {
    let escaped = s.replace('\'', "''");
    match engine {
        DatabaseEngine::Mssql => format!("N'{}'", escaped),
        // MySQL domyslnie traktuje \ jako escape
        DatabaseEngine::Mysql => format!("'{}'", escaped.replace('\\', "\\\\")),
        DatabaseEngine::Postgres => format!("'{}'", escaped),
    }
}

/// Literal SQL dla wartosci komorki (JSON z `QueryResult`) i typu kolumny.
pub fn sql_literal(engine: &DatabaseEngine, value: &Value, data_type: &str) -> String {
    match value {
        Value::Null => "NULL".to_string(),
        Value::Bool(b) => match engine {
            DatabaseEngine::Mssql => (if *b { "1" } else { "0" }).to_string(),
            _ => (if *b { "TRUE" } else { "FALSE" }).to_string(),
        },
        Value::Number(n) => n.to_string(),
        Value::String(s) => {
            if is_numeric_type(data_type) && is_plain_number(s) {
                return s.clone();
            }
            if is_binary_type(data_type) {
                let hex = s.strip_prefix("0x").or_else(|| s.strip_prefix("\\x"));
                if let Some(hex) = hex.filter(|h| h.chars().all(|c| c.is_ascii_hexdigit())) {
                    return match engine {
                        DatabaseEngine::Postgres => format!("'\\x{}'::bytea", hex),
                        _ => format!("0x{}", hex),
                    };
                }
            }
            quote_string(engine, s)
        }
        // json/jsonb, tablice — jako tekst JSON
        other => quote_string(engine, &other.to_string()),
    }
}

/// Jeden `INSERT` na wiersz. `table` wstawiany tak, jak podal uzytkownik (moze miec schemat i cudzyslowy).
pub fn insert_statements(
    engine: &DatabaseEngine,
    table: &str,
    columns: &[ColumnMeta],
    rows: &[Vec<Value>],
) -> String {
    let cols = columns
        .iter()
        .map(|c| quote_ident(engine, &c.name))
        .collect::<Vec<_>>()
        .join(", ");
    let mut out = String::new();
    for row in rows {
        let values = row
            .iter()
            .zip(columns)
            .map(|(v, c)| sql_literal(engine, v, &c.data_type))
            .collect::<Vec<_>>()
            .join(", ");
        out.push_str(&format!("INSERT INTO {} ({}) VALUES ({});\n", table, cols, values));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn col(name: &str, t: &str) -> ColumnMeta {
        ColumnMeta { name: name.into(), data_type: t.into() }
    }

    #[test]
    fn literals_per_engine() {
        let pg = DatabaseEngine::Postgres;
        let ms = DatabaseEngine::Mssql;
        let my = DatabaseEngine::Mysql;
        assert_eq!(sql_literal(&pg, &json!(null), "text"), "NULL");
        assert_eq!(sql_literal(&pg, &json!(true), "bool"), "TRUE");
        assert_eq!(sql_literal(&ms, &json!(true), "bit"), "1");
        assert_eq!(sql_literal(&pg, &json!("O'Hara"), "text"), "'O''Hara'");
        assert_eq!(sql_literal(&ms, &json!("zażółć"), "nvarchar"), "N'zażółć'");
        assert_eq!(sql_literal(&my, &json!("a\\b"), "varchar"), "'a\\\\b'");
        assert_eq!(sql_literal(&pg, &json!("12.50"), "numeric"), "12.50");
        assert_eq!(sql_literal(&pg, &json!("-1.5e10"), "numeric"), "-1.5e10");
        assert_eq!(sql_literal(&pg, &json!("NaN"), "numeric"), "'NaN'");
        assert_eq!(sql_literal(&pg, &json!("inf"), "float8"), "'inf'");
        assert_eq!(sql_literal(&pg, &json!("1;DROP"), "int4"), "'1;DROP'");
        assert_eq!(sql_literal(&pg, &json!("\\xdead"), "bytea"), "'\\xdead'::bytea");
        assert_eq!(sql_literal(&ms, &json!("0xBEEF"), "varbinary"), "0xBEEF");
        assert_eq!(sql_literal(&pg, &json!({"a": 1}), "jsonb"), "'{\"a\":1}'");
        assert_eq!(sql_literal(&pg, &json!("1 day"), "interval"), "'1 day'");
    }

    #[test]
    fn insert_rows() {
        let sql = insert_statements(
            &DatabaseEngine::Postgres,
            "public.users",
            &[col("id", "int4"), col("name", "text")],
            &[vec![json!(1), json!("Ann")], vec![json!(2), json!(null)]],
        );
        assert_eq!(
            sql,
            "INSERT INTO public.users (\"id\", \"name\") VALUES (1, 'Ann');\n\
             INSERT INTO public.users (\"id\", \"name\") VALUES (2, NULL);\n"
        );
    }
}
