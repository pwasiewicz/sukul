//! Konta i role: folder Security w drzewie i okno wlasciwosci (jak w SSMS).
//!
//! Okno edytuje kopie stanu wczytanego z serwera. Zmiany to roznica `original` → `desired`
//! zamieniana na instrukcje (`alter_statements`). Z tego samego kodu powstaje podglad
//! skryptu (hasla zamaskowane) i to, co wykonuje Apply. Odczyt z katalogu jest per silnik
//! w `db/<silnik>/security.rs`; tu sa tylko czyste funkcje (bez polaczenia).

use serde::{Deserialize, Serialize};

use super::types::DbError;

/// Folder pod Security. Silnik wynika z polaczenia.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecurityFolder {
    /// MSSQL: loginy serwera
    Logins,
    /// MSSQL: role serwera
    ServerRoles,
    /// MSSQL: uzytkownicy bazy
    DbUsers,
    /// MSSQL: role bazy
    DbRoles,
    /// PG: role z LOGIN
    LoginRoles,
    /// PG: role bez LOGIN
    GroupRoles,
    /// MySQL: konta
    Users,
    /// MySQL 8 / MariaDB: role
    Roles,
}

/// Wiersz w folderze Security.
#[derive(Debug, Clone, Serialize)]
pub struct PrincipalItem {
    pub name: String,
    /// MySQL: host konta ("" = rola MariaDB)
    pub host: Option<String>,
    pub detail: Option<String>,
    /// Wylaczony login, zablokowane konto, wygasla rola
    pub disabled: bool,
    /// Wbudowany (stala rola, konto systemowe): bez zmiany nazwy i DROP
    pub builtin: bool,
}

/// Wskazanie konta/roli. `name = None` = nowy obiekt w folderze.
#[derive(Debug, Clone, Deserialize)]
pub struct PrincipalRef {
    pub folder: SecurityFolder,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub host: Option<String>,
    /// MSSQL: baza uzytkownika/roli bazy
    #[serde(default)]
    pub database: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Principal {
    MssqlLogin(MssqlLogin),
    MssqlServerRole(MssqlRole),
    MssqlDbUser(MssqlDbUser),
    MssqlDbRole(MssqlRole),
    PgRole(PgRole),
    MysqlAccount(MysqlAccount),
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct MssqlLogin {
    pub name: String,
    /// "sql" | "windows" | "windows_group" | inny (certyfikat, Entra) - tylko odczyt
    pub login_type: String,
    /// Nowe haslo; None = bez zmian (hasla nie da sie odczytac)
    pub password: Option<String>,
    pub must_change: bool,
    pub check_policy: bool,
    pub check_expiration: bool,
    pub default_database: String,
    pub enabled: bool,
    pub server_roles: Vec<String>,
    pub mappings: Vec<MssqlMapping>,
}

/// Uzytkownik loginu w bazie (strona User Mapping).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct MssqlMapping {
    pub database: String,
    /// Nazwa uzytkownika w bazie (pusta przy nowym = nazwa loginu)
    pub user: String,
    pub default_schema: Option<String>,
    pub roles: Vec<String>,
}

/// Rola serwera albo bazy (MSSQL).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct MssqlRole {
    pub name: String,
    /// Baza roli bazy; None dla roli serwera
    pub database: Option<String>,
    pub builtin: bool,
    pub owner: Option<String>,
    pub members: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct MssqlDbUser {
    pub database: String,
    pub name: String,
    /// "login" | "without_login" | "other" (uzytkownik zawarty, certyfikat) - tylko odczyt
    pub user_type: String,
    pub login: Option<String>,
    pub default_schema: Option<String>,
    pub roles: Vec<String>,
    pub builtin: bool,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct PgRole {
    pub name: String,
    /// Nowe haslo; None = bez zmian
    pub password: Option<String>,
    pub can_login: bool,
    pub superuser: bool,
    pub create_db: bool,
    pub create_role: bool,
    pub inherit: bool,
    pub replication: bool,
    pub bypass_rls: bool,
    /// -1 = bez limitu
    pub connection_limit: i32,
    /// VALID UNTIL; None = bez limitu
    pub valid_until: Option<String>,
    pub member_of: Vec<PgMembership>,
    /// Jawne uprawnienia do baz (bez domyslnych PUBLIC)
    pub databases: Vec<PgDatabaseAccess>,
    pub builtin: bool,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct PgMembership {
    pub role: String,
    pub admin: bool,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct PgDatabaseAccess {
    pub database: String,
    pub connect: bool,
    pub create: bool,
    pub temporary: bool,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct MysqlAccount {
    pub name: String,
    /// "" = rola MariaDB (bez hosta)
    pub host: String,
    /// Nowe haslo; None = bez zmian
    pub password: Option<String>,
    /// Wtyczka uwierzytelniania (tylko odczyt)
    pub plugin: Option<String>,
    pub locked: bool,
    pub is_role: bool,
    pub mariadb: bool,
    /// Uprawnienia ON *.*
    pub global_privileges: Vec<String>,
    pub grant_option: bool,
    pub roles: Vec<MysqlRoleRef>,
    /// Uprawnienia ON `baza`.*
    pub schemas: Vec<MysqlSchemaAccess>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct MysqlRoleRef {
    pub name: String,
    pub host: String,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct MysqlSchemaAccess {
    pub database: String,
    pub privileges: Vec<String>,
}

/// Bazy z rolami do mapowania loginu (MSSQL).
#[derive(Debug, Clone, Default, Serialize)]
pub struct DatabaseRoles {
    pub database: String,
    pub roles: Vec<String>,
}

/// Listy wyboru w oknie (zaleznie od rodzaju obiektu czesc pusta).
#[derive(Debug, Clone, Default, Serialize)]
pub struct SecurityOptions {
    /// Domyslna baza loginu (MSSQL), uprawnienia do baz (PG, MySQL)
    pub databases: Vec<String>,
    /// Role do przypisania: role serwera (login MSSQL), role bazy (uzytkownik MSSQL), role PG
    pub roles: Vec<String>,
    /// Kandydaci na czlonkow roli (MSSQL)
    pub members: Vec<String>,
    /// Kandydaci na wlasciciela roli bazy (MSSQL)
    pub owners: Vec<String>,
    /// Loginy do zmapowania (uzytkownik MSSQL)
    pub logins: Vec<String>,
    /// Schematy bazy (domyslny schemat uzytkownika MSSQL)
    pub schemas: Vec<String>,
    /// Bazy dostepne do mapowania loginu z ich rolami (MSSQL)
    pub mapping_databases: Vec<DatabaseRoles>,
    /// Role do nadania (MySQL)
    pub mysql_roles: Vec<MysqlRoleRef>,
    /// Uprawnienia ON *.* i ON `baza`.* (MySQL)
    pub global_privileges: Vec<String>,
    pub schema_privileges: Vec<String>,
    /// Serwer obsluguje role (MySQL 8 / MariaDB)
    pub supports_roles: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct PrincipalEditor {
    pub principal: Principal,
    pub options: SecurityOptions,
    pub is_new: bool,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct ScriptOpts {
    /// Podglad / skrypt do karty: haslo jako `********`
    pub mask_passwords: bool,
    /// MySQL: sql_mode z NO_BACKSLASH_ESCAPES (wtedy `\` w literale nie jest escapem)
    pub no_backslash_escapes: bool,
}

impl ScriptOpts {
    pub fn script() -> Self {
        ScriptOpts { mask_passwords: true, no_backslash_escapes: false }
    }
}

const MASK: &str = "********";

fn err(msg: impl Into<String>) -> DbError {
    DbError::from(msg.into())
}

pub fn mismatch() -> DbError {
    err("The edited object does not match the original")
}

fn required(value: &str, what: &str) -> Result<(), DbError> {
    if value.trim().is_empty() {
        Err(err(format!("{what} is required")))
    } else {
        Ok(())
    }
}

/// Elementy `new`, ktorych nie ma w `old`.
fn added<'a, T: PartialEq>(old: &'a [T], new: &'a [T]) -> Vec<&'a T> {
    new.iter().filter(|x| !old.contains(x)).collect()
}

fn non_empty(value: &Option<String>) -> Option<&str> {
    value.as_deref().filter(|v| !v.is_empty())
}

/// Nowe haslo albo maska (skrypt). `None` = haslo bez zmian.
fn password<'a>(value: &'a Option<String>, opts: &ScriptOpts) -> Option<&'a str> {
    non_empty(value).map(|p| if opts.mask_passwords { MASK } else { p })
}

/// Tekst skryptu z instrukcji.
pub fn script_text(statements: &[String]) -> String {
    if statements.is_empty() {
        "-- No changes\n".to_string()
    } else {
        let mut out = statements.join("\n");
        out.push('\n');
        out
    }
}

pub fn is_comment(statement: &str) -> bool {
    statement.trim_start().starts_with("--")
}

/// Blad instrukcji z jej trescia; bez transakcji - informacja o juz wykonanych.
pub fn failed_at(mut e: DbError, statement: &str, applied: usize, transactional: bool) -> DbError {
    e.message.push_str(&format!("\n\nFailed statement:\n{statement}"));
    if transactional {
        e.message.push_str("\n\nNo changes were applied (rolled back).");
    } else if applied > 0 {
        e.message.push_str(&format!(
            "\n\n{applied} earlier statement(s) were already applied. Refresh to see the current state."
        ));
    }
    e
}

/// Instrukcje zmieniajace `original` w `desired` (`original = None` = utworzenie).
pub fn alter_statements(
    original: Option<&Principal>,
    desired: &Principal,
    opts: &ScriptOpts,
) -> Result<Vec<String>, DbError> {
    let mut out = match desired {
        Principal::MssqlLogin(d) => {
            let o = match original {
                None => None,
                Some(Principal::MssqlLogin(o)) => Some(o),
                Some(_) => return Err(mismatch()),
            };
            mssql::login(o, d, opts)?
        }
        Principal::MssqlServerRole(d) => {
            let o = match original {
                None => None,
                Some(Principal::MssqlServerRole(o)) => Some(o),
                Some(_) => return Err(mismatch()),
            };
            mssql::role(o, d, true)?
        }
        Principal::MssqlDbRole(d) => {
            let o = match original {
                None => None,
                Some(Principal::MssqlDbRole(o)) => Some(o),
                Some(_) => return Err(mismatch()),
            };
            mssql::role(o, d, false)?
        }
        Principal::MssqlDbUser(d) => {
            let o = match original {
                None => None,
                Some(Principal::MssqlDbUser(o)) => Some(o),
                Some(_) => return Err(mismatch()),
            };
            mssql::db_user(o, d)?
        }
        Principal::PgRole(d) => {
            let o = match original {
                None => None,
                Some(Principal::PgRole(o)) => Some(o),
                Some(_) => return Err(mismatch()),
            };
            pg::role(o, d, opts)?
        }
        Principal::MysqlAccount(d) => {
            let o = match original {
                None => None,
                Some(Principal::MysqlAccount(o)) => Some(o),
                Some(_) => return Err(mismatch()),
            };
            mysql::account(o, d, opts)?
        }
    };
    if opts.mask_passwords && out.iter().any(|s| s.contains(MASK)) {
        out.insert(0, format!("-- The password is masked: replace {MASK} before running."));
    }
    Ok(out)
}

/// DROP konta/roli.
pub fn drop_statements(target: &PrincipalRef) -> Result<Vec<String>, DbError> {
    let name = target.name.as_deref().ok_or_else(|| err("Nothing to drop"))?;
    let db = || {
        target
            .database
            .as_deref()
            .map(mssql::q)
            .ok_or_else(|| err("Database is required"))
    };
    let host = target.host.as_deref().unwrap_or("");
    Ok(match target.folder {
        SecurityFolder::Logins => vec![format!("DROP LOGIN {};", mssql::q(name))],
        SecurityFolder::ServerRoles => vec![format!("DROP SERVER ROLE {};", mssql::q(name))],
        SecurityFolder::DbUsers => vec![format!("USE {};", db()?), format!("DROP USER {};", mssql::q(name))],
        SecurityFolder::DbRoles => vec![format!("USE {};", db()?), format!("DROP ROLE {};", mssql::q(name))],
        SecurityFolder::LoginRoles | SecurityFolder::GroupRoles => vec![format!("DROP ROLE {};", pg::q(name))],
        SecurityFolder::Users => vec![format!("DROP USER {};", mysql::account_name(name, host))],
        SecurityFolder::Roles => vec![format!("DROP ROLE {};", mysql::account_name(name, host))],
    })
}

mod mssql {
    use super::*;

    /// `[name]` z escapowaniem `]` (jak QUOTENAME).
    pub fn q(name: &str) -> String {
        format!("[{}]", name.replace(']', "]]"))
    }

    fn string(value: &str) -> String {
        format!("N'{}'", value.replace('\'', "''"))
    }

    fn on_off(v: bool) -> &'static str {
        if v {
            "ON"
        } else {
            "OFF"
        }
    }

    fn schema_value(schema: &Option<String>) -> String {
        non_empty(schema).map(q).unwrap_or_else(|| "NULL".to_string())
    }

    pub fn login(o: Option<&MssqlLogin>, d: &MssqlLogin, opts: &ScriptOpts) -> Result<Vec<String>, DbError> {
        required(&d.name, "Login name")?;
        let ql = q(&d.name);
        let sql_login = d.login_type == "sql";
        let new_password = password(&d.password, opts);
        if sql_login && d.must_change && (!d.check_policy || !d.check_expiration) {
            return Err(err(
                "\"User must change password at next login\" requires enforced password policy and expiration",
            ));
        }
        let must_change = if d.must_change { " MUST_CHANGE" } else { "" };
        let mut s = Vec::new();

        match o {
            None => {
                let mut with = Vec::new();
                let head = match d.login_type.as_str() {
                    "sql" => {
                        let pw = new_password
                            .or(opts.mask_passwords.then_some(MASK))
                            .ok_or_else(|| err("A password is required for a SQL Server login"))?;
                        with.push(format!("PASSWORD = {}{must_change}", string(pw)));
                        format!("CREATE LOGIN {ql}")
                    }
                    "windows" | "windows_group" => format!("CREATE LOGIN {ql} FROM WINDOWS"),
                    _ => return Err(err("Only SQL Server and Windows logins can be created here")),
                };
                if !d.default_database.is_empty() {
                    with.push(format!("DEFAULT_DATABASE = {}", q(&d.default_database)));
                }
                if sql_login {
                    with.push(format!("CHECK_EXPIRATION = {}", on_off(d.check_expiration)));
                    with.push(format!("CHECK_POLICY = {}", on_off(d.check_policy)));
                }
                if with.is_empty() {
                    s.push(format!("{head};"));
                } else {
                    s.push(format!("{head} WITH {};", with.join(", ")));
                }
                if !d.enabled {
                    s.push(format!("ALTER LOGIN {ql} DISABLE;"));
                }
            }
            Some(o) => {
                if o.name != d.name {
                    s.push(format!("ALTER LOGIN {} WITH NAME = {ql};", q(&o.name)));
                }
                if sql_login {
                    // Wylaczenie polityki przy wlaczonym wygasaniu jest bledem - wygasanie pierwsze
                    let mut policy = Vec::new();
                    if o.check_expiration != d.check_expiration {
                        policy.push(format!("CHECK_EXPIRATION = {}", on_off(d.check_expiration)));
                    }
                    if o.check_policy != d.check_policy {
                        policy.push(format!("CHECK_POLICY = {}", on_off(d.check_policy)));
                    }
                    if !policy.is_empty() {
                        s.push(format!("ALTER LOGIN {ql} WITH {};", policy.join(", ")));
                    }
                    if let Some(pw) = new_password {
                        s.push(format!("ALTER LOGIN {ql} WITH PASSWORD = {}{must_change};", string(pw)));
                    }
                }
                if o.default_database != d.default_database && !d.default_database.is_empty() {
                    s.push(format!("ALTER LOGIN {ql} WITH DEFAULT_DATABASE = {};", q(&d.default_database)));
                }
                if o.enabled != d.enabled {
                    s.push(format!("ALTER LOGIN {ql} {};", if d.enabled { "ENABLE" } else { "DISABLE" }));
                }
            }
        }

        let (old_roles, old_maps): (&[String], &[MssqlMapping]) =
            o.map(|o| (&o.server_roles[..], &o.mappings[..])).unwrap_or((&[], &[]));
        for r in added(old_roles, &d.server_roles) {
            s.push(format!("ALTER SERVER ROLE {} ADD MEMBER {ql};", q(r)));
        }
        for r in added(&d.server_roles, old_roles) {
            s.push(format!("ALTER SERVER ROLE {} DROP MEMBER {ql};", q(r)));
        }

        // Mapowanie: bazy w kolejnosci edycji, potem usuniete
        let mut dbs: Vec<&str> = d.mappings.iter().map(|m| m.database.as_str()).collect();
        for m in old_maps {
            if !dbs.contains(&m.database.as_str()) {
                dbs.push(&m.database);
            }
        }
        let mut used_db = false;
        for db in dbs {
            let om = old_maps.iter().find(|m| m.database == db);
            let dm = d.mappings.iter().find(|m| m.database == db);
            let mut block = Vec::new();
            match (om, dm) {
                (None, Some(m)) => {
                    let user = if m.user.is_empty() { &d.name } else { &m.user };
                    let schema = non_empty(&m.default_schema)
                        .map(|sch| format!(" WITH DEFAULT_SCHEMA = {}", q(sch)))
                        .unwrap_or_default();
                    block.push(format!("CREATE USER {} FOR LOGIN {ql}{schema};", q(user)));
                    for r in &m.roles {
                        block.push(format!("ALTER ROLE {} ADD MEMBER {};", q(r), q(user)));
                    }
                }
                (Some(m), None) => {
                    if m.user == "dbo" {
                        return Err(err(format!(
                            "The login owns database {db} (mapped to dbo); change the database owner instead"
                        )));
                    }
                    block.push(format!("DROP USER {};", q(&m.user)));
                }
                (Some(a), Some(b)) => {
                    if a.default_schema != b.default_schema {
                        block.push(format!(
                            "ALTER USER {} WITH DEFAULT_SCHEMA = {};",
                            q(&a.user),
                            schema_value(&b.default_schema)
                        ));
                    }
                    // dbo jest czlonkiem db_owner niejawnie - role sie nie zmieniaja
                    if a.user != "dbo" {
                        for r in added(&a.roles, &b.roles) {
                            block.push(format!("ALTER ROLE {} ADD MEMBER {};", q(r), q(&a.user)));
                        }
                        for r in added(&b.roles, &a.roles) {
                            block.push(format!("ALTER ROLE {} DROP MEMBER {};", q(r), q(&a.user)));
                        }
                    }
                }
                (None, None) => {}
            }
            if !block.is_empty() {
                s.push(format!("USE {};", q(db)));
                s.extend(block);
                used_db = true;
            }
        }
        if used_db {
            s.push("USE [master];".to_string());
        }
        Ok(s)
    }

    pub fn role(o: Option<&MssqlRole>, d: &MssqlRole, server: bool) -> Result<Vec<String>, DbError> {
        required(&d.name, "Role name")?;
        let kw = if server { "SERVER ROLE" } else { "ROLE" };
        let qr = q(&d.name);
        let mut s = Vec::new();
        match o {
            None => {
                let owner = non_empty(&d.owner)
                    .map(|o| format!(" AUTHORIZATION {}", q(o)))
                    .unwrap_or_default();
                s.push(format!("CREATE {kw} {qr}{owner};"));
            }
            Some(o) => {
                if o.name != d.name {
                    if o.builtin {
                        return Err(err("Built-in roles cannot be renamed"));
                    }
                    s.push(format!("ALTER {kw} {} WITH NAME = {qr};", q(&o.name)));
                }
                if o.owner != d.owner {
                    if let Some(owner) = non_empty(&d.owner) {
                        s.push(format!("ALTER AUTHORIZATION ON {kw}::{qr} TO {};", q(owner)));
                    }
                }
            }
        }
        let old_members: &[String] = o.map(|o| &o.members[..]).unwrap_or(&[]);
        for m in added(old_members, &d.members) {
            s.push(format!("ALTER {kw} {qr} ADD MEMBER {};", q(m)));
        }
        for m in added(&d.members, old_members) {
            s.push(format!("ALTER {kw} {qr} DROP MEMBER {};", q(m)));
        }
        if !server && !s.is_empty() {
            let db = d.database.as_deref().ok_or_else(|| err("Database is required"))?;
            s.insert(0, format!("USE {};", q(db)));
        }
        Ok(s)
    }

    pub fn db_user(o: Option<&MssqlDbUser>, d: &MssqlDbUser) -> Result<Vec<String>, DbError> {
        required(&d.database, "Database")?;
        required(&d.name, "User name")?;
        let qu = q(&d.name);
        let mut s = Vec::new();
        match o {
            None => {
                let schema = non_empty(&d.default_schema)
                    .map(|sch| format!(" WITH DEFAULT_SCHEMA = {}", q(sch)))
                    .unwrap_or_default();
                match d.user_type.as_str() {
                    "login" => {
                        let login = non_empty(&d.login).ok_or_else(|| err("Select a login for the user"))?;
                        s.push(format!("CREATE USER {qu} FOR LOGIN {}{schema};", q(login)));
                    }
                    "without_login" => s.push(format!("CREATE USER {qu} WITHOUT LOGIN{schema};")),
                    _ => return Err(err("Only users for a login or without login can be created here")),
                }
            }
            Some(o) => {
                let mut with = Vec::new();
                if o.name != d.name {
                    if o.builtin {
                        return Err(err("Built-in users cannot be renamed"));
                    }
                    with.push(format!("NAME = {qu}"));
                }
                if o.default_schema != d.default_schema {
                    with.push(format!("DEFAULT_SCHEMA = {}", schema_value(&d.default_schema)));
                }
                if d.user_type == "login" && o.login != d.login {
                    if let Some(login) = non_empty(&d.login) {
                        with.push(format!("LOGIN = {}", q(login)));
                    }
                }
                if !with.is_empty() {
                    s.push(format!("ALTER USER {} WITH {};", q(&o.name), with.join(", ")));
                }
            }
        }
        let old_roles: &[String] = o.map(|o| &o.roles[..]).unwrap_or(&[]);
        for r in added(old_roles, &d.roles) {
            s.push(format!("ALTER ROLE {} ADD MEMBER {qu};", q(r)));
        }
        for r in added(&d.roles, old_roles) {
            s.push(format!("ALTER ROLE {} DROP MEMBER {qu};", q(r)));
        }
        if !s.is_empty() {
            s.insert(0, format!("USE {};", q(&d.database)));
        }
        Ok(s)
    }
}

mod pg {
    use super::*;

    pub fn q(name: &str) -> String {
        format!("\"{}\"", name.replace('"', "\"\""))
    }

    /// Literal niezalezny od standard_conforming_strings (`E''` przy `\`).
    fn string(s: &str) -> String {
        let escaped = s.replace('\'', "''");
        if s.contains('\\') {
            format!("E'{}'", escaped.replace('\\', "\\\\"))
        } else {
            format!("'{escaped}'")
        }
    }

    /// (wartosc, slowo, slowo przeciwne, domyslna wartosc CREATE ROLE)
    fn flags(r: &PgRole) -> [(bool, &'static str, &'static str, bool); 7] {
        [
            (r.can_login, "LOGIN", "NOLOGIN", false),
            (r.superuser, "SUPERUSER", "NOSUPERUSER", false),
            (r.create_db, "CREATEDB", "NOCREATEDB", false),
            (r.create_role, "CREATEROLE", "NOCREATEROLE", false),
            (r.inherit, "INHERIT", "NOINHERIT", true),
            (r.replication, "REPLICATION", "NOREPLICATION", false),
            (r.bypass_rls, "BYPASSRLS", "NOBYPASSRLS", false),
        ]
    }

    fn privileges(a: Option<&PgDatabaseAccess>) -> [(bool, &'static str); 3] {
        let a = a.cloned().unwrap_or_default();
        [(a.connect, "CONNECT"), (a.create, "CREATE"), (a.temporary, "TEMPORARY")]
    }

    pub fn role(o: Option<&PgRole>, d: &PgRole, opts: &ScriptOpts) -> Result<Vec<String>, DbError> {
        required(&d.name, "Role name")?;
        let qr = q(&d.name);
        let mut s = Vec::new();
        let mut parts: Vec<String> = Vec::new();
        match o {
            None => {
                for (i, (value, yes, no, default)) in flags(d).into_iter().enumerate() {
                    // LOGIN/NOLOGIN zawsze - od razu widac, czy to konto, czy grupa
                    if i == 0 || value != default {
                        parts.push(if value { yes } else { no }.to_string());
                    }
                }
                if let Some(pw) = password(&d.password, opts) {
                    parts.push(format!("PASSWORD {}", string(pw)));
                }
                if d.connection_limit != -1 {
                    parts.push(format!("CONNECTION LIMIT {}", d.connection_limit));
                }
                if let Some(until) = non_empty(&d.valid_until) {
                    parts.push(format!("VALID UNTIL {}", string(until)));
                }
                s.push(format!("CREATE ROLE {qr} WITH {};", parts.join(" ")));
            }
            Some(o) => {
                if o.name != d.name {
                    if o.builtin {
                        return Err(err("Built-in roles cannot be renamed"));
                    }
                    s.push(format!("ALTER ROLE {} RENAME TO {qr};", q(&o.name)));
                }
                for ((old, ..), (new, yes, no, _)) in flags(o).into_iter().zip(flags(d)) {
                    if old != new {
                        parts.push(if new { yes } else { no }.to_string());
                    }
                }
                if let Some(pw) = password(&d.password, opts) {
                    parts.push(format!("PASSWORD {}", string(pw)));
                }
                if o.connection_limit != d.connection_limit {
                    parts.push(format!("CONNECTION LIMIT {}", d.connection_limit));
                }
                if non_empty(&o.valid_until) != non_empty(&d.valid_until) {
                    parts.push(format!(
                        "VALID UNTIL {}",
                        string(non_empty(&d.valid_until).unwrap_or("infinity"))
                    ));
                }
                if !parts.is_empty() {
                    s.push(format!("ALTER ROLE {qr} WITH {};", parts.join(" ")));
                }
            }
        }

        let old_member_of: &[PgMembership] = o.map(|o| &o.member_of[..]).unwrap_or(&[]);
        for m in &d.member_of {
            let admin = " WITH ADMIN OPTION";
            match old_member_of.iter().find(|x| x.role == m.role) {
                None => s.push(format!(
                    "GRANT {} TO {qr}{};",
                    q(&m.role),
                    if m.admin { admin } else { "" }
                )),
                Some(old) if old.admin != m.admin => s.push(if m.admin {
                    format!("GRANT {} TO {qr}{admin};", q(&m.role))
                } else {
                    format!("REVOKE ADMIN OPTION FOR {} FROM {qr};", q(&m.role))
                }),
                Some(_) => {}
            }
        }
        for old in old_member_of {
            if !d.member_of.iter().any(|m| m.role == old.role) {
                s.push(format!("REVOKE {} FROM {qr};", q(&old.role)));
            }
        }

        let old_dbs: &[PgDatabaseAccess] = o.map(|o| &o.databases[..]).unwrap_or(&[]);
        let mut dbs: Vec<&str> = d.databases.iter().map(|a| a.database.as_str()).collect();
        for a in old_dbs {
            if !dbs.contains(&a.database.as_str()) {
                dbs.push(&a.database);
            }
        }
        for db in dbs {
            let before = privileges(old_dbs.iter().find(|a| a.database == db));
            let after = privileges(d.databases.iter().find(|a| a.database == db));
            let grant: Vec<&str> =
                before.iter().zip(&after).filter(|(b, a)| !b.0 && a.0).map(|(_, a)| a.1).collect();
            let revoke: Vec<&str> =
                before.iter().zip(&after).filter(|(b, a)| b.0 && !a.0).map(|(_, a)| a.1).collect();
            if !grant.is_empty() {
                s.push(format!("GRANT {} ON DATABASE {} TO {qr};", grant.join(", "), q(db)));
            }
            if !revoke.is_empty() {
                s.push(format!("REVOKE {} ON DATABASE {} FROM {qr};", revoke.join(", "), q(db)));
            }
        }
        Ok(s)
    }
}

mod mysql {
    use super::*;

    /// `` `name` `` - nazwy kont tez mozna tak cytowac, niezaleznie od sql_mode.
    fn q(name: &str) -> String {
        format!("`{}`", name.replace('`', "``"))
    }

    /// `` `user`@`host` ``; rola MariaDB (pusty host) - sama nazwa.
    pub fn account_name(name: &str, host: &str) -> String {
        if host.is_empty() {
            q(name)
        } else {
            format!("{}@{}", q(name), q(host))
        }
    }

    fn string(value: &str, opts: &ScriptOpts) -> String {
        let escaped = if opts.no_backslash_escapes {
            value.replace('\'', "''")
        } else {
            value.replace('\\', "\\\\").replace('\'', "''")
        };
        format!("'{escaped}'")
    }

    /// Nazwy uprawnien ida do SQL wprost - tylko litery, `_` i spacje.
    fn check_privileges(list: &[String]) -> Result<(), DbError> {
        match list
            .iter()
            .find(|p| p.is_empty() || !p.chars().all(|c| c.is_ascii_alphabetic() || c == '_' || c == ' '))
        {
            Some(p) => Err(err(format!("Invalid privilege name: {p}"))),
            None => Ok(()),
        }
    }

    fn joined(list: &[&String]) -> String {
        list.iter().map(|p| p.as_str()).collect::<Vec<_>>().join(", ")
    }

    pub fn account(o: Option<&MysqlAccount>, d: &MysqlAccount, opts: &ScriptOpts) -> Result<Vec<String>, DbError> {
        required(&d.name, if d.is_role { "Role name" } else { "User name" })?;
        if !d.is_role {
            required(&d.host, "Host")?;
        }
        check_privileges(&d.global_privileges)?;
        for sch in &d.schemas {
            check_privileges(&sch.privileges)?;
        }
        let a = account_name(&d.name, &d.host);
        let mut s = Vec::new();
        match o {
            None => {
                if d.is_role {
                    s.push(format!("CREATE ROLE {a};"));
                } else {
                    let mut stmt = format!("CREATE USER {a}");
                    if let Some(pw) = password(&d.password, opts) {
                        stmt.push_str(&format!(" IDENTIFIED BY {}", string(pw, opts)));
                    }
                    if d.locked {
                        stmt.push_str(" ACCOUNT LOCK");
                    }
                    stmt.push(';');
                    s.push(stmt);
                }
            }
            Some(o) => {
                if o.name != d.name || o.host != d.host {
                    if d.mariadb && d.is_role {
                        return Err(err("MariaDB roles cannot be renamed"));
                    }
                    s.push(format!("RENAME USER {} TO {a};", account_name(&o.name, &o.host)));
                }
                if !d.is_role {
                    if let Some(pw) = password(&d.password, opts) {
                        s.push(format!("ALTER USER {a} IDENTIFIED BY {};", string(pw, opts)));
                    }
                    if o.locked != d.locked {
                        s.push(format!("ALTER USER {a} ACCOUNT {};", if d.locked { "LOCK" } else { "UNLOCK" }));
                    }
                }
            }
        }

        let empty = MysqlAccount::default();
        let o = o.unwrap_or(&empty);
        let grant = added(&o.global_privileges, &d.global_privileges);
        if !grant.is_empty() {
            s.push(format!("GRANT {} ON *.* TO {a};", joined(&grant)));
        }
        let revoke = added(&d.global_privileges, &o.global_privileges);
        if !revoke.is_empty() {
            s.push(format!("REVOKE {} ON *.* FROM {a};", joined(&revoke)));
        }
        if o.grant_option != d.grant_option {
            s.push(if d.grant_option {
                format!("GRANT USAGE ON *.* TO {a} WITH GRANT OPTION;")
            } else {
                format!("REVOKE GRANT OPTION ON *.* FROM {a};")
            });
        }

        let role_names = |list: Vec<&MysqlRoleRef>| {
            list.iter().map(|r| account_name(&r.name, &r.host)).collect::<Vec<_>>().join(", ")
        };
        let grant_roles = added(&o.roles, &d.roles);
        if !grant_roles.is_empty() {
            s.push(format!("GRANT {} TO {a};", role_names(grant_roles)));
        }
        let revoke_roles = added(&d.roles, &o.roles);
        if !revoke_roles.is_empty() {
            s.push(format!("REVOKE {} FROM {a};", role_names(revoke_roles)));
        }

        let mut dbs: Vec<&str> = d.schemas.iter().map(|x| x.database.as_str()).collect();
        for x in &o.schemas {
            if !dbs.contains(&x.database.as_str()) {
                dbs.push(&x.database);
            }
        }
        let none: Vec<String> = Vec::new();
        for db in dbs {
            let before = o.schemas.iter().find(|x| x.database == db).map(|x| &x.privileges).unwrap_or(&none);
            let after = d.schemas.iter().find(|x| x.database == db).map(|x| &x.privileges).unwrap_or(&none);
            // W GRANT `_` i `%` w nazwie bazy sa wzorcem - nazwa jak w katalogu (SCHEMA_PRIVILEGES)
            let target = format!("{}.*", q(db));
            let grant = added(before, after);
            if !grant.is_empty() {
                s.push(format!("GRANT {} ON {target} TO {a};", joined(&grant)));
            }
            let revoke = added(after, before);
            if !revoke.is_empty() {
                s.push(format!("REVOKE {} ON {target} FROM {a};", joined(&revoke)));
            }
        }
        Ok(s)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exec() -> ScriptOpts {
        ScriptOpts::default()
    }

    #[test]
    fn mssql_new_login_with_roles_and_mapping() {
        let d = MssqlLogin {
            name: "app".into(),
            login_type: "sql".into(),
            password: Some("p'w".into()),
            check_policy: true,
            default_database: "Shop".into(),
            enabled: true,
            server_roles: vec!["dbcreator".into()],
            mappings: vec![MssqlMapping {
                database: "Shop".into(),
                user: String::new(),
                default_schema: Some("sales".into()),
                roles: vec!["db_datareader".into()],
            }],
            ..Default::default()
        };
        let s = alter_statements(None, &Principal::MssqlLogin(d), &exec()).unwrap();
        assert_eq!(
            s,
            vec![
                "CREATE LOGIN [app] WITH PASSWORD = N'p''w', DEFAULT_DATABASE = [Shop], CHECK_EXPIRATION = OFF, CHECK_POLICY = ON;",
                "ALTER SERVER ROLE [dbcreator] ADD MEMBER [app];",
                "USE [Shop];",
                "CREATE USER [app] FOR LOGIN [app] WITH DEFAULT_SCHEMA = [sales];",
                "ALTER ROLE [db_datareader] ADD MEMBER [app];",
                "USE [master];",
            ]
        );
    }

    #[test]
    fn mssql_login_diff() {
        let o = MssqlLogin {
            name: "app".into(),
            login_type: "sql".into(),
            enabled: true,
            default_database: "master".into(),
            server_roles: vec!["sysadmin".into()],
            mappings: vec![
                MssqlMapping { database: "A".into(), user: "app".into(), roles: vec!["db_owner".into()], ..Default::default() },
                MssqlMapping { database: "B".into(), user: "app_b".into(), ..Default::default() },
            ],
            ..Default::default()
        };
        let mut d = o.clone();
        d.enabled = false;
        d.server_roles.clear();
        d.mappings[0].roles = vec!["db_datareader".into()];
        d.mappings.remove(1);
        let s = alter_statements(Some(&Principal::MssqlLogin(o.clone())), &Principal::MssqlLogin(d), &exec()).unwrap();
        assert_eq!(
            s,
            vec![
                "ALTER LOGIN [app] DISABLE;",
                "ALTER SERVER ROLE [sysadmin] DROP MEMBER [app];",
                "USE [A];",
                "ALTER ROLE [db_datareader] ADD MEMBER [app];",
                "ALTER ROLE [db_owner] DROP MEMBER [app];",
                "USE [B];",
                "DROP USER [app_b];",
                "USE [master];",
            ]
        );
        // Bez zmian = brak instrukcji
        let same = alter_statements(Some(&Principal::MssqlLogin(o.clone())), &Principal::MssqlLogin(o), &exec());
        assert!(same.unwrap().is_empty());
    }

    #[test]
    fn mssql_must_change_requires_policy() {
        let d = MssqlLogin {
            name: "x".into(),
            login_type: "sql".into(),
            password: Some("a".into()),
            must_change: true,
            check_policy: true,
            ..Default::default()
        };
        assert!(alter_statements(None, &Principal::MssqlLogin(d), &exec()).is_err());
    }

    #[test]
    fn script_masks_password() {
        let d = MssqlLogin { name: "x".into(), login_type: "sql".into(), password: Some("secret".into()), ..Default::default() };
        let s = alter_statements(None, &Principal::MssqlLogin(d), &ScriptOpts::script()).unwrap();
        assert!(s[0].starts_with("--"));
        assert!(s.iter().all(|l| !l.contains("secret")));
        // Skrypt CREATE istniejacego loginu (bez hasla) - z maska zamiast bledu
        let existing = MssqlLogin { name: "x".into(), login_type: "sql".into(), ..Default::default() };
        assert!(alter_statements(None, &Principal::MssqlLogin(existing), &ScriptOpts::script()).is_ok());
    }

    #[test]
    fn mssql_db_user_and_role() {
        let o = MssqlDbUser {
            database: "Shop".into(),
            name: "u".into(),
            user_type: "login".into(),
            login: Some("old".into()),
            roles: vec!["r1".into()],
            ..Default::default()
        };
        let mut d = o.clone();
        d.name = "u2".into();
        d.login = Some("new".into());
        d.default_schema = Some("s".into());
        d.roles = vec!["r2".into()];
        let s = alter_statements(Some(&Principal::MssqlDbUser(o)), &Principal::MssqlDbUser(d), &exec()).unwrap();
        assert_eq!(
            s,
            vec![
                "USE [Shop];",
                "ALTER USER [u] WITH NAME = [u2], DEFAULT_SCHEMA = [s], LOGIN = [new];",
                "ALTER ROLE [r2] ADD MEMBER [u2];",
                "ALTER ROLE [r1] DROP MEMBER [u2];",
            ]
        );
        let role = MssqlRole { name: "rw".into(), database: Some("Shop".into()), members: vec!["u".into()], ..Default::default() };
        let s = alter_statements(None, &Principal::MssqlDbRole(role), &exec()).unwrap();
        assert_eq!(s, vec!["USE [Shop];", "CREATE ROLE [rw];", "ALTER ROLE [rw] ADD MEMBER [u];"]);
    }

    #[test]
    fn pg_role_create_and_alter() {
        let d = PgRole {
            name: "app".into(),
            password: Some("a\\b".into()),
            can_login: true,
            inherit: true,
            connection_limit: -1,
            member_of: vec![PgMembership { role: "readers".into(), admin: false }],
            databases: vec![PgDatabaseAccess { database: "shop".into(), connect: true, ..Default::default() }],
            ..Default::default()
        };
        let s = alter_statements(None, &Principal::PgRole(d.clone()), &exec()).unwrap();
        assert_eq!(
            s,
            vec![
                "CREATE ROLE \"app\" WITH LOGIN PASSWORD E'a\\\\b';",
                "GRANT \"readers\" TO \"app\";",
                "GRANT CONNECT ON DATABASE \"shop\" TO \"app\";",
            ]
        );
        let mut e = d.clone();
        e.password = None;
        e.create_db = true;
        e.valid_until = Some("2030-01-01".into());
        e.member_of[0].admin = true;
        e.databases[0] = PgDatabaseAccess { database: "shop".into(), create: true, ..Default::default() };
        let s = alter_statements(Some(&Principal::PgRole(d)), &Principal::PgRole(e), &exec()).unwrap();
        assert_eq!(
            s,
            vec![
                "ALTER ROLE \"app\" WITH CREATEDB VALID UNTIL '2030-01-01';",
                "GRANT \"readers\" TO \"app\" WITH ADMIN OPTION;",
                "GRANT CREATE ON DATABASE \"shop\" TO \"app\";",
                "REVOKE CONNECT ON DATABASE \"shop\" FROM \"app\";",
            ]
        );
    }

    #[test]
    fn mysql_account_grants() {
        let o = MysqlAccount {
            name: "app".into(),
            host: "%".into(),
            global_privileges: vec!["PROCESS".into()],
            schemas: vec![MysqlSchemaAccess { database: "shop".into(), privileges: vec!["SELECT".into()] }],
            ..Default::default()
        };
        let mut d = o.clone();
        d.password = Some("it's\\".into());
        d.locked = true;
        d.global_privileges.clear();
        d.roles = vec![MysqlRoleRef { name: "reader".into(), host: "%".into() }];
        d.schemas[0].privileges = vec!["SELECT".into(), "INSERT".into()];
        let s = alter_statements(Some(&Principal::MysqlAccount(o)), &Principal::MysqlAccount(d.clone()), &exec()).unwrap();
        assert_eq!(
            s,
            vec![
                "ALTER USER `app`@`%` IDENTIFIED BY 'it''s\\\\';",
                "ALTER USER `app`@`%` ACCOUNT LOCK;",
                "REVOKE PROCESS ON *.* FROM `app`@`%`;",
                "GRANT `reader`@`%` TO `app`@`%`;",
                "GRANT INSERT ON `shop`.* TO `app`@`%`;",
            ]
        );
        d.global_privileges = vec!["SELECT; DROP".into()];
        assert!(alter_statements(None, &Principal::MysqlAccount(d), &exec()).is_err());
    }

    #[test]
    fn drop_statements_per_folder() {
        let r = |folder, name: &str, host: Option<&str>, db: Option<&str>| PrincipalRef {
            folder,
            name: Some(name.into()),
            host: host.map(Into::into),
            database: db.map(Into::into),
        };
        assert_eq!(drop_statements(&r(SecurityFolder::Logins, "a]b", None, None)).unwrap(), vec!["DROP LOGIN [a]]b];"]);
        assert_eq!(
            drop_statements(&r(SecurityFolder::DbUsers, "u", None, Some("Shop"))).unwrap(),
            vec!["USE [Shop];", "DROP USER [u];"]
        );
        assert_eq!(drop_statements(&r(SecurityFolder::GroupRoles, "g", None, None)).unwrap(), vec!["DROP ROLE \"g\";"]);
        assert_eq!(drop_statements(&r(SecurityFolder::Users, "u", Some("%"), None)).unwrap(), vec!["DROP USER `u`@`%`;"]);
        assert_eq!(drop_statements(&r(SecurityFolder::Roles, "r", Some(""), None)).unwrap(), vec!["DROP ROLE `r`;"]);
    }
}
