use super::*;

fn exec() -> ScriptOpts {
    ScriptOpts::default()
}

fn secret(s: &str) -> Secret {
    Secret::new(s.to_string())
}

/// Instrukcje do wykonania.
fn sql(statements: &[Statement]) -> Vec<&str> {
    statements.iter().map(Statement::sql).collect()
}

fn privs(list: &[&str]) -> Vec<Privilege> {
    list.iter().map(|p| Privilege::try_from(*p).unwrap()).collect()
}

#[test]
fn mssql_new_login_with_roles_and_mapping() {
    let d = MssqlLogin {
        name: "app".into(),
        login_type: MssqlLoginType::Sql,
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
    let pw = secret("p'w");
    let s = alter_statements(None, &Principal::MssqlLogin(d), PasswordChange::Set(&pw), &exec()).unwrap();
    assert_eq!(
        sql(&s),
        vec![
            "CREATE LOGIN [app] WITH PASSWORD = N'p''w', DEFAULT_DATABASE = [Shop], CHECK_EXPIRATION = OFF, CHECK_POLICY = ON;",
            "ALTER SERVER ROLE [dbcreator] ADD MEMBER [app];",
            "USE [Shop];",
            "CREATE USER [app] FOR LOGIN [app] WITH DEFAULT_SCHEMA = [sales];",
            "ALTER ROLE [db_datareader] ADD MEMBER [app];",
            "USE [master];",
        ]
    );
    // Postac do pokazania (blad, skrypt) - bez hasla
    assert!(s.iter().all(|st| !st.shown().contains("p''w")));
    assert!(!format!("{s:?}").contains("p''w"));
}

#[test]
fn mssql_login_diff() {
    let o = MssqlLogin {
        name: "app".into(),
        login_type: MssqlLoginType::Sql,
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
    let s = alter_statements(
        Some(&Principal::MssqlLogin(o.clone())),
        &Principal::MssqlLogin(d),
        PasswordChange::Keep,
        &exec(),
    )
    .unwrap();
    assert_eq!(
        sql(&s),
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
    let same = alter_statements(
        Some(&Principal::MssqlLogin(o.clone())),
        &Principal::MssqlLogin(o),
        PasswordChange::Keep,
        &exec(),
    );
    assert!(same.unwrap().is_empty());
}

#[test]
fn mssql_must_change_requires_policy() {
    let d = MssqlLogin {
        name: "x".into(),
        login_type: MssqlLoginType::Sql,
        must_change: true,
        check_policy: true,
        ..Default::default()
    };
    let pw = secret("a");
    assert!(alter_statements(None, &Principal::MssqlLogin(d), PasswordChange::Set(&pw), &exec()).is_err());
}

#[test]
fn mssql_new_sql_login_requires_password() {
    let d = MssqlLogin { name: "x".into(), login_type: MssqlLoginType::Sql, ..Default::default() };
    assert!(alter_statements(None, &Principal::MssqlLogin(d), PasswordChange::Keep, &exec()).is_err());
}

#[test]
fn script_masks_password_and_does_not_run() {
    let d = MssqlLogin { name: "x".into(), login_type: MssqlLoginType::Sql, ..Default::default() };
    let s = alter_statements(None, &Principal::MssqlLogin(d), PasswordChange::Masked, &exec()).unwrap();
    assert!(s[0].is_comment());
    // Maska nie jest literalem - skrypt bez podmiany konczy sie bledem skladni
    assert!(s[1].sql().contains("PASSWORD = ********"));
    let text = script_text(&s);
    assert!(text.contains("PASSWORD = ********"));
}

#[test]
fn failed_statement_message_has_no_password() {
    let d = PgRole { name: "app".into(), can_login: true, inherit: true, connection_limit: -1, ..Default::default() };
    let pw = secret("topsecret");
    let s = alter_statements(None, &Principal::PgRole(d), PasswordChange::Set(&pw), &exec()).unwrap();
    assert!(s[0].sql().contains("topsecret"));
    let e = failed_at(DbError::from("boom".to_string()), &s[0], 0, true);
    assert!(!e.message.contains("topsecret"));
    assert!(e.message.contains("PASSWORD ********"));
    assert_eq!(format!("{pw:?}"), "Secret(********)");
}

#[test]
fn mssql_db_user_and_role() {
    let o = MssqlDbUser {
        database: "Shop".into(),
        name: "u".into(),
        user_type: MssqlUserType::Login,
        login: Some("old".into()),
        roles: vec!["r1".into()],
        ..Default::default()
    };
    let mut d = o.clone();
    d.name = "u2".into();
    d.login = Some("new".into());
    d.default_schema = Some("s".into());
    d.roles = vec!["r2".into()];
    let s = alter_statements(Some(&Principal::MssqlDbUser(o)), &Principal::MssqlDbUser(d), PasswordChange::Keep, &exec())
        .unwrap();
    assert_eq!(
        sql(&s),
        vec![
            "USE [Shop];",
            "ALTER USER [u] WITH NAME = [u2], DEFAULT_SCHEMA = [s], LOGIN = [new];",
            "ALTER ROLE [r2] ADD MEMBER [u2];",
            "ALTER ROLE [r1] DROP MEMBER [u2];",
        ]
    );
    let role = MssqlRole { name: "rw".into(), database: Some("Shop".into()), members: vec!["u".into()], ..Default::default() };
    let s = alter_statements(None, &Principal::MssqlDbRole(role), PasswordChange::Keep, &exec()).unwrap();
    assert_eq!(sql(&s), vec!["USE [Shop];", "CREATE ROLE [rw];", "ALTER ROLE [rw] ADD MEMBER [u];"]);
}

#[test]
fn kind_mismatch_is_rejected() {
    let o = Principal::PgRole(PgRole { name: "a".into(), ..Default::default() });
    let d = Principal::MssqlServerRole(MssqlRole { name: "a".into(), ..Default::default() });
    assert!(alter_statements(Some(&o), &d, PasswordChange::Keep, &exec()).is_err());
}

#[test]
fn pg_role_create_and_alter() {
    let d = PgRole {
        name: "app".into(),
        can_login: true,
        inherit: true,
        connection_limit: -1,
        member_of: vec![PgMembership { role: "readers".into(), admin: false }],
        databases: vec![PgDatabaseAccess { database: "shop".into(), connect: true, ..Default::default() }],
        ..Default::default()
    };
    let pw = secret("a\\b");
    let s = alter_statements(None, &Principal::PgRole(d.clone()), PasswordChange::Set(&pw), &exec()).unwrap();
    assert_eq!(
        sql(&s),
        vec![
            "CREATE ROLE \"app\" WITH LOGIN PASSWORD E'a\\\\b';",
            "GRANT \"readers\" TO \"app\";",
            "GRANT CONNECT ON DATABASE \"shop\" TO \"app\";",
        ]
    );
    let mut e = d.clone();
    e.create_db = true;
    e.valid_until = Some("2030-01-01".into());
    e.member_of[0].admin = true;
    e.databases[0] = PgDatabaseAccess { database: "shop".into(), create: true, ..Default::default() };
    let s = alter_statements(Some(&Principal::PgRole(d)), &Principal::PgRole(e), PasswordChange::Keep, &exec()).unwrap();
    assert_eq!(
        sql(&s),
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
        global_privileges: privs(&["PROCESS"]),
        schemas: vec![MysqlSchemaAccess { database: "shop".into(), pattern: false, privileges: privs(&["SELECT"]) }],
        ..Default::default()
    };
    let mut d = o.clone();
    d.locked = true;
    d.global_privileges.clear();
    d.roles = vec![MysqlRoleRef { name: "reader".into(), host: "%".into() }];
    d.schemas[0].privileges = privs(&["SELECT", "INSERT"]);
    let pw = secret("it's\\");
    let s = alter_statements(
        Some(&Principal::MysqlAccount(o)),
        &Principal::MysqlAccount(d.clone()),
        PasswordChange::Set(&pw),
        &exec(),
    )
    .unwrap();
    assert_eq!(
        sql(&s),
        vec![
            "ALTER USER `app`@`%` IDENTIFIED BY 'it''s\\\\';",
            "ALTER USER `app`@`%` ACCOUNT LOCK;",
            "REVOKE PROCESS ON *.* FROM `app`@`%`;",
            "GRANT `reader`@`%` TO `app`@`%`;",
            "GRANT INSERT ON `shop`.* TO `app`@`%`;",
        ]
    );
}

#[test]
fn mysql_privilege_names_are_validated() {
    assert!(Privilege::try_from("SELECT; DROP").is_err());
    assert!(Privilege::try_from("").is_err());
    assert_eq!(Privilege::try_from("create temporary tables").unwrap().as_str(), "CREATE TEMPORARY TABLES");
    assert!(serde_json::from_str::<Privilege>("\"SELECT`\"").is_err());
}

#[test]
fn mysql_schema_names_are_escaped_unless_pattern() {
    let d = MysqlAccount {
        name: "app".into(),
        host: "%".into(),
        schemas: vec![
            MysqlSchemaAccess { database: "my_db".into(), pattern: false, privileges: privs(&["SELECT"]) },
            MysqlSchemaAccess { database: "app\\_%".into(), pattern: true, privileges: privs(&["SELECT"]) },
        ],
        ..Default::default()
    };
    let s = alter_statements(None, &Principal::MysqlAccount(d), PasswordChange::Keep, &exec()).unwrap();
    assert_eq!(
        sql(&s),
        vec![
            "CREATE USER `app`@`%`;",
            "GRANT SELECT ON `my\\_db`.* TO `app`@`%`;",
            "GRANT SELECT ON `app\\_%`.* TO `app`@`%`;",
        ]
    );
}

#[test]
fn mysql_schema_pattern_parsing() {
    assert_eq!(parse_schema_pattern("my\\_db", true), ("my_db".into(), false));
    assert_eq!(parse_schema_pattern("shop", true), ("shop".into(), false));
    assert_eq!(parse_schema_pattern("my_db", true), ("my_db".into(), true));
    assert_eq!(parse_schema_pattern("app\\_%", true), ("app\\_%".into(), true));
    // partial_revokes=ON: niecytowane znaki sa doslowne
    assert_eq!(parse_schema_pattern("my_db", false), ("my_db".into(), false));
    assert_eq!(parse_schema_pattern("my\\_db", false), ("my_db".into(), false));
}

#[test]
fn drop_statements_per_folder() {
    let r = |folder, name: &str, host: Option<&str>| PrincipalRef { folder, name: Some(name.into()), host: host.map(Into::into) };
    let drop = |p: PrincipalRef| drop_statements(&p).unwrap().iter().map(|s| s.sql().to_string()).collect::<Vec<_>>();
    assert_eq!(drop(r(SecurityFolder::Logins, "a]b", None)), vec!["DROP LOGIN [a]]b];"]);
    assert_eq!(
        drop(r(SecurityFolder::DbUsers { database: "Shop".into() }, "u", None)),
        vec!["USE [Shop];", "DROP USER [u];"]
    );
    assert_eq!(drop(r(SecurityFolder::GroupRoles, "g", None)), vec!["DROP ROLE \"g\";"]);
    assert_eq!(drop(r(SecurityFolder::Users, "u", Some("%"))), vec!["DROP USER `u`@`%`;"]);
    assert_eq!(drop(r(SecurityFolder::Roles, "r", Some(""))), vec!["DROP ROLE `r`;"]);
}

#[test]
fn folder_and_reference_round_trip() {
    let f: SecurityFolder = serde_json::from_str(r#"{"kind":"db_users","database":"Shop"}"#).unwrap();
    assert_eq!(f, SecurityFolder::DbUsers { database: "Shop".into() });
    assert!(serde_json::from_str::<SecurityFolder>(r#"{"kind":"db_users"}"#).is_err());
    let p = Principal::MysqlAccount(MysqlAccount { name: "r".into(), host: "%".into(), is_role: true, ..Default::default() });
    let r = p.reference();
    assert_eq!(r.folder, SecurityFolder::Roles);
    assert_eq!(r.host.as_deref(), Some("%"));
}
