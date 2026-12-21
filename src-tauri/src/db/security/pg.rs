//! Generator SQL rol PostgreSQL. Haslo przychodzi juz jako weryfikator (SCRAM/MD5)
//! policzony w `db/postgres/security.rs` - tu tylko literal.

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

/// `CREATE/ALTER ROLE ... WITH <parts>` z opcjonalnym haslem na koncu.
fn role_statement(head: &str, parts: &[String], pw: Option<&PasswordLiteral>) -> Option<Statement> {
    match pw {
        Some(pw) => Some(Statement::with_password(pw, |lit| {
            let mut all = parts.to_vec();
            all.push(format!("PASSWORD {lit}"));
            format!("{head} WITH {};", all.join(" "))
        })),
        None if parts.is_empty() => None,
        None => Some(format!("{head} WITH {};", parts.join(" ")).into()),
    }
}

pub fn role(o: Option<&PgRole>, d: &PgRole, password: PasswordChange<'_>) -> Result<Vec<Statement>, DbError> {
    required(&d.name, "Role name")?;
    let qr = q(&d.name);
    let pw = password.literal(string);
    let mut s: Vec<Statement> = Vec::new();
    let mut parts: Vec<String> = Vec::new();
    match o {
        None => {
            for (i, (value, yes, no, default)) in flags(d).into_iter().enumerate() {
                // LOGIN/NOLOGIN zawsze - od razu widac, czy to konto, czy grupa
                if i == 0 || value != default {
                    parts.push(if value { yes } else { no }.to_string());
                }
            }
            if d.connection_limit != -1 {
                parts.push(format!("CONNECTION LIMIT {}", d.connection_limit));
            }
            if let Some(until) = non_empty(&d.valid_until) {
                parts.push(format!("VALID UNTIL {}", string(until)));
            }
            s.extend(role_statement(&format!("CREATE ROLE {qr}"), &parts, pw.as_ref()));
        }
        Some(o) => {
            if o.name != d.name {
                if o.builtin {
                    return Err(err("Built-in roles cannot be renamed"));
                }
                s.push(format!("ALTER ROLE {} RENAME TO {qr};", q(&o.name)).into());
            }
            for ((old, ..), (new, yes, no, _)) in flags(o).into_iter().zip(flags(d)) {
                if old != new {
                    parts.push(if new { yes } else { no }.to_string());
                }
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
            s.extend(role_statement(&format!("ALTER ROLE {qr}"), &parts, pw.as_ref()));
        }
    }

    let old_member_of: &[PgMembership] = o.map(|o| &o.member_of[..]).unwrap_or(&[]);
    for m in &d.member_of {
        let admin = " WITH ADMIN OPTION";
        match old_member_of.iter().find(|x| x.role == m.role) {
            None => s.push(
                format!("GRANT {} TO {qr}{};", q(&m.role), if m.admin { admin } else { "" }).into(),
            ),
            Some(old) if old.admin != m.admin => s.push(
                if m.admin {
                    format!("GRANT {} TO {qr}{admin};", q(&m.role))
                } else {
                    format!("REVOKE ADMIN OPTION FOR {} FROM {qr};", q(&m.role))
                }
                .into(),
            ),
            Some(_) => {}
        }
    }
    for old in old_member_of {
        if !d.member_of.iter().any(|m| m.role == old.role) {
            s.push(format!("REVOKE {} FROM {qr};", q(&old.role)).into());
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
        let grant: Vec<&str> = before.iter().zip(&after).filter(|(b, a)| !b.0 && a.0).map(|(_, a)| a.1).collect();
        let revoke: Vec<&str> = before.iter().zip(&after).filter(|(b, a)| b.0 && !a.0).map(|(_, a)| a.1).collect();
        if !grant.is_empty() {
            s.push(format!("GRANT {} ON DATABASE {} TO {qr};", grant.join(", "), q(db)).into());
        }
        if !revoke.is_empty() {
            s.push(format!("REVOKE {} ON DATABASE {} FROM {qr};", revoke.join(", "), q(db)).into());
        }
    }
    Ok(s)
}
