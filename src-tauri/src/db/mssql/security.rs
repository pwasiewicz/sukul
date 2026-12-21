//! Loginy, role serwera, uzytkownicy i role baz SQL Server (folder Security).
//!
//! Odczyt na polaczeniu metadanych (jeden wsad na okno). Zmiany na osobnym polaczeniu
//! w `master`, instrukcja po instrukcji (USE przelacza baze dla mapowania).

use tiberius::Row;

use super::{map_tiberius_error, quote_ident, MssqlBackend};
use crate::db::security::{
    alter_statements, drop_statements, failed_at, is_comment, DatabaseRoles, MssqlDbUser, MssqlLogin, MssqlMapping,
    MssqlRole, Principal, PrincipalEditor, PrincipalItem, PrincipalRef, ScriptOpts, SecurityFolder, SecurityOptions,
};
use crate::db::types::DbError;

/// Typy principals, ktore sa kontami (nie rolami).
const ACCOUNT_TYPES: &str = "('S','U','G','E','X','C','K')";

/// Uzytkownicy tworzeni przez serwer w kazdej bazie.
const BUILTIN_USERS: [&str; 4] = ["dbo", "guest", "sys", "INFORMATION_SCHEMA"];

fn text(r: &Row, i: usize) -> String {
    r.get::<&str, _>(i).unwrap_or_default().to_string()
}

fn opt_text(r: &Row, i: usize) -> Option<String> {
    r.get::<&str, _>(i).map(str::to_string)
}

fn flag(r: &Row, i: usize) -> bool {
    r.get::<bool, _>(i).unwrap_or(false)
}

fn names(rows: Option<&Vec<Row>>) -> Vec<String> {
    rows.map(|rows| rows.iter().map(|r| text(r, 0)).collect()).unwrap_or_default()
}

fn login_type(t: &str) -> &'static str {
    match t {
        "S" => "sql",
        "U" => "windows",
        "G" => "windows_group",
        _ => "other",
    }
}

fn login_type_label(t: &str) -> &'static str {
    match t {
        "S" => "SQL",
        "U" => "Windows",
        "G" => "Windows group",
        "E" => "Entra ID",
        "X" => "Entra group",
        "C" => "certificate",
        "K" => "asymmetric key",
        _ => "",
    }
}

/// Rodzaj uzytkownika bazy z `type` i `authentication_type` (0 NONE, 1 INSTANCE, 2 DATABASE).
fn user_type(t: &str, auth: i32) -> &'static str {
    match (t, auth) {
        ("S", 0) => "without_login",
        ("S", 2) | ("C", _) | ("K", _) => "other",
        _ => "login",
    }
}

fn database_required(target: &PrincipalRef) -> Result<&str, DbError> {
    target
        .database
        .as_deref()
        .ok_or_else(|| DbError::from("Database is required".to_string()))
}

/// Login: wiersz, role serwera loginu, wszystkie role serwera, bazy, potem mapowanie we
/// wszystkich dostepnych bazach jednym dynamicznym zapytaniem (k: 0 uzytkownik, 1 rola
/// uzytkownika, 2 rola dostepna w bazie). COLLATE - bazy moga miec rozne kolacje.
const LOGIN_SQL: &str = "\
SELECT sp.name, sp.type, CAST(sp.is_disabled AS bit), sp.default_database_name, \
       CAST(ISNULL(sl.is_policy_checked, 0) AS bit), CAST(ISNULL(sl.is_expiration_checked, 0) AS bit), \
       CAST(ISNULL(CAST(LOGINPROPERTY(sp.name, 'IsMustChange') AS int), 0) AS bit) \
FROM sys.server_principals sp LEFT JOIN sys.sql_logins sl ON sl.principal_id = sp.principal_id \
WHERE sp.name = @P1; \
SELECT r.name FROM sys.server_role_members m \
JOIN sys.server_principals r ON r.principal_id = m.role_principal_id \
JOIN sys.server_principals p ON p.principal_id = m.member_principal_id \
WHERE p.name = @P1 ORDER BY r.name; \
SELECT name FROM sys.server_principals WHERE type = 'R' AND name <> N'public' ORDER BY name; \
SELECT name FROM sys.databases ORDER BY name; \
DECLARE @sid varbinary(85) = (SELECT sid FROM sys.server_principals WHERE name = @P1); \
DECLARE @sql nvarchar(max) = N''; \
SELECT @sql = @sql + CASE WHEN @sql = N'' THEN N'' ELSE N' UNION ALL ' END \
  + N'SELECT N' + QUOTENAME(name, '''') + N' AS db, 0 AS k, dp.name COLLATE DATABASE_DEFAULT AS n, ' \
  + N'dp.default_schema_name COLLATE DATABASE_DEFAULT AS s FROM ' + QUOTENAME(name) + N'.sys.database_principals dp ' \
  + N'WHERE dp.sid = @sid AND dp.type <> ''R''' \
  + N' UNION ALL SELECT N' + QUOTENAME(name, '''') + N', 1, r.name COLLATE DATABASE_DEFAULT, NULL FROM ' \
  + QUOTENAME(name) + N'.sys.database_role_members m JOIN ' + QUOTENAME(name) + N'.sys.database_principals u ' \
  + N'ON u.principal_id = m.member_principal_id JOIN ' + QUOTENAME(name) + N'.sys.database_principals r ' \
  + N'ON r.principal_id = m.role_principal_id WHERE u.sid = @sid AND u.type <> ''R''' \
  + N' UNION ALL SELECT N' + QUOTENAME(name, '''') + N', 2, name COLLATE DATABASE_DEFAULT, NULL FROM ' \
  + QUOTENAME(name) + N'.sys.database_principals WHERE type = ''R'' AND name <> N''public''' \
FROM sys.databases WHERE state = 0 AND HAS_DBACCESS(name) = 1; \
IF @sql = N'' SET @sql = N'SELECT CAST(NULL AS sysname) AS db, 0 AS k, CAST(NULL AS sysname) AS n, CAST(NULL AS sysname) AS s WHERE 1 = 0'; \
EXEC sp_executesql @sql, N'@sid varbinary(85)', @sid;";

impl MssqlBackend {
    /// Wsad na polaczeniu metadanych; wszystkie zestawy wynikow.
    async fn meta_results(&self, sql: &str, name: &str) -> Result<Vec<Vec<Row>>, DbError> {
        let mut guard = self.meta_client().await?;
        let client = guard.as_mut().expect("meta client");
        let stream = client.query(sql, &[&name]).await.map_err(|e| self.meta_err(e))?;
        stream.into_results().await.map_err(|e| self.meta_err(e))
    }

    pub(super) async fn mssql_security_list(
        &self,
        folder: SecurityFolder,
        database: Option<&str>,
    ) -> Result<Vec<PrincipalItem>, DbError> {
        let db = || {
            database
                .map(quote_ident)
                .ok_or_else(|| DbError::from("Database is required".to_string()))
        };
        let sql = match folder {
            SecurityFolder::Logins => format!(
                "SELECT name, type, CAST(is_disabled AS bit), CAST(CASE WHEN principal_id = 1 THEN 1 ELSE 0 END AS bit) \
                 FROM sys.server_principals WHERE type IN {ACCOUNT_TYPES} AND name NOT LIKE '##%' ORDER BY name"
            ),
            SecurityFolder::ServerRoles => "SELECT name, CAST(CASE WHEN is_fixed_role = 1 OR name = N'public' THEN 1 ELSE 0 END AS bit) \
                 FROM sys.server_principals WHERE type = 'R' ORDER BY name"
                .to_string(),
            SecurityFolder::DbUsers => format!(
                "SELECT dp.name, dp.type, CAST(dp.authentication_type AS int), sp.name \
                 FROM {db}.sys.database_principals dp LEFT JOIN sys.server_principals sp ON sp.sid = dp.sid \
                 WHERE dp.type IN {ACCOUNT_TYPES} ORDER BY dp.name",
                db = db()?
            ),
            SecurityFolder::DbRoles => format!(
                "SELECT name, CAST(CASE WHEN is_fixed_role = 1 OR name = N'public' THEN 1 ELSE 0 END AS bit) \
                 FROM {db}.sys.database_principals WHERE type = 'R' ORDER BY name",
                db = db()?
            ),
            _ => return Err(DbError::from("This folder is not available for SQL Server".to_string())),
        };

        let rows = {
            let mut guard = self.meta_client().await?;
            let client = guard.as_mut().expect("meta client");
            let rows = client
                .query(sql, &[])
                .await
                .map_err(|e| self.meta_err(e))?
                .into_first_result()
                .await
                .map_err(|e| self.meta_err(e))?;
            rows
        };

        Ok(rows
            .iter()
            .map(|r| {
                let name = text(r, 0);
                match folder {
                    SecurityFolder::Logins => {
                        let disabled = flag(r, 2);
                        let mut detail = login_type_label(r.get::<&str, _>(1).unwrap_or("")).to_string();
                        if disabled {
                            detail.push_str(", disabled");
                        }
                        PrincipalItem { name, host: None, detail: Some(detail), disabled, builtin: flag(r, 3) }
                    }
                    SecurityFolder::DbUsers => {
                        let t = r.get::<&str, _>(1).unwrap_or("");
                        let auth = r.get::<i32, _>(2).unwrap_or(1);
                        let login = opt_text(r, 3);
                        let detail = match (user_type(t, auth), login) {
                            ("without_login", _) => Some("without login".to_string()),
                            ("other", _) => None,
                            (_, None) if t == "S" => Some("orphaned".to_string()),
                            (_, Some(l)) if l != name => Some(format!("login {l}")),
                            _ => None,
                        };
                        let builtin = BUILTIN_USERS.contains(&name.as_str());
                        PrincipalItem { name, host: None, detail, disabled: false, builtin }
                    }
                    _ => PrincipalItem { name, host: None, detail: None, disabled: false, builtin: flag(r, 1) },
                }
            })
            .collect())
    }

    pub(super) async fn mssql_security_load(&self, target: &PrincipalRef) -> Result<PrincipalEditor, DbError> {
        let name = target.name.clone().unwrap_or_default();
        let is_new = target.name.is_none();
        let not_found = || DbError::from(format!("\"{name}\" not found"));
        let (principal, options) = match target.folder {
            SecurityFolder::Logins => {
                let sets = self.meta_results(LOGIN_SQL, &name).await?;
                let mut options = SecurityOptions {
                    roles: names(sets.get(2)),
                    databases: names(sets.get(3)),
                    ..Default::default()
                };
                let mut mappings: Vec<MssqlMapping> = Vec::new();
                for r in sets.get(4).map(Vec::as_slice).unwrap_or_default() {
                    let db = text(r, 0);
                    let k = r.get::<i32, _>(1).unwrap_or(-1);
                    let value = text(r, 2);
                    match k {
                        0 => mappings.push(MssqlMapping {
                            database: db,
                            user: value,
                            default_schema: opt_text(r, 3),
                            roles: Vec::new(),
                        }),
                        1 => {} // po zebraniu uzytkownikow
                        _ => match options.mapping_databases.iter_mut().find(|d| d.database == db) {
                            Some(d) => d.roles.push(value),
                            None => options.mapping_databases.push(DatabaseRoles { database: db, roles: vec![value] }),
                        },
                    }
                }
                for r in sets.get(4).map(Vec::as_slice).unwrap_or_default() {
                    if r.get::<i32, _>(1) == Some(1) {
                        let db = text(r, 0);
                        if let Some(m) = mappings.iter_mut().find(|m| m.database == db) {
                            m.roles.push(text(r, 2));
                        }
                    }
                }
                options.mapping_databases.sort_by(|a, b| a.database.cmp(&b.database));
                for d in &mut options.mapping_databases {
                    d.roles.sort();
                }
                mappings.sort_by(|a, b| a.database.cmp(&b.database));
                for m in &mut mappings {
                    m.roles.sort();
                }

                let login = if is_new {
                    MssqlLogin {
                        login_type: "sql".into(),
                        check_policy: true,
                        default_database: "master".into(),
                        enabled: true,
                        ..Default::default()
                    }
                } else {
                    let r = sets.first().and_then(|s| s.first()).ok_or_else(not_found)?;
                    MssqlLogin {
                        name: text(r, 0),
                        login_type: login_type(r.get::<&str, _>(1).unwrap_or("")).into(),
                        password: None,
                        enabled: !flag(r, 2),
                        default_database: text(r, 3),
                        check_policy: flag(r, 4),
                        check_expiration: flag(r, 5),
                        must_change: flag(r, 6),
                        server_roles: names(sets.get(1)),
                        mappings,
                    }
                };
                (Principal::MssqlLogin(login), options)
            }
            SecurityFolder::ServerRoles => {
                let sql = "\
                    SELECT name, CAST(CASE WHEN is_fixed_role = 1 OR name = N'public' THEN 1 ELSE 0 END AS bit) \
                    FROM sys.server_principals WHERE type = 'R' AND name = @P1; \
                    SELECT p.name FROM sys.server_role_members m \
                    JOIN sys.server_principals r ON r.principal_id = m.role_principal_id \
                    JOIN sys.server_principals p ON p.principal_id = m.member_principal_id \
                    WHERE r.name = @P1 ORDER BY p.name; \
                    SELECT name FROM sys.server_principals \
                    WHERE type IN ('S','U','G','E','X','R') AND name NOT LIKE '##%' AND name <> N'public' AND name <> @P1 \
                    ORDER BY name;";
                let sets = self.meta_results(sql, &name).await?;
                let options = SecurityOptions { members: names(sets.get(2)), ..Default::default() };
                let role = if is_new {
                    MssqlRole::default()
                } else {
                    let r = sets.first().and_then(|s| s.first()).ok_or_else(not_found)?;
                    MssqlRole {
                        name: text(r, 0),
                        database: None,
                        builtin: flag(r, 1),
                        owner: None,
                        members: names(sets.get(1)),
                    }
                };
                (Principal::MssqlServerRole(role), options)
            }
            SecurityFolder::DbUsers => {
                let database = database_required(target)?;
                let sql = format!(
                    "SELECT dp.name, dp.type, CAST(dp.authentication_type AS int), sp.name, dp.default_schema_name \
                     FROM {db}.sys.database_principals dp LEFT JOIN sys.server_principals sp ON sp.sid = dp.sid \
                     WHERE dp.name = @P1 AND dp.type <> 'R'; \
                     SELECT r.name FROM {db}.sys.database_role_members m \
                     JOIN {db}.sys.database_principals r ON r.principal_id = m.role_principal_id \
                     JOIN {db}.sys.database_principals u ON u.principal_id = m.member_principal_id \
                     WHERE u.name = @P1 ORDER BY r.name; \
                     SELECT name FROM {db}.sys.database_principals WHERE type = 'R' AND name <> N'public' ORDER BY name; \
                     SELECT name FROM sys.server_principals WHERE type IN ('S','U','G','E','X') AND name NOT LIKE '##%' ORDER BY name; \
                     SELECT name FROM {db}.sys.schemas ORDER BY name;",
                    db = quote_ident(database)
                );
                let sets = self.meta_results(&sql, &name).await?;
                let options = SecurityOptions {
                    roles: names(sets.get(2)),
                    logins: names(sets.get(3)),
                    schemas: names(sets.get(4)),
                    ..Default::default()
                };
                let user = if is_new {
                    MssqlDbUser {
                        database: database.to_string(),
                        user_type: "login".into(),
                        default_schema: Some("dbo".into()),
                        ..Default::default()
                    }
                } else {
                    let r = sets.first().and_then(|s| s.first()).ok_or_else(not_found)?;
                    let user_name = text(r, 0);
                    MssqlDbUser {
                        database: database.to_string(),
                        user_type: user_type(r.get::<&str, _>(1).unwrap_or(""), r.get::<i32, _>(2).unwrap_or(1)).into(),
                        login: opt_text(r, 3),
                        default_schema: opt_text(r, 4),
                        roles: names(sets.get(1)),
                        builtin: BUILTIN_USERS.contains(&user_name.as_str()),
                        name: user_name,
                    }
                };
                (Principal::MssqlDbUser(user), options)
            }
            SecurityFolder::DbRoles => {
                let database = database_required(target)?;
                let sql = format!(
                    "SELECT r.name, CAST(CASE WHEN r.is_fixed_role = 1 OR r.name = N'public' THEN 1 ELSE 0 END AS bit), o.name \
                     FROM {db}.sys.database_principals r \
                     LEFT JOIN {db}.sys.database_principals o ON o.principal_id = r.owning_principal_id \
                     WHERE r.type = 'R' AND r.name = @P1; \
                     SELECT p.name FROM {db}.sys.database_role_members m \
                     JOIN {db}.sys.database_principals r ON r.principal_id = m.role_principal_id \
                     JOIN {db}.sys.database_principals p ON p.principal_id = m.member_principal_id \
                     WHERE r.name = @P1 ORDER BY p.name; \
                     SELECT name FROM {db}.sys.database_principals \
                     WHERE type IN ('S','U','G','E','X','R','C','K') AND is_fixed_role = 0 AND name <> @P1 \
                       AND name NOT IN (N'public', N'sys', N'INFORMATION_SCHEMA', N'dbo', N'guest') ORDER BY name; \
                     SELECT name FROM {db}.sys.database_principals \
                     WHERE type IN ('S','U','G','E','X','R') AND is_fixed_role = 0 \
                       AND name NOT IN (N'public', N'sys', N'INFORMATION_SCHEMA', N'guest') ORDER BY name;",
                    db = quote_ident(database)
                );
                let sets = self.meta_results(&sql, &name).await?;
                let options = SecurityOptions {
                    members: names(sets.get(2)),
                    owners: names(sets.get(3)),
                    ..Default::default()
                };
                let role = if is_new {
                    MssqlRole { database: Some(database.to_string()), ..Default::default() }
                } else {
                    let r = sets.first().and_then(|s| s.first()).ok_or_else(not_found)?;
                    MssqlRole {
                        name: text(r, 0),
                        database: Some(database.to_string()),
                        builtin: flag(r, 1),
                        owner: opt_text(r, 2),
                        members: names(sets.get(1)),
                    }
                };
                (Principal::MssqlDbRole(role), options)
            }
            _ => return Err(DbError::from("This folder is not available for SQL Server".to_string())),
        };
        Ok(PrincipalEditor { principal, options, is_new })
    }

    /// Instrukcja po instrukcji na polaczeniu w `master` (USE w skrypcie przelacza baze).
    /// Konta MSSQL nie sa w pelni transakcyjne - przy bledzie wczesniejsze zostaja.
    async fn mssql_security_run(&self, statements: &[String]) -> Result<(), DbError> {
        if statements.is_empty() {
            return Ok(());
        }
        let mut client = self.maintenance_client().await?;
        let mut applied = 0;
        for stmt in statements.iter().filter(|s| !is_comment(s)) {
            client
                .execute(stmt.as_str(), &[])
                .await
                .map_err(|e| failed_at(map_tiberius_error(e), stmt, applied, false))?;
            if !stmt.starts_with("USE ") {
                applied += 1;
            }
        }
        Ok(())
    }

    pub(super) async fn mssql_security_apply(
        &self,
        original: Option<&Principal>,
        desired: &Principal,
    ) -> Result<(), DbError> {
        let statements = alter_statements(original, desired, &ScriptOpts::default())?;
        self.mssql_security_run(&statements).await
    }

    pub(super) async fn mssql_security_drop(&self, target: &PrincipalRef) -> Result<(), DbError> {
        self.mssql_security_run(&drop_statements(target)?).await
    }
}
