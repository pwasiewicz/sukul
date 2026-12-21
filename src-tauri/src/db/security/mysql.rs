//! Generator SQL kont i rol MySQL/MariaDB.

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

fn joined(list: &[&Privilege]) -> String {
    list.iter().map(|p| p.as_str()).collect::<Vec<_>>().join(", ")
}

/// Nazwa bazy jako literal w GRANT: `_` i `%` sa tam wzorcem (przy partial_revokes=OFF),
/// wiec `my_db` pasowaloby tez do `myXdb`. Escapowane znaczy dokladnie te baze w obu trybach.
fn escape_schema(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for c in name.chars() {
        if matches!(c, '_' | '%' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// Nazwa z katalogu (`SCHEMA_PRIVILEGES.TABLE_SCHEMA` - postac z GRANT) → (nazwa, wzorzec?).
/// Przy `wildcards` (partial_revokes=OFF) niecytowane `_`/`%` czynia wpis wzorcem - zostaje
/// dokladnie jak w katalogu. Inaczej escapy sa zdejmowane (zwykla nazwa bazy).
pub fn parse_schema_pattern(raw: &str, wildcards: bool) -> (String, bool) {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => match chars.next() {
                Some(n @ ('_' | '%' | '\\')) => out.push(n),
                Some(n) => {
                    out.push('\\');
                    out.push(n);
                }
                None => out.push('\\'),
            },
            '_' | '%' if wildcards => return (raw.to_string(), true),
            c => out.push(c),
        }
    }
    (out, false)
}

/// Klucz wpisu: (nazwa, wzorzec?) - zwykla baza i wzorzec o tym samym tekscie to rozne wpisy.
fn key(x: &MysqlSchemaAccess) -> (&str, bool) {
    (x.database.as_str(), x.pattern)
}

fn schema_target(access: (&str, bool)) -> String {
    let (name, pattern) = access;
    let name = if pattern { name.to_string() } else { escape_schema(name) };
    format!("{}.*", q(&name))
}

pub fn account(
    o: Option<&MysqlAccount>,
    d: &MysqlAccount,
    password: PasswordChange<'_>,
    opts: &ScriptOpts,
) -> Result<Vec<Statement>, DbError> {
    required(&d.name, if d.is_role { "Role name" } else { "User name" })?;
    if !d.is_role {
        required(&d.host, "Host")?;
    }
    let a = account_name(&d.name, &d.host);
    let pw = if d.is_role { None } else { password.literal(|p| string(p, opts)) };
    let mut s: Vec<Statement> = Vec::new();
    match o {
        None => {
            if d.is_role {
                s.push(format!("CREATE ROLE {a};").into());
            } else {
                let lock = if d.locked { " ACCOUNT LOCK" } else { "" };
                s.push(match &pw {
                    Some(pw) => Statement::with_password(pw, |lit| format!("CREATE USER {a} IDENTIFIED BY {lit}{lock};")),
                    None => format!("CREATE USER {a}{lock};").into(),
                });
            }
        }
        Some(o) => {
            if o.name != d.name || o.host != d.host {
                if d.mariadb && d.is_role {
                    return Err(err("MariaDB roles cannot be renamed"));
                }
                s.push(format!("RENAME USER {} TO {a};", account_name(&o.name, &o.host)).into());
            }
            if !d.is_role {
                if let Some(pw) = &pw {
                    s.push(Statement::with_password(pw, |lit| format!("ALTER USER {a} IDENTIFIED BY {lit};")));
                }
                if o.locked != d.locked {
                    s.push(format!("ALTER USER {a} ACCOUNT {};", if d.locked { "LOCK" } else { "UNLOCK" }).into());
                }
            }
        }
    }

    let empty = MysqlAccount::default();
    let o = o.unwrap_or(&empty);
    let mut grants: Vec<String> = Vec::new();
    let grant = added(&o.global_privileges, &d.global_privileges);
    if !grant.is_empty() {
        grants.push(format!("GRANT {} ON *.* TO {a};", joined(&grant)));
    }
    let revoke = added(&d.global_privileges, &o.global_privileges);
    if !revoke.is_empty() {
        grants.push(format!("REVOKE {} ON *.* FROM {a};", joined(&revoke)));
    }
    if o.grant_option != d.grant_option {
        grants.push(if d.grant_option {
            format!("GRANT USAGE ON *.* TO {a} WITH GRANT OPTION;")
        } else {
            format!("REVOKE GRANT OPTION ON *.* FROM {a};")
        });
    }

    let role_names =
        |list: Vec<&MysqlRoleRef>| list.iter().map(|r| account_name(&r.name, &r.host)).collect::<Vec<_>>().join(", ");
    let grant_roles = added(&o.roles, &d.roles);
    if !grant_roles.is_empty() {
        grants.push(format!("GRANT {} TO {a};", role_names(grant_roles)));
    }
    let revoke_roles = added(&d.roles, &o.roles);
    if !revoke_roles.is_empty() {
        grants.push(format!("REVOKE {} FROM {a};", role_names(revoke_roles)));
    }

    let mut dbs: Vec<(&str, bool)> = d.schemas.iter().map(key).collect();
    for x in &o.schemas {
        if !dbs.contains(&key(x)) {
            dbs.push(key(x));
        }
    }
    let none: Vec<Privilege> = Vec::new();
    for db in dbs {
        let privileges = |list: &'_ [MysqlSchemaAccess]| {
            list.iter().find(|x| key(x) == db).map(|x| x.privileges.clone()).unwrap_or_else(|| none.clone())
        };
        let (before, after) = (privileges(&o.schemas), privileges(&d.schemas));
        let target = schema_target(db);
        let grant = added(&before, &after);
        if !grant.is_empty() {
            grants.push(format!("GRANT {} ON {target} TO {a};", joined(&grant)));
        }
        let revoke = added(&after, &before);
        if !revoke.is_empty() {
            grants.push(format!("REVOKE {} ON {target} FROM {a};", joined(&revoke)));
        }
    }
    s.extend(grants.into_iter().map(Statement::from));
    Ok(s)
}
