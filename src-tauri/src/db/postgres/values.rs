//! Wartosci i typy PostgreSQL → JSON wyniku.

use serde_json::Value;
use tokio_postgres::types::{FromSql, Type};
use tokio_postgres::Row;

use super::ewkb::ewkb_to_wkt;

pub(super) fn pg_type_to_string(pg_type: &Type) -> String {
    match *pg_type {
        Type::BOOL => "boolean".to_string(),
        Type::INT2 => "smallint".to_string(),
        Type::INT4 => "integer".to_string(),
        Type::INT8 => "bigint".to_string(),
        Type::FLOAT4 => "real".to_string(),
        Type::FLOAT8 => "double precision".to_string(),
        Type::NUMERIC => "numeric".to_string(),
        Type::VARCHAR => "varchar".to_string(),
        Type::TEXT => "text".to_string(),
        Type::CHAR => "char".to_string(),
        Type::TIMESTAMP => "timestamp".to_string(),
        Type::TIMESTAMPTZ => "timestamptz".to_string(),
        Type::DATE => "date".to_string(),
        Type::TIME => "time".to_string(),
        Type::UUID => "uuid".to_string(),
        Type::JSON | Type::JSONB => "json".to_string(),
        Type::BYTEA => "bytea".to_string(),
        _ => pg_type.name().to_string(),
    }
}

pub(super) fn pg_value_to_json(row: &Row, idx: usize, pg_type: &Type) -> Value {
    match *pg_type {
        Type::BOOL => decode(row, idx, pg_type, Value::Bool),
        Type::INT2 => decode(row, idx, pg_type, |v: i16| v.into()),
        Type::INT4 => decode(row, idx, pg_type, |v: i32| v.into()),
        Type::INT8 => decode(row, idx, pg_type, |v: i64| v.into()),
        Type::FLOAT4 => decode(row, idx, pg_type, |v: f32| float_to_json(v as f64)),
        Type::FLOAT8 => decode(row, idx, pg_type, float_to_json),
        Type::NUMERIC => decode(row, idx, pg_type, |v: PgNumeric| Value::String(v.0)),
        Type::UUID => decode(row, idx, pg_type, |v: uuid::Uuid| Value::String(v.to_string())),
        Type::TIMESTAMP => decode(row, idx, pg_type, |v: chrono::NaiveDateTime| {
            Value::String(v.format("%Y-%m-%d %H:%M:%S%.f").to_string())
        }),
        Type::TIMESTAMPTZ => decode(row, idx, pg_type, |v: chrono::DateTime<chrono::Utc>| {
            Value::String(v.to_rfc3339())
        }),
        Type::DATE => decode(row, idx, pg_type, |v: chrono::NaiveDate| Value::String(v.to_string())),
        Type::TIME => decode(row, idx, pg_type, |v: chrono::NaiveTime| Value::String(v.to_string())),
        Type::BYTEA => decode(row, idx, pg_type, |v: &[u8]| Value::String(hex_string("\\x", v))),
        Type::JSON | Type::JSONB => decode(row, idx, pg_type, |v: Value| v),
        _ => decode(row, idx, pg_type, Value::String),
    }
}

/// Wartosc typu `T`; NULL tylko dla NULL z bazy. Wartosc, ktorej `T` nie obsluguje
/// (np. data `infinity`, typ rozszerzenia), idzie przez `raw_to_json`.
fn decode<'a, T: FromSql<'a>>(row: &'a Row, idx: usize, pg_type: &Type, to_json: impl FnOnce(T) -> Value) -> Value {
    match row.try_get::<_, Option<T>>(idx) {
        Ok(Some(v)) => to_json(v),
        Ok(None) => Value::Null,
        Err(_) => match row.try_get::<_, Option<RawPgBytes>>(idx) {
            Ok(Some(raw)) => Value::String(raw_to_string(pg_type, raw.0)),
            _ => Value::Null,
        },
    }
}

/// Tekst wartosci bez obslugiwanej konwersji: infinity dat, WKT PostGIS, inaczej bajty jako hex.
fn raw_to_string(pg_type: &Type, raw: &[u8]) -> String {
    let infinity = match *pg_type {
        Type::DATE => raw.try_into().ok().map(i32::from_be_bytes).and_then(|v| match v {
            i32::MAX => Some("infinity"),
            i32::MIN => Some("-infinity"),
            _ => None,
        }),
        Type::TIMESTAMP | Type::TIMESTAMPTZ => raw.try_into().ok().map(i64::from_be_bytes).and_then(|v| match v {
            i64::MAX => Some("infinity"),
            i64::MIN => Some("-infinity"),
            _ => None,
        }),
        _ => None,
    };
    if let Some(text) = infinity {
        return text.to_string();
    }
    if matches!(pg_type.name(), "geography" | "geometry") {
        if let Some(wkt) = ewkb_to_wkt(raw) {
            return wkt;
        }
    }
    hex_string("0x", raw)
}

/// JSON nie ma NaN ani nieskonczonosci — zapis jak w PostgreSQL.
fn float_to_json(v: f64) -> Value {
    match serde_json::Number::from_f64(v) {
        Some(n) => Value::Number(n),
        None if v.is_nan() => Value::String("NaN".into()),
        None if v > 0.0 => Value::String("Infinity".into()),
        None => Value::String("-Infinity".into()),
    }
}

/// Bajty jako hex w jednym buforze (duze `bytea` — bez alokacji na kazdy bajt).
fn hex_string(prefix: &str, bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(prefix.len() + bytes.len() * 2);
    out.push_str(prefix);
    for b in bytes {
        out.push(DIGITS[(b >> 4) as usize] as char);
        out.push(DIGITS[(b & 0xf) as usize] as char);
    }
    out
}

/// `numeric` jako tekst, bez utraty cyfr: typ dziesietny o stalej precyzji nie miesci
/// wartosci powyzej ~28 cyfr ani NaN/Infinity.
struct PgNumeric(String);

impl<'a> FromSql<'a> for PgNumeric {
    fn from_sql(_ty: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        numeric_to_string(raw).map(PgNumeric).ok_or_else(|| "invalid numeric value".into())
    }

    fn accepts(ty: &Type) -> bool {
        *ty == Type::NUMERIC
    }
}

/// Format binarny: liczba grup, waga pierwszej grupy (10000^waga), znak, cyfry po przecinku,
/// potem grupy po 4 cyfry (kazde pole 2 bajty).
fn numeric_to_string(raw: &[u8]) -> Option<String> {
    use std::fmt::Write;

    let field = |i: usize| Some(u16::from_be_bytes(raw.get(i * 2..i * 2 + 2)?.try_into().ok()?));
    let count = field(0)? as i32;
    let weight = field(1)? as i16 as i32;
    let sign = field(2)?;
    let scale = field(3)? as usize;
    match sign {
        0xC000 => return Some("NaN".into()),
        0xD000 => return Some("Infinity".into()),
        0xF000 => return Some("-Infinity".into()),
        _ => {}
    }
    if raw.len() != 8 + count as usize * 2 {
        return None;
    }
    // Grupy spoza zapisanych (zera na poczatku ulamka i na koncu) sa pomijane przez serwer
    let group = |i: i32| if (0..count).contains(&i) { field(4 + i as usize).unwrap_or(0) } else { 0 };

    let mut out = String::new();
    if sign == 0x4000 {
        out.push('-');
    }
    write!(out, "{}", if weight >= 0 { group(0) } else { 0 }).ok()?;
    for i in 1..=weight {
        write!(out, "{:04}", group(i)).ok()?;
    }
    if scale > 0 {
        out.push('.');
        let end = out.len() + scale;
        let mut i = weight + 1;
        while out.len() < end {
            write!(out, "{:04}", group(i)).ok()?;
            i += 1;
        }
        out.truncate(end);
    }
    Some(out)
}

/// Surowe bajty wartosci dowolnego typu.
pub(super) struct RawPgBytes<'a>(pub(super) &'a [u8]);

impl<'a> FromSql<'a> for RawPgBytes<'a> {
    fn from_sql(_ty: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        Ok(RawPgBytes(raw))
    }

    fn accepts(_ty: &Type) -> bool {
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn numeric(weight: i16, sign: u16, scale: u16, groups: &[u16]) -> String {
        let mut raw = Vec::new();
        for v in [groups.len() as u16, weight as u16, sign, scale].iter().chain(groups) {
            raw.extend(v.to_be_bytes());
        }
        numeric_to_string(&raw).unwrap()
    }

    #[test]
    fn numeric_keeps_every_digit_and_scale() {
        assert_eq!(numeric(0, 0, 0, &[]), "0");
        assert_eq!(numeric(0, 0, 2, &[]), "0.00");
        assert_eq!(numeric(0, 0, 6, &[3950, 1234, 5600]), "3950.123456");
        assert_eq!(numeric(0, 0x4000, 2, &[1, 5000]), "-1.50");
        assert_eq!(numeric(-1, 0, 4, &[5]), "0.0005");
        assert_eq!(numeric(-2, 0, 8, &[12]), "0.00000012");
        // Zera na koncu czesci calkowitej nie sa przesylane
        assert_eq!(numeric(2, 0, 0, &[7]), "700000000");
        // 40 cyfr
        assert_eq!(numeric(9, 0, 0, &[1234; 10]), "1234".repeat(10));
    }

    #[test]
    fn numeric_special_values() {
        assert_eq!(numeric(0, 0xC000, 0, &[]), "NaN");
        assert_eq!(numeric(0, 0xD000, 0, &[]), "Infinity");
        assert_eq!(numeric(0, 0xF000, 0, &[]), "-Infinity");
        assert_eq!(numeric_to_string(&[0, 2, 0, 0, 0, 0, 0, 0, 0, 1]), None);
    }

    #[test]
    fn infinite_dates_are_not_null() {
        // Konwersja chrono odrzuca te wartosci — trafiaja do raw_to_string
        let max = i64::MAX.to_be_bytes();
        assert!(<chrono::NaiveDateTime as FromSql>::from_sql(&Type::TIMESTAMP, &max).is_err());
        assert!(<chrono::DateTime<chrono::Utc> as FromSql>::from_sql(&Type::TIMESTAMPTZ, &max).is_err());
        assert!(<chrono::NaiveDate as FromSql>::from_sql(&Type::DATE, &i32::MAX.to_be_bytes()).is_err());
        assert!(<chrono::NaiveDate as FromSql>::from_sql(&Type::DATE, &i32::MIN.to_be_bytes()).is_err());

        assert_eq!(raw_to_string(&Type::TIMESTAMP, &max), "infinity");
        assert_eq!(raw_to_string(&Type::TIMESTAMPTZ, &i64::MIN.to_be_bytes()), "-infinity");
        assert_eq!(raw_to_string(&Type::DATE, &i32::MAX.to_be_bytes()), "infinity");
    }

    #[test]
    fn floats_and_hex() {
        assert_eq!(float_to_json(1.5), serde_json::json!(1.5));
        assert_eq!(float_to_json(f64::NAN), "NaN");
        assert_eq!(float_to_json(f64::NEG_INFINITY), "-Infinity");
        assert_eq!(hex_string("\\x", &[0, 0x0f, 0xff]), "\\x000fff");
    }
}
