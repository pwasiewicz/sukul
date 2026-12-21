//! Konta i role MySQL/MariaDB (folder Security: Users / Roles).
//!
//! Kolumny `mysql.user` roznia sie miedzy MySQL i MariaDB (i wersjami) - zapytanie
//! skladane wg tego, co jest w katalogu (`Flavor`, raz na polaczenie). Role: MySQL 8
//! `mysql.role_edges`, MariaDB `mysql.roles_mapping`. Nazwy w zapytaniach jako literaly
//! hex (jak w details.rs). Okno wlasciwosci - jeden wsad (jedna runda przez tunel).

use async_trait::async_trait;
use mysql_async::prelude::*;
use mysql_async::{Conn, Row};

use super::details::{literal, num, opt, s};
use super::{map_mysql_error, MysqlBackend};
use crate::db::security::{
    alter_statements, drop_statements, failed_at, parse_schema_pattern, verified_original, MysqlAccount,
    MysqlRoleRef, MysqlSchemaAccess, PasswordChange, Principal, PrincipalEditor, PrincipalItem, PrincipalRef,
    Privilege, ScriptOpts, Secret, SecurityAdmin, SecurityFolder, SecurityOptions, Statement,
};
use crate::db::types::DbError;

const ENGINE: &str = "MySQL";

const GLOBAL_PRIVILEGES: [&str; 28] = [
    "SELECT",
    "INSERT",
    "UPDATE",
    "DELETE",
    "CREATE",
    "DROP",
    "ALTER",
    "INDEX",
    "REFERENCES",
    "CREATE VIEW",
    "SHOW VIEW",
    "CREATE ROUTINE",
    "ALTER ROUTINE",
    "EXECUTE",
    "TRIGGER",
    "EVENT",
    "CREATE TEMPORARY TABLES",
    "LOCK TABLES",
    "CREATE USER",
    "PROCESS",
    "RELOAD",
    "SHUTDOWN",
    "FILE",
    "SHOW DATABASES",
    "SUPER",
    "REPLICATION CLIENT",
    "REPLICATION SLAVE",
    "CREATE TABLESPACE",
];

/// Tylko MySQL 8.
const MYSQL8_PRIVILEGES: [&str; 2] = ["CREATE ROLE", "DROP ROLE"];

const SCHEMA_PRIVILEGES: [&str; 18] = [
    "SELECT",
    "INSERT",
    "UPDATE",
    "DELETE",
    "CREATE",
    "DROP",
    "ALTER",
    "INDEX",
    "REFERENCES",
    "CREATE VIEW",
    "SHOW VIEW",
    "CREATE ROUTINE",
    "ALTER ROUTINE",
    "EXECUTE",
    "TRIGGER",
    "EVENT",
    "CREATE TEMPORARY TABLES",
    "LOCK TABLES",
];

/// Co jest w katalogu tego serwera.
pub(super) struct Flavor {
    mariadb: bool,
    has_locked: bool,
    has_is_role: bool,
    has_auth_string: bool,
    has_plugin: bool,
    role_edges: bool,
    roles_mapping: bool,
}

impl Flavor {
    /// User, Host, zablokowane, rola, wtyczka.
    fn user_select(&self) -> String {
        let locked = if self.has_locked { "account_locked = 'Y'" } else { "0" };
        // MySQL 8 nie ma is_role: CREATE ROLE = konto zablokowane bez hasla
        let is_role = if self.has_is_role {
            "is_role = 'Y'"
        } else if self.has_locked && self.has_auth_string {
            "account_locked = 'Y' AND authentication_string = ''"
        } else {
            "0"
        };
        let plugin = if self.has_plugin { "plugin" } else { "NULL" };
        format!("SELECT User, Host, ({locked}) + 0, ({is_role}) + 0, {plugin} FROM mysql.user")
    }
}

async fn read_flavor(conn: &mut Conn) -> Result<Flavor, DbError> {
    let column = |c: &str| {
        format!(
            "(SELECT COUNT(*) FROM information_schema.COLUMNS \
              WHERE TABLE_SCHEMA = 'mysql' AND TABLE_NAME = 'user' AND COLUMN_NAME = '{c}')"
        )
    };
    let table = |t: &str| {
        format!("(SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'mysql' AND TABLE_NAME = '{t}')")
    };
    let sql = format!(
        "SELECT VERSION(), {}, {}, {}, {}, {}, {}",
        column("account_locked"),
        column("is_role"),
        column("authentication_string"),
        column("plugin"),
        table("role_edges"),
        table("roles_mapping"),
    );
    let row: Row = conn
        .query_first(sql)
        .await
        .map_err(map_mysql_error)?
        .ok_or_else(|| DbError::from("Failed to read server version".to_string()))?;
    Ok(Flavor {
        mariadb: s(&row, 0).to_lowercase().contains("mariadb"),
        has_locked: num(&row, 1) > 0,
        has_is_role: num(&row, 2) > 0,
        has_auth_string: num(&row, 3) > 0,
        has_plugin: num(&row, 4) > 0,
        role_edges: num(&row, 5) > 0,
        roles_mapping: num(&row, 6) > 0,
    })
}

/// Konta systemowe (MySQL 8: mysql.sys, mysql.session...; MariaDB: mariadb.sys).
fn is_builtin(name: &str) -> bool {
    name.starts_with("mysql.") || name == "mariadb.sys"
}

/// GRANTEE w INFORMATION_SCHEMA: `'user'@'host'`, rola MariaDB `'role'`.
fn grantee(name: &str, host: &str) -> String {
    if host.is_empty() {
        format!("'{name}'")
    } else {
        format!("'{name}'@'{host}'")
    }
}

fn privileges(list: &[&str]) -> Vec<Privilege> {
    list.iter().filter_map(|p| Privilege::try_from(*p).ok()).collect()
}

impl MysqlBackend {
    /// Katalog kont serwera - odczytany raz na polaczenie.
    async fn flavor(&self, conn: &mut Conn) -> Result<&Flavor, DbError> {
        self.security_flavor.get_or_try_init(|| read_flavor(conn)).await
    }

    async fn run_security(&self, conn: &mut Conn, statements: &[Statement]) -> Result<(), DbError> {
        for (applied, stmt) in statements.iter().filter(|s| !s.is_comment()).enumerate() {
            conn.query_drop(stmt.sql())
                .await
                .map_err(|e| failed_at(map_mysql_error(e), stmt, applied, false))?;
        }
        Ok(())
    }
}

#[async_trait]
impl SecurityAdmin for MysqlBackend {
    async fn list(&self, folder: &SecurityFolder) -> Result<Vec<PrincipalItem>, DbError> {
        let roles = match folder {
            SecurityFolder::Users => false,
            SecurityFolder::Roles => true,
            other => return Err(other.unsupported(ENGINE)),
        };
        let mut conn = self.pool.get_conn().await.map_err(map_mysql_error)?;
        let sql = format!("{} ORDER BY User, Host", self.flavor(&mut conn).await?.user_select());
        let rows: Vec<Row> = conn.query(sql).await.map_err(map_mysql_error)?;
        Ok(rows
            .iter()
            .filter(|r| (num(r, 3) > 0) == roles)
            .map(|r| {
                let name = s(r, 0);
                let locked = !roles && num(r, 2) > 0;
                PrincipalItem {
                    builtin: is_builtin(&name),
                    name,
                    host: Some(s(r, 1)),
                    detail: locked.then(|| "locked".to_string()),
                    disabled: locked,
                }
            })
            .collect())
    }

    async fn load(&self, target: &PrincipalRef) -> Result<PrincipalEditor, DbError> {
        let is_role = match target.folder {
            SecurityFolder::Users => false,
            SecurityFolder::Roles => true,
            ref other => return Err(other.unsupported(ENGINE)),
        };
        let mut conn = self.pool.get_conn().await.map_err(map_mysql_error)?;
        let f = self.flavor(&mut conn).await?;
        let has_roles = f.role_edges || f.roles_mapping;

        let name = target.name.clone().unwrap_or_default();
        let host = target.host.clone().unwrap_or_else(|| if is_role && f.mariadb { String::new() } else { "%".into() });
        let existing = target.name.is_some();

        // Jeden wsad: konta, bazy, partial_revokes (czy `_`/`%` w GRANT sa wzorcem),
        // potem - dla istniejacego - uprawnienia i role
        let mut sql = format!(
            "{} ORDER BY User, Host; SHOW DATABASES; SHOW GLOBAL VARIABLES LIKE 'partial_revokes'",
            f.user_select()
        );
        if existing {
            // Rola MariaDB (pusty host): GRANTEE w obu postaciach, zaleznie od wersji
            let g = if host.is_empty() {
                format!("({}, {})", literal(&grantee(&name, "")), literal(&format!("'{name}'@''")))
            } else {
                format!("({})", literal(&grantee(&name, &host)))
            };
            sql.push_str(&format!(
                "; SELECT PRIVILEGE_TYPE, IS_GRANTABLE FROM information_schema.USER_PRIVILEGES WHERE GRANTEE IN {g}; \
                 SELECT TABLE_SCHEMA, PRIVILEGE_TYPE FROM information_schema.SCHEMA_PRIVILEGES WHERE GRANTEE IN {g} \
                 ORDER BY TABLE_SCHEMA"
            ));
            let (u, h) = (literal(&name), literal(&host));
            if f.role_edges {
                sql.push_str(&format!(
                    "; SELECT FROM_USER, FROM_HOST FROM mysql.role_edges WHERE TO_USER = {u} AND TO_HOST = {h} \
                     ORDER BY FROM_USER, FROM_HOST"
                ));
            } else if f.roles_mapping {
                sql.push_str(&format!(
                    "; SELECT Role, '' FROM mysql.roles_mapping WHERE User = {u} AND Host = {h} ORDER BY Role"
                ));
            }
        }

        let mut result = conn.query_iter(sql).await.map_err(map_mysql_error)?;
        let accounts: Vec<Row> = result.collect().await.map_err(map_mysql_error)?;
        let database_rows: Vec<Row> = result.collect().await.map_err(map_mysql_error)?;
        let variable_rows: Vec<Row> = result.collect().await.map_err(map_mysql_error)?;
        let (global_rows, schema_rows, role_rows): (Vec<Row>, Vec<Row>, Vec<Row>) = if existing {
            let global = result.collect().await.map_err(map_mysql_error)?;
            let schema = result.collect().await.map_err(map_mysql_error)?;
            let roles = if has_roles { result.collect().await.map_err(map_mysql_error)? } else { Vec::new() };
            (global, schema, roles)
        } else {
            Default::default()
        };
        drop(result);

        // partial_revokes=ON (MySQL 8): niecytowane `_`/`%` sa doslowne
        let wildcards = !variable_rows.first().is_some_and(|r| s(r, 1).eq_ignore_ascii_case("ON"));

        let mut global_privileges = privileges(&GLOBAL_PRIVILEGES);
        if !f.mariadb {
            global_privileges.extend(privileges(&MYSQL8_PRIVILEGES));
        }
        let options = SecurityOptions::MysqlAccount {
            databases: database_rows.iter().map(|r| s(r, 0)).filter(|d| d != "information_schema").collect(),
            roles: accounts
                .iter()
                .filter(|r| num(r, 3) > 0 && !(s(r, 0) == name && s(r, 1) == host))
                .map(|r| MysqlRoleRef { name: s(r, 0), host: s(r, 1) })
                .collect(),
            global_privileges,
            schema_privileges: privileges(&SCHEMA_PRIVILEGES),
            supports_roles: has_roles,
        };

        let mut account = MysqlAccount {
            name: name.clone(),
            host: host.clone(),
            is_role,
            mariadb: f.mariadb,
            ..Default::default()
        };
        if existing {
            let row = accounts
                .iter()
                .find(|r| s(r, 0) == name && s(r, 1) == host)
                .ok_or_else(|| DbError::from(format!("Account {} not found", grantee(&name, &host))))?;
            account.locked = num(row, 2) > 0;
            account.plugin = opt(row, 4);

            for r in &global_rows {
                if s(r, 1) == "YES" {
                    account.grant_option = true;
                }
                let privilege = s(r, 0);
                if privilege != "USAGE" {
                    account.global_privileges.extend(Privilege::try_from(privilege).ok());
                }
            }
            for r in &schema_rows {
                let (database, pattern) = parse_schema_pattern(&s(r, 0), wildcards);
                let Ok(privilege) = Privilege::try_from(s(r, 1)) else { continue };
                match account.schemas.iter_mut().find(|x| x.database == database && x.pattern == pattern) {
                    Some(x) => x.privileges.push(privilege),
                    None => account.schemas.push(MysqlSchemaAccess { database, pattern, privileges: vec![privilege] }),
                }
            }
            account.roles = role_rows.iter().map(|r| MysqlRoleRef { name: s(r, 0), host: s(r, 1) }).collect();
        }

        Ok(PrincipalEditor { principal: Principal::MysqlAccount(account), options, is_new: !existing })
    }

    /// Haslo w literale zalezy od NO_BACKSLASH_ESCAPES - sprawdzane na tym samym polaczeniu.
    async fn apply(
        &self,
        original: Option<&Principal>,
        desired: &Principal,
        password: Option<&Secret>,
    ) -> Result<(), DbError> {
        let current = verified_original(self, original).await?;
        let mut conn = self.pool.get_conn().await.map_err(map_mysql_error)?;
        let mode: Option<String> = conn.query_first("SELECT @@SESSION.sql_mode").await.map_err(map_mysql_error)?;
        let opts = ScriptOpts {
            no_backslash_escapes: mode.is_some_and(|m| m.to_uppercase().contains("NO_BACKSLASH_ESCAPES")),
        };
        let statements = alter_statements(current.as_ref(), desired, PasswordChange::from_option(password), &opts)?;
        self.run_security(&mut conn, &statements).await
    }

    async fn drop_principal(&self, target: &PrincipalRef) -> Result<(), DbError> {
        let statements = drop_statements(target)?;
        let mut conn = self.pool.get_conn().await.map_err(map_mysql_error)?;
        self.run_security(&mut conn, &statements).await
    }
}
