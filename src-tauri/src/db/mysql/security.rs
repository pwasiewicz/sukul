//! Konta i role MySQL/MariaDB (folder Security: Users / Roles).
//!
//! Kolumny `mysql.user` roznia sie miedzy MySQL i MariaDB (i wersjami) - zapytanie
//! skladane wg tego, co jest w katalogu. Role: MySQL 8 `mysql.role_edges`, MariaDB
//! `mysql.roles_mapping`. Nazwy w zapytaniach jako literaly hex (jak w details.rs).

use mysql_async::prelude::*;
use mysql_async::{Conn, Row};

use super::details::{literal, num, opt, s};
use super::{map_mysql_error, MysqlBackend};
use crate::db::security::{
    alter_statements, drop_statements, failed_at, is_comment, MysqlAccount, MysqlRoleRef, MysqlSchemaAccess,
    Principal, PrincipalEditor, PrincipalItem, PrincipalRef, ScriptOpts, SecurityFolder, SecurityOptions,
};
use crate::db::types::DbError;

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
struct Flavor {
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

async fn flavor(conn: &mut Conn) -> Result<Flavor, DbError> {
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

impl MysqlBackend {
    pub(super) async fn mysql_security_list(&self, folder: SecurityFolder) -> Result<Vec<PrincipalItem>, DbError> {
        let roles = match folder {
            SecurityFolder::Users => false,
            SecurityFolder::Roles => true,
            _ => return Err(DbError::from("This folder is not available for MySQL".to_string())),
        };
        let mut conn = self.pool.get_conn().await.map_err(map_mysql_error)?;
        let f = flavor(&mut conn).await?;
        let rows: Vec<Row> = conn
            .query(format!("{} ORDER BY User, Host", f.user_select()))
            .await
            .map_err(map_mysql_error)?;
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

    pub(super) async fn mysql_security_load(&self, target: &PrincipalRef) -> Result<PrincipalEditor, DbError> {
        let is_role = match target.folder {
            SecurityFolder::Users => false,
            SecurityFolder::Roles => true,
            _ => return Err(DbError::from("This folder is not available for MySQL".to_string())),
        };
        let mut conn = self.pool.get_conn().await.map_err(map_mysql_error)?;
        let f = flavor(&mut conn).await?;

        let accounts: Vec<Row> = conn
            .query(format!("{} ORDER BY User, Host", f.user_select()))
            .await
            .map_err(map_mysql_error)?;
        let databases: Vec<String> = conn.query("SHOW DATABASES").await.map_err(map_mysql_error)?;

        let mut global_privileges: Vec<String> = GLOBAL_PRIVILEGES.iter().map(|p| p.to_string()).collect();
        if !f.mariadb {
            global_privileges.extend(MYSQL8_PRIVILEGES.iter().map(|p| p.to_string()));
        }
        let name = target.name.clone().unwrap_or_default();
        let host = target.host.clone().unwrap_or_else(|| if is_role && f.mariadb { String::new() } else { "%".into() });
        let options = SecurityOptions {
            databases: databases.into_iter().filter(|d| d != "information_schema").collect(),
            mysql_roles: accounts
                .iter()
                .filter(|r| num(r, 3) > 0 && !(s(r, 0) == name && s(r, 1) == host))
                .map(|r| MysqlRoleRef { name: s(r, 0), host: s(r, 1) })
                .collect(),
            global_privileges,
            schema_privileges: SCHEMA_PRIVILEGES.iter().map(|p| p.to_string()).collect(),
            supports_roles: f.role_edges || f.roles_mapping,
            ..Default::default()
        };

        let mut account = MysqlAccount {
            name: name.clone(),
            host: host.clone(),
            is_role,
            mariadb: f.mariadb,
            ..Default::default()
        };
        if target.name.is_some() {
            let row = accounts
                .iter()
                .find(|r| s(r, 0) == name && s(r, 1) == host)
                .ok_or_else(|| DbError::from(format!("Account {} not found", grantee(&name, &host))))?;
            account.locked = num(row, 2) > 0;
            account.plugin = opt(row, 4);

            // Rola MariaDB (pusty host): GRANTEE w obu postaciach, zaleznie od wersji
            let g = if host.is_empty() {
                format!("({}, {})", literal(&grantee(&name, "")), literal(&format!("'{name}'@''")))
            } else {
                format!("({})", literal(&grantee(&name, &host)))
            };
            let mut sql = format!(
                "SELECT PRIVILEGE_TYPE, IS_GRANTABLE FROM information_schema.USER_PRIVILEGES WHERE GRANTEE IN {g}; \
                 SELECT TABLE_SCHEMA, PRIVILEGE_TYPE FROM information_schema.SCHEMA_PRIVILEGES WHERE GRANTEE IN {g} \
                 ORDER BY TABLE_SCHEMA"
            );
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
            let mut result = conn.query_iter(sql).await.map_err(map_mysql_error)?;
            let global_rows: Vec<Row> = result.collect().await.map_err(map_mysql_error)?;
            let schema_rows: Vec<Row> = result.collect().await.map_err(map_mysql_error)?;
            let role_rows: Vec<Row> = if f.role_edges || f.roles_mapping {
                result.collect().await.map_err(map_mysql_error)?
            } else {
                Vec::new()
            };
            drop(result);

            for r in &global_rows {
                let privilege = s(r, 0);
                if s(r, 1) == "YES" {
                    account.grant_option = true;
                }
                if privilege != "USAGE" {
                    account.global_privileges.push(privilege);
                }
            }
            for r in &schema_rows {
                let db = s(r, 0);
                if account.schemas.last().is_none_or(|x| x.database != db) {
                    account.schemas.push(MysqlSchemaAccess { database: db, privileges: Vec::new() });
                }
                account.schemas.last_mut().expect("pushed above").privileges.push(s(r, 1));
            }
            account.roles = role_rows.iter().map(|r| MysqlRoleRef { name: s(r, 0), host: s(r, 1) }).collect();
        }

        Ok(PrincipalEditor { principal: Principal::MysqlAccount(account), options, is_new: target.name.is_none() })
    }

    async fn mysql_security_run(&self, conn: &mut Conn, statements: &[String]) -> Result<(), DbError> {
        for (applied, stmt) in statements.iter().filter(|s| !is_comment(s)).enumerate() {
            conn.query_drop(stmt.as_str())
                .await
                .map_err(|e| failed_at(map_mysql_error(e), stmt, applied, false))?;
        }
        Ok(())
    }

    /// Haslo w literale zalezy od NO_BACKSLASH_ESCAPES - sprawdzane na tym samym polaczeniu.
    pub(super) async fn mysql_security_apply(
        &self,
        original: Option<&Principal>,
        desired: &Principal,
    ) -> Result<(), DbError> {
        let mut conn = self.pool.get_conn().await.map_err(map_mysql_error)?;
        let mode: Option<String> = conn.query_first("SELECT @@SESSION.sql_mode").await.map_err(map_mysql_error)?;
        let opts = ScriptOpts {
            mask_passwords: false,
            no_backslash_escapes: mode.is_some_and(|m| m.to_uppercase().contains("NO_BACKSLASH_ESCAPES")),
        };
        let statements = alter_statements(original, desired, &opts)?;
        self.mysql_security_run(&mut conn, &statements).await
    }

    pub(super) async fn mysql_security_drop(&self, target: &PrincipalRef) -> Result<(), DbError> {
        let statements = drop_statements(target)?;
        let mut conn = self.pool.get_conn().await.map_err(map_mysql_error)?;
        self.mysql_security_run(&mut conn, &statements).await
    }
}
