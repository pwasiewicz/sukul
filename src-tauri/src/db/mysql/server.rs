//! Odmiana i wersja serwera MySQL/MariaDB - jedno pojecie dla backupu i monitora aktywnosci.
//! (Katalog kont `security::Flavor` sprawdza istnienie kolumn/tabel - to osobna sprawa.)

use mysql_async::prelude::*;
use mysql_async::Conn;

use super::{map_mysql_error, MysqlBackend};
use crate::db::types::DbError;
use crate::dump::Flavor;
use crate::version::Version;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ServerInfo {
    pub flavor: Flavor,
    pub version: Version,
    /// Wersja do pokazania ("10.11.6").
    pub label: String,
}

impl ServerInfo {
    /// `VERSION()` → odmiana i wersja. MariaDB 10.x przez replikacje potrafi zglaszac
    /// "5.5.5-10.11.6-MariaDB".
    pub fn parse(full: &str) -> Self {
        let flavor = if full.to_ascii_lowercase().contains("mariadb") { Flavor::MariaDB } else { Flavor::MySQL };
        let version = full.strip_prefix("5.5.5-").unwrap_or(full);
        let label: String = version.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
        ServerInfo { flavor, version: Version::parse_dotted(version).unwrap_or(Version::new(0, 0, 0)), label }
    }

    /// MySQL (nie MariaDB) co najmniej w tej wersji.
    pub fn is_mysql_at_least(&self, major: u32, minor: u32, patch: u32) -> bool {
        self.flavor == Flavor::MySQL && self.version >= Version::new(major, minor, patch)
    }
}

impl MysqlBackend {
    /// Odmiana i wersja serwera, raz na polaczenie.
    pub(super) async fn server_info(&self, conn: &mut Conn) -> Result<&ServerInfo, DbError> {
        self.server_info
            .get_or_try_init(|| async {
                let full: Option<String> = conn.query_first("SELECT VERSION()").await.map_err(map_mysql_error)?;
                Ok(ServerInfo::parse(&full.unwrap_or_default()))
            })
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_flavor_and_version() {
        let s = ServerInfo::parse("5.5.5-10.11.6-MariaDB-1:10.11.6+maria~ubu2204");
        assert_eq!((s.flavor, s.version, s.label.as_str()), (Flavor::MariaDB, Version::new(10, 11, 6), "10.11.6"));
        assert!(!s.is_mysql_at_least(8, 0, 0));
        let s = ServerInfo::parse("8.0.36-0ubuntu0.22.04.1");
        assert_eq!((s.flavor, s.version), (Flavor::MySQL, Version::new(8, 0, 36)));
        assert!(s.is_mysql_at_least(8, 0, 22));
        assert!(!ServerInfo::parse("8.0.21").is_mysql_at_least(8, 0, 22));
        assert!(ServerInfo::parse("10.0.1").is_mysql_at_least(8, 0, 0));
    }
}
