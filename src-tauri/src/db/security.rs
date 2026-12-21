//! Konta i role: folder Security w drzewie i okno wlasciwosci (jak w SSMS).
//!
//! Okno edytuje kopie stanu wczytanego z serwera. Zmiany to roznica `original` → `desired`
//! zamieniana na instrukcje (`alter_statements`). Z tego samego kodu powstaje podglad
//! skryptu (hasla zamaskowane) i to, co wykonuje Apply. Haslo nie jest czescia stanu
//! (nie da sie go odczytac) - to osobny parametr zmiany (`PasswordChange`).
//!
//! Tu sa typy, czyste generatory SQL (`security/<silnik>.rs`, bez polaczenia) i trait
//! `SecurityAdmin`, ktory implementuje kazdy silnik w `db/<silnik>/security.rs`.

use std::fmt;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use super::types::DbError;

mod mssql;
mod mysql;
mod pg;
#[cfg(test)]
mod tests;

pub use mysql::parse_schema_pattern;

// ------------------------------------------------------------------ wskazania

/// Folder pod Security. Silnik wynika z polaczenia; foldery bazy (MSSQL) niosa baze.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SecurityFolder {
    /// MSSQL: loginy serwera
    Logins,
    /// MSSQL: role serwera
    ServerRoles,
    /// MSSQL: uzytkownicy bazy
    DbUsers { database: String },
    /// MSSQL: role bazy
    DbRoles { database: String },
    /// PG: role z LOGIN
    LoginRoles,
    /// PG: role bez LOGIN
    GroupRoles,
    /// MySQL: konta
    Users,
    /// MySQL 8 / MariaDB: role
    Roles,
}

impl SecurityFolder {
    pub fn unsupported(&self, engine: &str) -> DbError {
        err(format!("This folder is not available for {engine}"))
    }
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
    /// MySQL: host konta
    #[serde(default)]
    pub host: Option<String>,
}

// ------------------------------------------------------------------ stan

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

impl Principal {
    /// Wskazanie tego obiektu (ponowny odczyt przed Apply).
    pub fn reference(&self) -> PrincipalRef {
        let (folder, name, host) = match self {
            Principal::MssqlLogin(l) => (SecurityFolder::Logins, &l.name, None),
            Principal::MssqlServerRole(r) => (SecurityFolder::ServerRoles, &r.name, None),
            Principal::MssqlDbUser(u) => (SecurityFolder::DbUsers { database: u.database.clone() }, &u.name, None),
            Principal::MssqlDbRole(r) => (
                SecurityFolder::DbRoles { database: r.database.clone().unwrap_or_default() },
                &r.name,
                None,
            ),
            Principal::PgRole(r) => (
                if r.can_login { SecurityFolder::LoginRoles } else { SecurityFolder::GroupRoles },
                &r.name,
                None,
            ),
            Principal::MysqlAccount(a) => (
                if a.is_role { SecurityFolder::Roles } else { SecurityFolder::Users },
                &a.name,
                Some(a.host.clone()),
            ),
        };
        PrincipalRef { folder, name: Some(name.clone()), host }
    }

    /// CREATE bez hasla nie przejdzie (login SQL Server) - skrypt wstawia maske.
    pub fn requires_password(&self) -> bool {
        matches!(self, Principal::MssqlLogin(l) if l.login_type == MssqlLoginType::Sql)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MssqlLoginType {
    #[default]
    Sql,
    Windows,
    WindowsGroup,
    /// Certyfikat, klucz, Entra ID - tylko odczyt
    Other,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct MssqlLogin {
    pub name: String,
    pub login_type: MssqlLoginType,
    /// MUST_CHANGE - ustawiane tylko razem z nowym haslem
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MssqlUserType {
    #[default]
    Login,
    WithoutLogin,
    /// Uzytkownik zawarty, certyfikat, klucz - tylko odczyt
    Other,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct MssqlDbUser {
    pub database: String,
    pub name: String,
    pub user_type: MssqlUserType,
    pub login: Option<String>,
    pub default_schema: Option<String>,
    pub roles: Vec<String>,
    pub builtin: bool,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct PgRole {
    pub name: String,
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
    /// Wtyczka uwierzytelniania (tylko odczyt)
    pub plugin: Option<String>,
    pub locked: bool,
    pub is_role: bool,
    pub mariadb: bool,
    /// Uprawnienia ON *.*
    pub global_privileges: Vec<Privilege>,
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
    /// Nazwa bazy; przy `pattern` - wzorzec dokladnie jak w katalogu
    pub database: String,
    /// Wpis z niecytowanym `_`/`%` (pasuje do wielu baz) - zapisywany bez zmian.
    /// Zwykla nazwa w GRANT jest escapowana, zeby nie stala sie wzorcem.
    pub pattern: bool,
    pub privileges: Vec<Privilege>,
}

/// Nazwa uprawnienia MySQL (`SELECT`, `CREATE TEMPORARY TABLES`, `BACKUP_ADMIN`). Idzie do
/// SQL wprost, wiec przy deserializacji: tylko litery, `_` i pojedyncze spacje.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct Privilege(String);

impl Privilege {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for Privilege {
    type Error = String;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        let upper = value.trim().to_ascii_uppercase();
        let valid = !upper.is_empty()
            && upper.chars().all(|c| c.is_ascii_uppercase() || c == '_' || c == ' ')
            && !upper.contains("  ");
        if valid {
            Ok(Privilege(upper))
        } else {
            Err(format!("Invalid privilege name: {value}"))
        }
    }
}

impl TryFrom<&str> for Privilege {
    type Error = String;

    fn try_from(value: &str) -> Result<Self, Self::Error> {
        Privilege::try_from(value.to_string())
    }
}

impl From<Privilege> for String {
    fn from(p: Privilege) -> String {
        p.0
    }
}

// ------------------------------------------------------------------ listy wyboru

/// Bazy z rolami do mapowania loginu (MSSQL).
#[derive(Debug, Clone, Default, Serialize)]
pub struct DatabaseRoles {
    pub database: String,
    pub roles: Vec<String>,
}

/// Listy wyboru w oknie - wg rodzaju obiektu.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SecurityOptions {
    MssqlLogin {
        /// Role serwera
        server_roles: Vec<String>,
        /// Domyslna baza
        databases: Vec<String>,
        /// Bazy dostepne do mapowania z ich rolami
        mapping_databases: Vec<DatabaseRoles>,
    },
    MssqlServerRole {
        members: Vec<String>,
    },
    MssqlDbUser {
        roles: Vec<String>,
        logins: Vec<String>,
        schemas: Vec<String>,
    },
    MssqlDbRole {
        members: Vec<String>,
        owners: Vec<String>,
    },
    PgRole {
        roles: Vec<String>,
        databases: Vec<String>,
    },
    MysqlAccount {
        databases: Vec<String>,
        roles: Vec<MysqlRoleRef>,
        global_privileges: Vec<Privilege>,
        schema_privileges: Vec<Privilege>,
        /// Serwer obsluguje role (MySQL 8 / MariaDB)
        supports_roles: bool,
    },
}

#[derive(Debug, Clone, Serialize)]
pub struct PrincipalEditor {
    pub principal: Principal,
    pub options: SecurityOptions,
    pub is_new: bool,
}

// ------------------------------------------------------------------ haslo i instrukcje

/// Haslo z okna. `Debug` bez tresci, bez `Serialize` - nigdy nie wraca do frontendu.
#[derive(Clone, Deserialize)]
#[serde(transparent)]
pub struct Secret(String);

impl Secret {
    pub fn new(value: String) -> Self {
        Secret(value)
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret(********)")
    }
}

/// Zmiana hasla w jednej operacji.
#[derive(Debug, Clone, Copy)]
pub enum PasswordChange<'a> {
    Keep,
    /// Nowe haslo (Apply)
    Set(&'a Secret),
    /// Skrypt: haslo bedzie ustawione, ale tresci nie ma (maska nie jest literalem -
    /// skrypt bez podmiany sie nie wykona)
    Masked,
}

impl<'a> PasswordChange<'a> {
    pub fn from_option(secret: Option<&'a Secret>) -> Self {
        match secret {
            Some(s) if !s.expose().is_empty() => PasswordChange::Set(s),
            _ => PasswordChange::Keep,
        }
    }

    /// Literal hasla: do wykonania i do pokazania. `quote` sklada literal silnika.
    fn literal(self, quote: impl Fn(&str) -> String) -> Option<PasswordLiteral> {
        match self {
            PasswordChange::Keep => None,
            PasswordChange::Set(s) if s.expose().is_empty() => None,
            PasswordChange::Set(s) => Some(PasswordLiteral { real: quote(s.expose()), shown: MASK.to_string() }),
            PasswordChange::Masked => Some(PasswordLiteral { real: MASK.to_string(), shown: MASK.to_string() }),
        }
    }
}

struct PasswordLiteral {
    real: String,
    shown: String,
}

/// Instrukcja do wykonania i jej postac do pokazania (skrypt, komunikat bledu) - z haslem
/// zamaskowanym. `Debug` pokazuje tylko postac zamaskowana.
#[derive(Clone)]
pub struct Statement {
    sql: String,
    /// Postac bez hasla; None = taka sama jak `sql`
    redacted: Option<String>,
}

impl Statement {
    fn with_password(pw: &PasswordLiteral, build: impl Fn(&str) -> String) -> Self {
        Statement { sql: build(&pw.real), redacted: Some(build(&pw.shown)) }
    }

    pub fn sql(&self) -> &str {
        &self.sql
    }

    /// Postac do pokazania - bez hasla.
    pub fn shown(&self) -> &str {
        self.redacted.as_deref().unwrap_or(&self.sql)
    }

    pub fn has_password(&self) -> bool {
        self.redacted.is_some()
    }

    pub fn is_comment(&self) -> bool {
        self.sql.trim_start().starts_with("--")
    }

    /// `USE` - przelacza baze, nie zmienia kont (licznik wykonanych instrukcji).
    pub fn is_use(&self) -> bool {
        self.sql.starts_with("USE ")
    }
}

impl From<String> for Statement {
    fn from(sql: String) -> Self {
        Statement { sql, redacted: None }
    }
}

impl fmt::Debug for Statement {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_tuple("Statement").field(&self.shown()).finish()
    }
}

/// Opcje zalezne od sesji.
#[derive(Debug, Clone, Copy, Default)]
pub struct ScriptOpts {
    /// MySQL: sql_mode z NO_BACKSLASH_ESCAPES (wtedy `\` w literale nie jest escapem)
    pub no_backslash_escapes: bool,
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

/// Tekst skryptu z instrukcji (hasla zamaskowane).
pub fn script_text(statements: &[Statement]) -> String {
    if statements.is_empty() {
        "-- No changes\n".to_string()
    } else {
        let mut out = statements.iter().map(Statement::shown).collect::<Vec<_>>().join("\n");
        out.push('\n');
        out
    }
}

/// Blad instrukcji z jej trescia (bez hasla); bez transakcji - informacja o juz wykonanych.
pub fn failed_at(mut e: DbError, statement: &Statement, applied: usize, transactional: bool) -> DbError {
    e.message.push_str(&format!("\n\nFailed statement:\n{}", statement.shown()));
    if transactional {
        e.message.push_str("\n\nNo changes were applied (rolled back).");
    } else if applied > 0 {
        e.message.push_str(&format!(
            "\n\n{applied} earlier statement(s) were already applied. Refresh to see the current state."
        ));
    }
    e
}

/// Dopasowanie wariantu `original` do `desired` (inny rodzaj = blad).
macro_rules! same_kind {
    ($original:expr, $variant:ident) => {
        match $original {
            None => None,
            Some(Principal::$variant(o)) => Some(o),
            Some(_) => return Err(mismatch()),
        }
    };
}

/// Instrukcje zmieniajace `original` w `desired` (`original = None` = utworzenie).
pub fn alter_statements(
    original: Option<&Principal>,
    desired: &Principal,
    password: PasswordChange<'_>,
    opts: &ScriptOpts,
) -> Result<Vec<Statement>, DbError> {
    let mut out = match desired {
        Principal::MssqlLogin(d) => mssql::login(same_kind!(original, MssqlLogin), d, password)?,
        Principal::MssqlServerRole(d) => mssql::role(same_kind!(original, MssqlServerRole), d, true)?,
        Principal::MssqlDbRole(d) => mssql::role(same_kind!(original, MssqlDbRole), d, false)?,
        Principal::MssqlDbUser(d) => mssql::db_user(same_kind!(original, MssqlDbUser), d)?,
        Principal::PgRole(d) => pg::role(same_kind!(original, PgRole), d, password)?,
        Principal::MysqlAccount(d) => mysql::account(same_kind!(original, MysqlAccount), d, password, opts)?,
    };
    if matches!(password, PasswordChange::Masked) && out.iter().any(Statement::has_password) {
        out.insert(
            0,
            format!("-- Replace {MASK} with the password: the script does not run until you do.").into(),
        );
    }
    Ok(out)
}

/// DROP konta/roli.
pub fn drop_statements(target: &PrincipalRef) -> Result<Vec<Statement>, DbError> {
    let name = target.name.as_deref().ok_or_else(|| err("Nothing to drop"))?;
    let host = target.host.as_deref().unwrap_or("");
    let s: Vec<String> = match &target.folder {
        SecurityFolder::Logins => vec![format!("DROP LOGIN {};", mssql::q(name))],
        SecurityFolder::ServerRoles => vec![format!("DROP SERVER ROLE {};", mssql::q(name))],
        SecurityFolder::DbUsers { database } => {
            vec![format!("USE {};", mssql::q(database)), format!("DROP USER {};", mssql::q(name))]
        }
        SecurityFolder::DbRoles { database } => {
            vec![format!("USE {};", mssql::q(database)), format!("DROP ROLE {};", mssql::q(name))]
        }
        SecurityFolder::LoginRoles | SecurityFolder::GroupRoles => vec![format!("DROP ROLE {};", pg::q(name))],
        SecurityFolder::Users => vec![format!("DROP USER {};", mysql::account_name(name, host))],
        SecurityFolder::Roles => vec![format!("DROP ROLE {};", mysql::account_name(name, host))],
    };
    Ok(s.into_iter().map(Statement::from).collect())
}

// ------------------------------------------------------------------ silniki

/// Konta i role serwera - implementuje kazdy silnik (`DatabaseBackend::security`).
#[async_trait]
pub trait SecurityAdmin: Send + Sync {
    /// Konta/role w folderze.
    async fn list(&self, folder: &SecurityFolder) -> Result<Vec<PrincipalItem>, DbError>;

    /// Stan konta/roli do okna wlasciwosci z listami wyboru (`name = None` - nowy obiekt).
    async fn load(&self, target: &PrincipalRef) -> Result<PrincipalEditor, DbError>;

    /// Zmiany `original` → `desired`. `original` z okna jest tylko do porownania: roznica
    /// liczona jest od stanu odczytanego teraz z serwera (`verified_original`).
    async fn apply(
        &self,
        original: Option<&Principal>,
        desired: &Principal,
        password: Option<&Secret>,
    ) -> Result<(), DbError>;

    async fn drop_principal(&self, target: &PrincipalRef) -> Result<(), DbError>;
}

/// Aktualny stan obiektu z serwera; inny niz w oknie (zmiana w miedzyczasie) = odmowa,
/// zamiast liczyc roznice od nieaktualnej kopii. Reguly (np. wbudowana rola) dzialaja
/// wtedy na danych z serwera, nie z frontendu.
pub async fn verified_original<A: SecurityAdmin + ?Sized>(
    admin: &A,
    original: Option<&Principal>,
) -> Result<Option<Principal>, DbError> {
    let Some(original) = original else {
        return Ok(None);
    };
    let current = admin.load(&original.reference()).await?.principal;
    if &current != original {
        return Err(err(
            "The object was changed on the server after this window was opened. \
             Close the window and open it again to see the current state.",
        ));
    }
    Ok(Some(current))
}
