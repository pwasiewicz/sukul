//! Postep wykonywanego zapytania karty: liczba wierszy odebranych z serwera.
//! Silnik zwieksza licznik w petli strumienia, komenda `execute_query` co chwile
//! odczytuje go i wysyla zdarzenie `query-progress` (pasek postepu w UI).

use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Debug, Default)]
pub struct QueryProgress {
    rows: AtomicU64,
}

impl QueryProgress {
    /// Wiersz odebrany z serwera — takze ponad limit `max_rows` (MSSQL/MySQL doczytuja
    /// i odrzucaja reszte), bo wlasnie wtedy widac, na co zapytanie jeszcze czeka.
    pub fn add_row(&self) {
        self.rows.fetch_add(1, Ordering::Relaxed);
    }

    pub fn rows(&self) -> u64 {
        self.rows.load(Ordering::Relaxed)
    }
}
