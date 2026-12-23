//! Wersja programu/serwera jako wartosc porownywalna (zamiast liczb w roznych skalach).

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct Version {
    pub major: u32,
    pub minor: u32,
    pub patch: u32,
}

impl Version {
    pub const fn new(major: u32, minor: u32, patch: u32) -> Self {
        Version { major, minor, patch }
    }

    /// Wiodace `X.Y.Z` z tekstu: "8.0.36-27" → 8.0.36, "18beta1" → 18.0.0, "16.2" → 16.2.0.
    /// `None`, gdy tekst nie zaczyna sie od cyfry.
    pub fn parse_dotted(text: &str) -> Option<Self> {
        let numeric: String = text.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
        let mut parts = numeric.split('.').map(|p| p.parse::<u32>().ok());
        let major = parts.next()??;
        let minor = parts.next().flatten().unwrap_or(0);
        let patch = parts.next().flatten().unwrap_or(0);
        Some(Version::new(major, minor, patch))
    }

    /// PostgreSQL `server_version_num`: 160002 → 16.2, 90624 → 9.6.24.
    pub fn from_pg_num(n: i64) -> Self {
        let n = n.max(0) as u32;
        if n >= 100_000 {
            Version::new(n / 10_000, n % 10_000, 0)
        } else {
            Version::new(n / 10_000, n / 100 % 100, n % 100)
        }
    }

    /// Wersja glowna PostgreSQL: od 10 jedna liczba (16.2 → 16), wczesniej dwie (9.6.24 → 9.6).
    pub fn pg_major(self) -> Self {
        if self.major >= 10 {
            Version::new(self.major, 0, 0)
        } else {
            Version::new(self.major, self.minor, 0)
        }
    }

    /// Bez poprawek: 8.0.36 → 8.0.
    pub fn major_minor(self) -> Self {
        Version::new(self.major, self.minor, 0)
    }

    /// "16" dla PostgreSQL 10+, "9.6" wczesniej.
    pub fn pg_major_label(self) -> String {
        if self.major >= 10 {
            self.major.to_string()
        } else {
            format!("{}.{}", self.major, self.minor)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_dotted() {
        assert_eq!(Version::parse_dotted("8.0.36-27"), Some(Version::new(8, 0, 36)));
        assert_eq!(Version::parse_dotted("16.2"), Some(Version::new(16, 2, 0)));
        assert_eq!(Version::parse_dotted("18beta1"), Some(Version::new(18, 0, 0)));
        assert_eq!(Version::parse_dotted("beta"), None);
    }

    #[test]
    fn pg_numbers_and_majors() {
        assert_eq!(Version::from_pg_num(160_002), Version::new(16, 2, 0));
        assert_eq!(Version::from_pg_num(90_624), Version::new(9, 6, 24));
        assert_eq!(Version::new(16, 2, 0).pg_major(), Version::new(16, 0, 0));
        assert_eq!(Version::new(9, 6, 24).pg_major(), Version::new(9, 6, 0));
        assert_eq!(Version::new(9, 6, 24).pg_major_label(), "9.6");
        assert!(Version::new(10, 0, 0) > Version::new(9, 6, 24));
    }
}
