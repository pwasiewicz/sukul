//! Odbior wierszy wykonywanego zapytania karty: limit wierszy na result set i postep
//! (liczba wierszy odebranych z serwera). Silnik oddaje kazdy wiersz do `RowSink`,
//! komenda `execute_query` co chwile odczytuje `QueryProgress` i wysyla zdarzenie
//! `QUERY_PROGRESS_EVENT` (licznik w UI).

use std::sync::atomic::{AtomicU64, Ordering};

/// Nazwa zdarzenia z postepem — ta sama w `src/utils/queryProgress.ts`.
pub const QUERY_PROGRESS_EVENT: &str = "query-progress";

#[derive(Debug, Default)]
pub struct QueryProgress {
    rows: AtomicU64,
}

impl QueryProgress {
    fn add_row(&self) {
        self.rows.fetch_add(1, Ordering::Relaxed);
    }

    pub fn rows(&self) -> u64 {
        self.rows.load(Ordering::Relaxed)
    }
}

/// Zasady odbioru wierszy jednego wykonania — wspolne dla silnikow, zeby zaden nie
/// zapomnial o liczniku ani nie liczyl limitu inaczej.
pub struct RowSink<'a> {
    max_rows: usize,
    progress: &'a QueryProgress,
}

impl<'a> RowSink<'a> {
    pub fn new(max_rows: usize, progress: &'a QueryProgress) -> Self {
        Self { max_rows, progress }
    }

    /// Wiersz odebrany z serwera. Liczony zawsze — takze ponad limit (MSSQL/MySQL doczytuja
    /// i odrzucaja reszte, wlasnie wtedy widac, na co zapytanie jeszcze czeka). W limicie
    /// `convert` zamienia go na JSON i dopisuje do `rows`; ponad limit wiersz jest odrzucany
    /// bez konwersji, `truncated` = true i wynik `false` (PG moze wtedy porzucic strumien).
    pub fn accept(
        &self,
        rows: &mut Vec<Vec<serde_json::Value>>,
        truncated: &mut bool,
        convert: impl FnOnce() -> Vec<serde_json::Value>,
    ) -> bool {
        self.progress.add_row();
        if rows.len() >= self.max_rows {
            *truncated = true;
            return false;
        }
        rows.push(convert());
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_every_row_but_keeps_only_limit() {
        let progress = QueryProgress::default();
        let sink = RowSink::new(2, &progress);
        let (mut rows, mut truncated) = (Vec::new(), false);
        let mut converted = 0;
        let accepted: Vec<bool> = (0..4)
            .map(|i| {
                sink.accept(&mut rows, &mut truncated, || {
                    converted += 1;
                    vec![serde_json::json!(i)]
                })
            })
            .collect();
        assert_eq!(accepted, [true, true, false, false]);
        assert_eq!(rows.len(), 2);
        assert_eq!(converted, 2, "rows over the limit are not converted");
        assert!(truncated);
        assert_eq!(progress.rows(), 4);
    }

    #[test]
    fn not_truncated_within_limit() {
        let progress = QueryProgress::default();
        let sink = RowSink::new(5, &progress);
        let (mut rows, mut truncated) = (Vec::new(), false);
        sink.accept(&mut rows, &mut truncated, Vec::new);
        assert!(!truncated);
        assert_eq!(progress.rows(), 1);
    }
}
