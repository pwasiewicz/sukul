//! Generator SQL kont i rol SQL Server.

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

pub fn login(o: Option<&MssqlLogin>, d: &MssqlLogin, password: PasswordChange<'_>) -> Result<Vec<Statement>, DbError> {
    required(&d.name, "Login name")?;
    let ql = q(&d.name);
    let sql_login = d.login_type == MssqlLoginType::Sql;
    let pw = password.literal(string);
    if sql_login && d.must_change && (!d.check_policy || !d.check_expiration) {
        return Err(err(
            "\"User must change password at next login\" requires enforced password policy and expiration",
        ));
    }
    let must_change = if d.must_change { " MUST_CHANGE" } else { "" };
    let mut s: Vec<Statement> = Vec::new();

    match o {
        None => {
            let mut with = Vec::new();
            let head = match d.login_type {
                MssqlLoginType::Sql => format!("CREATE LOGIN {ql}"),
                MssqlLoginType::Windows | MssqlLoginType::WindowsGroup => format!("CREATE LOGIN {ql} FROM WINDOWS"),
                MssqlLoginType::Other => return Err(err("Only SQL Server and Windows logins can be created here")),
            };
            if !d.default_database.is_empty() {
                with.push(format!("DEFAULT_DATABASE = {}", q(&d.default_database)));
            }
            if sql_login {
                with.push(format!("CHECK_EXPIRATION = {}", on_off(d.check_expiration)));
                with.push(format!("CHECK_POLICY = {}", on_off(d.check_policy)));
                let pw = pw.ok_or_else(|| err("A password is required for a SQL Server login"))?;
                s.push(Statement::with_password(&pw, |lit| {
                    let mut all = vec![format!("PASSWORD = {lit}{must_change}")];
                    all.extend(with.iter().cloned());
                    format!("{head} WITH {};", all.join(", "))
                }));
            } else if with.is_empty() {
                s.push(format!("{head};").into());
            } else {
                s.push(format!("{head} WITH {};", with.join(", ")).into());
            }
            if !d.enabled {
                s.push(format!("ALTER LOGIN {ql} DISABLE;").into());
            }
        }
        Some(o) => {
            if o.name != d.name {
                s.push(format!("ALTER LOGIN {} WITH NAME = {ql};", q(&o.name)).into());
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
                    s.push(format!("ALTER LOGIN {ql} WITH {};", policy.join(", ")).into());
                }
                if let Some(pw) = &pw {
                    s.push(Statement::with_password(pw, |lit| {
                        format!("ALTER LOGIN {ql} WITH PASSWORD = {lit}{must_change};")
                    }));
                }
            }
            if o.default_database != d.default_database && !d.default_database.is_empty() {
                s.push(format!("ALTER LOGIN {ql} WITH DEFAULT_DATABASE = {};", q(&d.default_database)).into());
            }
            if o.enabled != d.enabled {
                s.push(format!("ALTER LOGIN {ql} {};", if d.enabled { "ENABLE" } else { "DISABLE" }).into());
            }
        }
    }

    let (old_roles, old_maps): (&[String], &[MssqlMapping]) =
        o.map(|o| (&o.server_roles[..], &o.mappings[..])).unwrap_or((&[], &[]));
    for r in added(old_roles, &d.server_roles) {
        s.push(format!("ALTER SERVER ROLE {} ADD MEMBER {ql};", q(r)).into());
    }
    for r in added(&d.server_roles, old_roles) {
        s.push(format!("ALTER SERVER ROLE {} DROP MEMBER {ql};", q(r)).into());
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
            s.push(format!("USE {};", q(db)).into());
            s.extend(block.into_iter().map(Statement::from));
            used_db = true;
        }
    }
    if used_db {
        s.push("USE [master];".to_string().into());
    }
    Ok(s)
}

pub fn role(o: Option<&MssqlRole>, d: &MssqlRole, server: bool) -> Result<Vec<Statement>, DbError> {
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
    Ok(s.into_iter().map(Statement::from).collect())
}

pub fn db_user(o: Option<&MssqlDbUser>, d: &MssqlDbUser) -> Result<Vec<Statement>, DbError> {
    required(&d.database, "Database")?;
    required(&d.name, "User name")?;
    let qu = q(&d.name);
    let mut s = Vec::new();
    match o {
        None => {
            let schema = non_empty(&d.default_schema)
                .map(|sch| format!(" WITH DEFAULT_SCHEMA = {}", q(sch)))
                .unwrap_or_default();
            match d.user_type {
                MssqlUserType::Login => {
                    let login = non_empty(&d.login).ok_or_else(|| err("Select a login for the user"))?;
                    s.push(format!("CREATE USER {qu} FOR LOGIN {}{schema};", q(login)));
                }
                MssqlUserType::WithoutLogin => s.push(format!("CREATE USER {qu} WITHOUT LOGIN{schema};")),
                MssqlUserType::Other => {
                    return Err(err("Only users for a login or without login can be created here"))
                }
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
            if d.user_type == MssqlUserType::Login && o.login != d.login {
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
    Ok(s.into_iter().map(Statement::from).collect())
}
