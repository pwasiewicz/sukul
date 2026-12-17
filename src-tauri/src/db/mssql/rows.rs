//! Odczyt wierszy tiberius po nazwie kolumny, odporny na typ (smallint/int/numeric...),
//! i zbieranie wielu zestawow wynikow z jednego batcha.

use tiberius::Row;

use super::MssqlClient;

pub(super) fn col_str(row: &Row, col: &str) -> Option<String> {
    row.try_get::<&str, _>(col).ok().flatten().map(|s| s.to_string())
}

pub(super) fn col_num(row: &Row, col: &str) -> Option<f64> {
    if let Ok(Some(v)) = row.try_get::<u8, _>(col) {
        return Some(v as f64);
    }
    if let Ok(Some(v)) = row.try_get::<i16, _>(col) {
        return Some(v as f64);
    }
    if let Ok(Some(v)) = row.try_get::<i32, _>(col) {
        return Some(v as f64);
    }
    if let Ok(Some(v)) = row.try_get::<i64, _>(col) {
        return Some(v as f64);
    }
    if let Ok(Some(v)) = row.try_get::<f64, _>(col) {
        return Some(v);
    }
    if let Ok(Some(v)) = row.try_get::<tiberius::numeric::Numeric, _>(col) {
        return Some(v.value() as f64 / 10f64.powi(v.scale() as i32));
    }
    None
}

pub(super) fn col_bool(row: &Row, col: &str) -> bool {
    if let Ok(Some(v)) = row.try_get::<bool, _>(col) {
        return v;
    }
    col_num(row, col).is_some_and(|v| v != 0.0)
}

pub(super) fn col_date(row: &Row, col: &str) -> Option<String> {
    row.try_get::<chrono::NaiveDateTime, _>(col)
        .ok()
        .flatten()
        .map(|d| d.format("%Y-%m-%d %H:%M:%S").to_string())
}

pub(super) async fn first_result(client: &mut MssqlClient, sql: &str) -> Result<Vec<Row>, tiberius::error::Error> {
    client.query(sql, &[]).await?.into_first_result().await
}

/// Wyniki zapytania jako zestawy (nowy zestaw na kazde Metadata, takze pusty).
pub(super) async fn result_sets(stream: tiberius::QueryStream<'_>) -> Result<Vec<Vec<Row>>, tiberius::error::Error> {
    use futures_util::TryStreamExt;
    let mut sets: Vec<Vec<Row>> = Vec::new();
    let mut stream = stream;
    while let Some(item) = stream.try_next().await? {
        match item {
            tiberius::QueryItem::Metadata(_) => sets.push(Vec::new()),
            tiberius::QueryItem::Row(row) => {
                if let Some(last) = sets.last_mut() {
                    last.push(row);
                }
            }
        }
    }
    Ok(sets)
}

