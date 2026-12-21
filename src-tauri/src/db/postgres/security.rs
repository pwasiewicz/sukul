//! Role PostgreSQL (folder Security: Login Roles / Group Roles). Role sa wspolne dla
//! klastra - zapytania na puli metadanych (domyslna baza), zmiany w jednej transakcji.
//!
//! Haslo idzie do serwera jako weryfikator (SCRAM-SHA-256 albo MD5 wg `password_encryption`,
//! jak `\password` w psql) - jawne haslo nie trafia do logu serwera (`log_statement`).

use async_trait::async_trait;
use futures_util::future::try_join5;
use tokio_postgres::GenericClient;

use super::{map_pool_error, map_query_error, PostgresBackend};
use crate::db::security::{
    alter_statements, drop_statements, failed_at, verified_original, PasswordChange, PgDatabaseAccess, PgMembership,
    PgRole, Principal, PrincipalEditor, PrincipalItem, PrincipalRef, ScriptOpts, Secret, SecurityAdmin,
    SecurityFolder, SecurityOptions, Statement,
};
use crate::db::types::DbError;

const ROLE_SQL: &str = "\
    SELECT rolname::text, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, \
           rolconnlimit, \
           CASE WHEN rolvaliduntil IS NULL OR rolvaliduntil = 'infinity' THEN NULL ELSE rolvaliduntil::text END, \
           rolbypassrls, rolname ~ '^pg_' \
    FROM pg_roles WHERE rolname = $1";

/// PG 16: ta sama rola moze byc nadana kilka razy (rozni nadajacy) - grupowanie.
const MEMBER_OF_SQL: &str = "\
    SELECT r.rolname::text, bool_or(m.admin_option) \
    FROM pg_auth_members m \
    JOIN pg_roles r ON r.oid = m.roleid \
    JOIN pg_roles u ON u.oid = m.member \
    WHERE u.rolname = $1 \
    GROUP BY r.rolname ORDER BY 1";

/// Jawne uprawnienia do baz (datacl NULL = domyslne, bez wpisow dla roli).
const DATABASES_SQL: &str = "\
    SELECT d.datname::text, a.privilege_type \
    FROM pg_database d \
    CROSS JOIN LATERAL aclexplode(d.datacl) a \
    JOIN pg_roles u ON u.oid = a.grantee \
    WHERE u.rolname = $1 AND NOT d.datistemplate \
    ORDER BY 1";

const ENGINE: &str = "PostgreSQL";

/// Weryfikator hasla tak, jak zapisalby go serwer (`password_encryption`); nieznana
/// wartosc - haslo jawne (serwer sam je zaszyfruje).
async fn encode_password<C: GenericClient>(client: &C, role: &str, password: &Secret) -> Result<Secret, DbError> {
    let method: String = client
        .query_one("SELECT current_setting('password_encryption')", &[])
        .await
        .map_err(map_query_error)?
        .get(0);
    let raw = password.expose().as_bytes();
    Ok(match method.as_str() {
        "scram-sha-256" => Secret::new(postgres_protocol::password::scram_sha_256(raw)),
        // PG < 10: on = MD5; MD5 jest solone nazwa roli (po RENAME - nowa nazwa)
        "md5" | "on" => Secret::new(postgres_protocol::password::md5(raw, role)),
        _ => password.clone(),
    })
}

#[async_trait]
impl SecurityAdmin for PostgresBackend {
    async fn list(&self, folder: &SecurityFolder) -> Result<Vec<PrincipalItem>, DbError> {
        let login = match folder {
            SecurityFolder::LoginRoles => true,
            SecurityFolder::GroupRoles => false,
            other => return Err(other.unsupported(ENGINE)),
        };
        let client = self.pool.get().await.map_err(map_pool_error)?;
        let rows = client
            .query(
                "SELECT rolname::text, rolsuper, COALESCE(rolvaliduntil < now(), false), rolname ~ '^pg_' \
                 FROM pg_roles WHERE rolcanlogin = $1 ORDER BY rolname",
                &[&login],
            )
            .await
            .map_err(map_query_error)?;
        Ok(rows
            .iter()
            .map(|r| {
                let superuser: bool = r.get(1);
                let expired: bool = r.get(2);
                let detail = match (superuser, expired) {
                    (true, true) => Some("superuser, expired"),
                    (true, false) => Some("superuser"),
                    (false, true) => Some("expired"),
                    (false, false) => None,
                };
                PrincipalItem {
                    name: r.get(0),
                    host: None,
                    detail: detail.map(str::to_string),
                    disabled: expired,
                    builtin: r.get(3),
                }
            })
            .collect())
    }

    async fn load(&self, target: &PrincipalRef) -> Result<PrincipalEditor, DbError> {
        if !matches!(target.folder, SecurityFolder::LoginRoles | SecurityFolder::GroupRoles) {
            return Err(target.folder.unsupported(ENGINE));
        }
        let name = target.name.clone().unwrap_or_default();
        let client = self.pool.get().await.map_err(map_pool_error)?;
        // Piec zapytan wyslanych razem (pipelining) - przez tunel jedna runda
        let (role_rows, member_rows, db_rows, role_names, databases) = try_join5(
            client.query(ROLE_SQL, &[&name]),
            client.query(MEMBER_OF_SQL, &[&name]),
            client.query(DATABASES_SQL, &[&name]),
            client.query("SELECT rolname::text FROM pg_roles WHERE rolname <> $1 ORDER BY 1", &[&name]),
            client.query("SELECT datname::text FROM pg_database WHERE NOT datistemplate ORDER BY 1", &[]),
        )
        .await
        .map_err(map_query_error)?;

        let options = SecurityOptions::PgRole {
            roles: role_names.iter().map(|r| r.get(0)).collect(),
            databases: databases.iter().map(|r| r.get(0)).collect(),
        };

        let role = if target.name.is_none() {
            PgRole {
                can_login: target.folder == SecurityFolder::LoginRoles,
                inherit: true,
                connection_limit: -1,
                ..Default::default()
            }
        } else {
            let r = role_rows
                .first()
                .ok_or_else(|| DbError::from(format!("Role \"{name}\" not found")))?;
            let mut dbs: Vec<PgDatabaseAccess> = Vec::new();
            for row in &db_rows {
                let db: String = row.get(0);
                let privilege: String = row.get(1);
                if dbs.last().is_none_or(|a| a.database != db) {
                    dbs.push(PgDatabaseAccess { database: db, ..Default::default() });
                }
                let access = dbs.last_mut().expect("pushed above");
                match privilege.as_str() {
                    "CONNECT" => access.connect = true,
                    "CREATE" => access.create = true,
                    "TEMPORARY" => access.temporary = true,
                    _ => {}
                }
            }
            PgRole {
                name: r.get(0),
                superuser: r.get(1),
                inherit: r.get(2),
                create_role: r.get(3),
                create_db: r.get(4),
                can_login: r.get(5),
                replication: r.get(6),
                connection_limit: r.get(7),
                valid_until: r.get(8),
                bypass_rls: r.get(9),
                builtin: r.get(10),
                member_of: member_rows
                    .iter()
                    .map(|m| PgMembership { role: m.get(0), admin: m.get(1) })
                    .collect(),
                databases: dbs,
            }
        };
        Ok(PrincipalEditor { principal: Principal::PgRole(role), options, is_new: target.name.is_none() })
    }

    async fn apply(
        &self,
        original: Option<&Principal>,
        desired: &Principal,
        password: Option<&Secret>,
    ) -> Result<(), DbError> {
        let current = verified_original(self, original).await?;
        let mut client = self.pool.get().await.map_err(map_pool_error)?;
        let encoded = match (desired, PasswordChange::from_option(password)) {
            (Principal::PgRole(role), PasswordChange::Set(pw)) => Some(encode_password(&**client, &role.name, pw).await?),
            _ => None,
        };
        let statements = alter_statements(
            current.as_ref(),
            desired,
            PasswordChange::from_option(encoded.as_ref()),
            &ScriptOpts::default(),
        )?;
        run_in_transaction(&mut client, &statements).await
    }

    async fn drop_principal(&self, target: &PrincipalRef) -> Result<(), DbError> {
        let mut client = self.pool.get().await.map_err(map_pool_error)?;
        run_in_transaction(&mut client, &drop_statements(target)?).await
    }
}

/// Instrukcje w jednej transakcji - role i GRANT-y w PG sa transakcyjne.
async fn run_in_transaction(client: &mut deadpool_postgres::Object, statements: &[Statement]) -> Result<(), DbError> {
    if statements.is_empty() {
        return Ok(());
    }
    let tx = client.transaction().await.map_err(map_query_error)?;
    for stmt in statements.iter().filter(|s| !s.is_comment()) {
        tx.batch_execute(stmt.sql())
            .await
            .map_err(|e| failed_at(map_query_error(e), stmt, 0, true))?;
    }
    tx.commit().await.map_err(map_query_error)
}
