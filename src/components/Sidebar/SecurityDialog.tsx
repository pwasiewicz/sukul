import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import type {
  MssqlDbUser,
  MssqlLogin,
  MssqlMapping,
  MssqlRole,
  MysqlAccount,
  MysqlRoleRef,
  MysqlSchemaAccess,
  OptionsFor,
  PgRole,
  Principal,
  PrincipalEditor,
  PrincipalRef,
  SecurityOptions,
} from "../../types/database";
import { securityApply, securityLoad, securityScript } from "../../api/tauri";
import { formatError, normalizeError } from "../../utils/errors";
import { folderDatabase, principalLabel } from "../../utils/principal";
import { SearchIcon } from "../ui/Icons";

interface SecurityDialogProps {
  connectionId: string;
  serverLabel: string;
  target: PrincipalRef;
  /** Polaczenie oznaczone jako produkcyjne (czerwony kolor) */
  isProduction: boolean;
  onSaved: () => void;
  /** Skrypt zmian do nowej karty (zamyka okno) */
  onOpenScript: (sql: string) => void;
  onClose: () => void;
}

interface Page {
  id: string;
  label: string;
}

const INPUT =
  "h-7 px-2 rounded-md bg-bg-app border border-border focus:border-accent outline-none text-xs text-text-primary disabled:opacity-60 min-w-0";

/** Tytul okna wg rodzaju obiektu. */
function kindLabel(p: Principal): string {
  switch (p.kind) {
    case "mssql_login":
      return "Login";
    case "mssql_server_role":
      return "Server Role";
    case "mssql_db_user":
      return "Database User";
    case "mssql_db_role":
      return "Database Role";
    case "pg_role":
      return p.can_login ? "Login Role" : "Group Role";
    case "mysql_account":
      return p.is_role ? "Role" : "User";
  }
}

function pagesFor(p: Principal, options: SecurityOptions): Page[] {
  switch (p.kind) {
    case "mssql_login":
      return [
        { id: "general", label: "General" },
        { id: "server_roles", label: "Server Roles" },
        { id: "mapping", label: "User Mapping" },
        { id: "status", label: "Status" },
      ];
    case "mssql_server_role":
    case "mssql_db_role":
      return [
        { id: "general", label: "General" },
        { id: "members", label: "Members" },
      ];
    case "mssql_db_user":
      return [
        { id: "general", label: "General" },
        { id: "membership", label: "Membership" },
      ];
    case "pg_role":
      return [
        { id: "general", label: "General" },
        { id: "privileges", label: "Privileges" },
        { id: "membership", label: "Membership" },
        { id: "databases", label: "Databases" },
      ];
    case "mysql_account": {
      const pages: Page[] = [
        { id: "general", label: "General" },
        { id: "global", label: "Global Privileges" },
      ];
      if (options.kind === "mysql_account" && options.supports_roles) pages.push({ id: "roles", label: "Roles" });
      pages.push({ id: "schemas", label: "Schema Privileges" });
      return pages;
    }
  }
}

/** Haslo da sie ustawic (nie mozna go odczytac — puste pole = bez zmian). */
function hasPassword(p: Principal): boolean {
  return (
    (p.kind === "mssql_login" && p.login_type === "sql") ||
    p.kind === "pg_role" ||
    (p.kind === "mysql_account" && !p.is_role)
  );
}

export const SecurityDialog = memo(function SecurityDialog({
  connectionId,
  serverLabel,
  target,
  isProduction,
  onSaved,
  onOpenScript,
  onClose,
}: SecurityDialogProps) {
  const [editor, setEditor] = useState<PrincipalEditor | null>(null);
  const [draft, setDraft] = useState<Principal | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [page, setPage] = useState("general");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState<"apply" | "script" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    securityLoad(connectionId, target)
      .then((e) => {
        if (cancelled) return;
        setEditor(e);
        setDraft(structuredClone(e.principal));
      })
      .catch((e) => {
        if (!cancelled) setLoadError(formatError(normalizeError(e, "Failed to load properties")));
      });
    return () => {
      cancelled = true;
    };
  }, [connectionId, target]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const original = editor && !editor.is_new ? editor.principal : null;
  const pages = useMemo(() => (draft && editor ? pagesFor(draft, editor.options) : []), [draft, editor]);

  /**
   * Nowe haslo z formularza (null = bez zmian; haslo nie jest czescia stanu obiektu).
   * `undefined` = blad walidacji (komunikat ustawiony).
   */
  const newPassword = (): string | null | undefined => {
    if (!draft) return undefined;
    if (password !== confirm) {
      setError("Passwords do not match.");
      setPage("general");
      return undefined;
    }
    return hasPassword(draft) && password ? password : null;
  };

  const runScript = async () => {
    const pw = newPassword();
    if (!draft || pw === undefined) return;
    setBusy("script");
    setError(null);
    try {
      // Haslo nie opuszcza okna - skrypt dostaje maske
      onOpenScript(await securityScript(original, draft, pw !== null));
    } catch (e) {
      setError(formatError(normalizeError(e, "Failed to generate script")));
      setBusy(null);
    }
  };

  const apply = async () => {
    const pw = newPassword();
    if (!draft || pw === undefined) return;
    if (isProduction) {
      const confirmed = await ask(`PRODUCTION connection.\n\nApply changes to "${draft.name}" on ${serverLabel}?`, {
        title: "Apply changes",
        kind: "warning",
      });
      if (!confirmed) return;
    }
    setBusy("apply");
    setError(null);
    try {
      await securityApply(connectionId, original, draft, pw);
      onSaved();
    } catch (e) {
      setError(formatError(normalizeError(e, "Failed to apply changes")));
      setBusy(null);
    }
  };

  const title = draft
    ? editor?.is_new
      ? `New ${kindLabel(draft)}`
      : `${kindLabel(draft)} Properties`
    : "Properties";
  const subtitle = [
    serverLabel,
    folderDatabase(target.folder),
    editor && !editor.is_new ? principalLabel(target.name ?? "", target.host, target.folder.kind) : null,
  ]
    .filter(Boolean)
    .join(" / ");

  return (
    <div
      className="fixed inset-0 z-[55] flex items-center justify-center bg-black/50 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="security-dialog-title"
        className="bg-bg-secondary border border-border rounded-xl shadow-2xl w-[820px] max-w-[95vw] h-[580px] max-h-[92vh] flex flex-col"
      >
        <div className="px-5 py-3.5 border-b border-border flex items-start gap-3">
          <div className="min-w-0">
            <h2 id="security-dialog-title" className="text-text-primary text-sm font-semibold">
              {title}
            </h2>
            <p className="text-[11px] text-text-muted mt-0.5 truncate">{subtitle}</p>
          </div>
          {isProduction && (
            <span className="ml-auto shrink-0 text-[10px] font-semibold uppercase tracking-wide text-error border border-error/40 bg-error/10 rounded px-1.5 py-0.5">
              Production
            </span>
          )}
        </div>

        <div className="flex-1 min-h-0 flex">
          <nav className="w-[160px] shrink-0 border-r border-border p-2 flex flex-col gap-0.5">
            {pages.map((p) => (
              <button
                key={p.id}
                onClick={() => setPage(p.id)}
                className={`text-left text-xs px-2.5 py-1.5 rounded-md cursor-pointer ${
                  page === p.id ? "bg-accent/20 text-text-primary" : "text-text-secondary hover:bg-text-primary/5"
                }`}
              >
                {p.label}
              </button>
            ))}
          </nav>
          <div className="flex-1 min-w-0 overflow-auto p-4">
            {loadError ? (
              <ErrorBox text={loadError} />
            ) : !draft || !editor ? (
              <div className="flex items-center gap-2 text-xs text-text-muted">
                <span className="w-3 h-3 border-[1.5px] border-accent border-t-transparent rounded-full animate-spin" />
                Loading...
              </div>
            ) : (
              <PageContent
                page={page}
                value={draft}
                isNew={editor.is_new}
                original={original}
                options={editor.options}
                onChange={setDraft}
                password={password}
                confirm={confirm}
                onPassword={setPassword}
                onConfirm={setConfirm}
              />
            )}
          </div>
        </div>

        {error && (
          <div className="px-4 pt-3">
            <ErrorBox text={error} />
          </div>
        )}
        <div className="px-4 py-3 border-t border-border flex items-center gap-2 mt-3">
          <button
            onClick={runScript}
            disabled={!draft || !!busy}
            className="tool-btn h-7 px-3 text-xs"
            title="Open the script of these changes in a new tab (passwords masked)"
          >
            {busy === "script" ? "Scripting..." : "Script"}
          </button>
          <span className="flex-1" />
          <button onClick={onClose} disabled={!!busy} className="tool-btn h-7 px-3 text-xs">
            Cancel
          </button>
          <button
            onClick={apply}
            disabled={!draft || !!busy}
            className="h-7 px-4 rounded-md text-xs font-medium bg-accent text-on-accent hover:bg-accent-hover disabled:opacity-50 cursor-pointer"
          >
            {busy === "apply" ? "Applying..." : "OK"}
          </button>
        </div>
      </div>
    </div>
  );
});

interface PageProps {
  page: string;
  value: Principal;
  isNew: boolean;
  /** Stan z serwera (null = nowy obiekt) */
  original: Principal | null;
  options: SecurityOptions;
  onChange: (p: Principal) => void;
  password: string;
  confirm: string;
  onPassword: (v: string) => void;
  onConfirm: (v: string) => void;
}

function PageContent(props: PageProps) {
  const { value, options } = props;
  // Opcje sa tego samego rodzaju co obiekt (jeden odczyt z serwera)
  if (options.kind !== value.kind) return null;
  switch (value.kind) {
    case "mssql_login":
      return <MssqlLoginPage {...props} value={value} options={options as OptionsFor<"mssql_login">} />;
    case "mssql_server_role":
    case "mssql_db_role":
      return <MssqlRolePage {...props} value={value} options={options as OptionsFor<MssqlRole["kind"]>} />;
    case "mssql_db_user":
      return <MssqlUserPage {...props} value={value} options={options as OptionsFor<"mssql_db_user">} />;
    case "pg_role":
      return <PgRolePage {...props} value={value} options={options as OptionsFor<"pg_role">} />;
    case "mysql_account":
      return <MysqlAccountPage {...props} value={value} options={options as OptionsFor<"mysql_account">} />;
  }
}

type TypedPageProps<T extends Principal> = Omit<PageProps, "value" | "options"> & {
  value: T;
  options: OptionsFor<T["kind"]>;
};

const LOGIN_TYPE_LABEL: Record<MssqlLogin["login_type"], string> = {
  sql: "SQL Server",
  windows: "Windows",
  windows_group: "Windows group",
  other: "Other (certificate, key or Entra ID)",
};

const USER_TYPE_LABEL: Record<MssqlDbUser["user_type"], string> = {
  login: "Mapped to a login",
  without_login: "Without login",
  other: "Other (contained, certificate or key)",
};

// ---------------------------------------------------------------- SQL Server

function MssqlLoginPage({ page, value, isNew, original, options, onChange, ...pw }: TypedPageProps<MssqlLogin>) {
  const set = (patch: Partial<MssqlLogin>) => onChange({ ...value, ...patch });
  const sql = value.login_type === "sql";
  const [selectedDb, setSelectedDb] = useState<string | null>(value.mappings[0]?.database ?? null);

  switch (page) {
    case "general":
      return (
        <Form>
          <Field label="Login name">
            <TextInput
              value={value.name}
              onChange={(name) => set({ name })}
              placeholder={value.login_type.startsWith("windows") ? "DOMAIN\\user" : ""}
              autoFocus={isNew}
            />
          </Field>
          <Field label="Authentication">
            {isNew ? (
              <div className="flex gap-4">
                <Radio checked={sql} onChange={() => set({ login_type: "sql" })} label="SQL Server" />
                <Radio
                  checked={value.login_type === "windows"}
                  onChange={() => set({ login_type: "windows" })}
                  label="Windows"
                />
              </div>
            ) : (
              <ReadOnly text={LOGIN_TYPE_LABEL[value.login_type]} />
            )}
          </Field>
          {sql && (
            <>
              <PasswordFields isNew={isNew} {...pw} />
              <Field label="">
                <div className="flex flex-col gap-1.5">
                  <Check
                    checked={value.check_policy}
                    onChange={(check_policy) =>
                      set({
                        check_policy,
                        check_expiration: check_policy && value.check_expiration,
                        must_change: check_policy && value.must_change,
                      })
                    }
                    label="Enforce password policy"
                  />
                  <Check
                    checked={value.check_expiration}
                    disabled={!value.check_policy}
                    onChange={(check_expiration) =>
                      set({ check_expiration, must_change: check_expiration && value.must_change })
                    }
                    label="Enforce password expiration"
                  />
                  <Check
                    checked={value.must_change}
                    disabled={!value.check_expiration}
                    onChange={(must_change) => set({ must_change })}
                    label="User must change password at next login"
                    hint={!isNew ? "Applied together with a new password." : undefined}
                  />
                </div>
              </Field>
            </>
          )}
          <Field label="Default database">
            <Select
              value={value.default_database}
              options={options.databases}
              onChange={(default_database) => set({ default_database })}
            />
          </Field>
        </Form>
      );
    case "server_roles":
      return (
        <Section title="Server roles" hint="public is granted to every login.">
          <CheckList
            items={options.server_roles}
            selected={value.server_roles}
            onChange={(server_roles) => set({ server_roles })}
          />
        </Section>
      );
    case "mapping": {
      const mapping = (db: string) => value.mappings.find((m) => m.database === db);
      const setMapping = (db: string, m: MssqlMapping | null) => {
        const rest = value.mappings.filter((x) => x.database !== db);
        set({ mappings: m ? [...rest, m] : rest });
      };
      const selected = selectedDb ? mapping(selectedDb) : undefined;
      // Uzytkownik istniejacy przy wczytaniu - nazwy tu nie zmieniamy
      const existing = original?.kind === "mssql_login" ? original.mappings.map((m) => m.database) : [];
      const selectedRoles = options.mapping_databases.find((d) => d.database === selectedDb)?.roles ?? [];
      const isDbo = selected?.user === "dbo";
      return (
        <div className="flex flex-col gap-3 h-full">
          <Section title="Users mapped to this login" hint="Databases you cannot access are not listed.">
            <div className="border border-border rounded-md overflow-auto max-h-[220px]">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-bg-secondary text-text-muted">
                  <tr className="text-left">
                    <th className="w-8 px-2 py-1 font-normal">Map</th>
                    <th className="px-2 py-1 font-normal">Database</th>
                    <th className="px-2 py-1 font-normal">User</th>
                    <th className="px-2 py-1 font-normal">Default schema</th>
                  </tr>
                </thead>
                <tbody>
                  {options.mapping_databases.map(({ database }) => {
                    const m = mapping(database);
                    const dbo = m?.user === "dbo";
                    return (
                      <tr
                        key={database}
                        onClick={() => setSelectedDb(database)}
                        className={`cursor-pointer ${selectedDb === database ? "bg-accent/15" : "hover:bg-text-primary/5"}`}
                      >
                        <td className="px-2 py-0.5">
                          <input
                            type="checkbox"
                            checked={!!m}
                            disabled={dbo}
                            onChange={(e) => {
                              setSelectedDb(database);
                              setMapping(
                                database,
                                e.target.checked
                                  ? { database, user: "", default_schema: null, roles: [] }
                                  : null
                              );
                            }}
                            className="accent-[var(--color-accent)]"
                          />
                        </td>
                        <td className="px-2 py-0.5 text-text-primary">{database}</td>
                        <td className="px-2 py-0.5">
                          {m && (
                            <input
                              value={m.user}
                              // Pusta = nazwa loginu
                              placeholder={value.name}
                              disabled={existing.includes(database)}
                              onChange={(e) => setMapping(database, { ...m, user: e.target.value })}
                              className={`${INPUT} h-6 w-full`}
                            />
                          )}
                        </td>
                        <td className="px-2 py-0.5">
                          {m && !dbo && (
                            <input
                              value={m.default_schema ?? ""}
                              placeholder="dbo"
                              onChange={(e) =>
                                setMapping(database, { ...m, default_schema: e.target.value || null })
                              }
                              className={`${INPUT} h-6 w-full`}
                            />
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Section>
          {selectedDb && (
            <Section
              title={`Database role membership for: ${selectedDb}`}
              hint={isDbo ? "The login owns this database (dbo) and is implicitly db_owner." : undefined}
            >
              <CheckList
                items={selectedRoles}
                selected={selected?.roles ?? []}
                disabled={!selected || isDbo}
                onChange={(roles) => selected && setMapping(selectedDb, { ...selected, roles })}
                emptyText="No roles"
              />
            </Section>
          )}
        </div>
      );
    }
    case "status":
      return (
        <Form>
          <Field label="Login">
            <div className="flex gap-4">
              <Radio checked={value.enabled} onChange={() => set({ enabled: true })} label="Enabled" />
              <Radio checked={!value.enabled} onChange={() => set({ enabled: false })} label="Disabled" />
            </div>
          </Field>
        </Form>
      );
    default:
      return null;
  }
}

function MssqlRolePage({ page, value, isNew, options, onChange }: TypedPageProps<MssqlRole>) {
  const set = (patch: Partial<MssqlRole>) => onChange({ ...value, ...patch });
  const owners = options.kind === "mssql_db_role" ? options.owners : [];
  const dbRole = value.kind === "mssql_db_role";
  if (page === "members") {
    return (
      <Section title="Role members">
        <CheckList items={options.members} selected={value.members} onChange={(members) => set({ members })} />
      </Section>
    );
  }
  return (
    <Form>
      <Field label="Role name">
        <TextInput
          value={value.name}
          disabled={value.builtin}
          onChange={(name) => set({ name })}
          autoFocus={isNew}
        />
      </Field>
      {value.builtin && (
        <Field label="">
          <Hint text="Fixed role: it cannot be renamed or dropped, only its members can change." />
        </Field>
      )}
      {dbRole && !value.builtin && (
        <Field label="Owner">
          <Select
            value={value.owner ?? ""}
            options={["", ...owners]}
            labels={{ "": "(default: dbo)" }}
            onChange={(owner) => set({ owner: owner || null })}
          />
        </Field>
      )}
    </Form>
  );
}

function MssqlUserPage({ page, value, isNew, options, onChange }: TypedPageProps<MssqlDbUser>) {
  const set = (patch: Partial<MssqlDbUser>) => onChange({ ...value, ...patch });
  if (page === "membership") {
    return (
      <Section title="Database role membership">
        <CheckList items={options.roles} selected={value.roles} onChange={(roles) => set({ roles })} />
      </Section>
    );
  }
  return (
    <Form>
      <Field label="User name">
        <TextInput value={value.name} disabled={value.builtin} onChange={(name) => set({ name })} autoFocus={isNew} />
      </Field>
      <Field label="User type">
        {isNew ? (
          <div className="flex gap-4">
            <Radio
              checked={value.user_type === "login"}
              onChange={() => set({ user_type: "login" })}
              label="Mapped to a login"
            />
            <Radio
              checked={value.user_type === "without_login"}
              onChange={() => set({ user_type: "without_login", login: null })}
              label="Without login"
            />
          </div>
        ) : (
          <ReadOnly text={USER_TYPE_LABEL[value.user_type]} />
        )}
      </Field>
      {value.user_type === "login" && (
        <Field label="Login">
          <Select
            value={value.login ?? ""}
            options={["", ...options.logins]}
            labels={{ "": "(none — orphaned)" }}
            onChange={(login) => set({ login: login || null, name: isNew && !value.name ? login : value.name })}
          />
        </Field>
      )}
      <Field label="Default schema">
        <Select
          value={value.default_schema ?? ""}
          options={["", ...options.schemas]}
          labels={{ "": "(none)" }}
          onChange={(s) => set({ default_schema: s || null })}
        />
      </Field>
    </Form>
  );
}

// ---------------------------------------------------------------- PostgreSQL

function PgRolePage({ page, value, isNew, original, options, onChange, ...pw }: TypedPageProps<PgRole>) {
  const set = (patch: Partial<PgRole>) => onChange({ ...value, ...patch });
  switch (page) {
    case "general":
      return (
        <Form>
          <Field label="Name">
            <TextInput value={value.name} disabled={value.builtin} onChange={(name) => set({ name })} autoFocus={isNew} />
          </Field>
          <PasswordFields isNew={isNew} {...pw} />
          {original && original.name !== value.name && (
            <Field label="">
              <Hint text="Renaming a role clears an MD5 password; set the password again in the same change." />
            </Field>
          )}
          <Field label="Valid until">
            <TextInput
              value={value.valid_until ?? ""}
              onChange={(v) => set({ valid_until: v || null })}
              placeholder="never (e.g. 2027-12-31 or 2027-12-31 23:59:59+00)"
            />
          </Field>
          <Field label="Connection limit">
            <input
              type="number"
              min={-1}
              value={value.connection_limit}
              onChange={(e) => set({ connection_limit: Number.isNaN(e.target.valueAsNumber) ? -1 : e.target.valueAsNumber })}
              className={`${INPUT} w-28`}
            />
            <span className="text-[11px] text-text-muted ml-2">-1 = no limit</span>
          </Field>
        </Form>
      );
    case "privileges":
      return (
        <Section title="Role attributes">
          <div className="flex flex-col gap-2">
            <Check checked={value.can_login} onChange={(can_login) => set({ can_login })} label="Can login" />
            <Check checked={value.superuser} onChange={(superuser) => set({ superuser })} label="Superuser" />
            <Check checked={value.create_db} onChange={(create_db) => set({ create_db })} label="Create databases" />
            <Check
              checked={value.create_role}
              onChange={(create_role) => set({ create_role })}
              label="Create roles"
            />
            <Check
              checked={value.inherit}
              onChange={(inherit) => set({ inherit })}
              label="Inherit rights from the roles it is a member of"
            />
            <Check checked={value.replication} onChange={(replication) => set({ replication })} label="Replication" />
            <Check
              checked={value.bypass_rls}
              onChange={(bypass_rls) => set({ bypass_rls })}
              label="Bypass row-level security"
            />
          </div>
        </Section>
      );
    case "membership": {
      const toggle = (role: string, on: boolean) =>
        set({
          member_of: on
            ? [...value.member_of, { role, admin: false }]
            : value.member_of.filter((m) => m.role !== role),
        });
      const setAdmin = (role: string, admin: boolean) =>
        set({ member_of: value.member_of.map((m) => (m.role === role ? { ...m, admin } : m)) });
      return (
        <Section title="Member of" hint="WITH ADMIN lets this role grant the membership to others.">
          <FilterableList
            items={options.roles}
            render={(role) => {
              const m = value.member_of.find((x) => x.role === role);
              return (
                <div className="flex items-center gap-2">
                  <Check checked={!!m} onChange={(on) => toggle(role, on)} label={role} />
                  {m && (
                    <span className="ml-auto">
                      <Check checked={m.admin} onChange={(a) => setAdmin(role, a)} label="WITH ADMIN" small />
                    </span>
                  )}
                </div>
              );
            }}
          />
        </Section>
      );
    }
    case "databases": {
      type Flag = "connect" | "create" | "temporary";
      const access = (db: string) => value.databases.find((a) => a.database === db);
      const setFlag = (db: string, flag: Flag, on: boolean) => {
        const current = access(db) ?? { database: db, connect: false, create: false, temporary: false };
        const next = { ...current, [flag]: on };
        const rest = value.databases.filter((a) => a.database !== db);
        set({ databases: next.connect || next.create || next.temporary ? [...rest, next] : rest });
      };
      return (
        <Section
          title="Database privileges"
          hint="Explicit grants only. By default PUBLIC (everyone) has CONNECT and TEMPORARY on every database."
        >
          <div className="border border-border rounded-md overflow-auto max-h-[380px]">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-bg-secondary text-text-muted">
                <tr className="text-left">
                  <th className="px-2 py-1 font-normal">Database</th>
                  <th className="px-2 py-1 font-normal w-20 text-center">Connect</th>
                  <th className="px-2 py-1 font-normal w-20 text-center">Create</th>
                  <th className="px-2 py-1 font-normal w-20 text-center">Temporary</th>
                </tr>
              </thead>
              <tbody>
                {options.databases.map((db) => {
                  const a = access(db);
                  return (
                    <tr key={db} className="hover:bg-text-primary/5">
                      <td className="px-2 py-1 text-text-primary">{db}</td>
                      {(["connect", "create", "temporary"] as Flag[]).map((flag) => (
                        <td key={flag} className="px-2 py-1 text-center">
                          <input
                            type="checkbox"
                            checked={!!a?.[flag]}
                            onChange={(e) => setFlag(db, flag, e.target.checked)}
                            className="accent-[var(--color-accent)]"
                          />
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Section>
      );
    }
    default:
      return null;
  }
}

// ---------------------------------------------------------------- MySQL

const READ_PRIVILEGES = ["SELECT", "SHOW VIEW"];
const WRITE_PRIVILEGES = [
  ...READ_PRIVILEGES,
  "INSERT",
  "UPDATE",
  "DELETE",
  "EXECUTE",
  "CREATE TEMPORARY TABLES",
  "LOCK TABLES",
];

function roleKey(r: MysqlRoleRef): string {
  return r.host && r.host !== "%" ? `${r.name}@${r.host}` : r.name;
}

/** Wpis Schema Privileges: zwykla baza albo wzorzec z katalogu (ten sam tekst = rozne wpisy). */
type SchemaEntry = Pick<MysqlSchemaAccess, "database" | "pattern">;

function schemaKey(e: SchemaEntry): string {
  return `${e.pattern ? "p" : "d"}:${e.database}`;
}

function MysqlAccountPage({ page, value, isNew, original, options, onChange, ...pw }: TypedPageProps<MysqlAccount>) {
  const set = (patch: Partial<MysqlAccount>) => onChange({ ...value, ...patch });
  const [selectedKey, setSelectedKey] = useState<string | null>(value.schemas[0] ? schemaKey(value.schemas[0]) : null);

  switch (page) {
    case "general":
      return (
        <Form>
          <Field label={value.is_role ? "Role name" : "User name"}>
            <TextInput value={value.name} onChange={(name) => set({ name })} autoFocus={isNew} />
          </Field>
          {!(value.is_role && value.mariadb) && (
            <Field label="Host">
              <TextInput value={value.host} onChange={(host) => set({ host })} placeholder="%" />
              <span className="text-[11px] text-text-muted ml-2 shrink-0">% = any host</span>
            </Field>
          )}
          {!value.is_role && (
            <>
              <PasswordFields isNew={isNew} {...pw} />
              {value.plugin && (
                <Field label="Authentication">
                  <ReadOnly text={value.plugin} />
                </Field>
              )}
              <Field label="">
                <Check checked={value.locked} onChange={(locked) => set({ locked })} label="Account locked" />
              </Field>
            </>
          )}
        </Form>
      );
    case "global": {
      const all = union(options.global_privileges, value.global_privileges);
      return (
        <Section
          title="Global privileges (ON *.*)"
          hint="Apply to every database on the server."
          actions={
            <>
              <LinkButton onClick={() => set({ global_privileges: all })}>All</LinkButton>
              <LinkButton onClick={() => set({ global_privileges: [] })}>None</LinkButton>
            </>
          }
        >
          <PrivilegeGrid
            items={all}
            selected={value.global_privileges}
            onChange={(global_privileges) => set({ global_privileges })}
          />
          <div className="mt-3">
            <Check
              checked={value.grant_option}
              onChange={(grant_option) => set({ grant_option })}
              label="WITH GRANT OPTION (can grant its privileges to others)"
            />
          </div>
        </Section>
      );
    }
    case "roles": {
      const keys = options.roles.map(roleKey);
      const selected = value.roles.map(roleKey);
      return (
        <Section title="Granted roles" hint="MySQL 8: granted roles are active only after SET DEFAULT ROLE / SET ROLE.">
          <CheckList
            items={union(keys, selected)}
            selected={selected}
            onChange={(next) =>
              set({
                roles: next.map(
                  (k) =>
                    options.roles.find((r) => roleKey(r) === k) ??
                    value.roles.find((r) => roleKey(r) === k) ?? { name: k, host: "%" }
                ),
              })
            }
            emptyText="No roles on this server"
          />
        </Section>
      );
    }
    case "schemas": {
      // Wzorce (np. app\_%) tylko z katalogu - zostaja na liscie takze po odznaczeniu
      const originalSchemas = original?.kind === "mysql_account" ? original.schemas : [];
      const entries: SchemaEntry[] = [
        ...union(
          options.databases,
          value.schemas.filter((x) => !x.pattern).map((x) => x.database)
        ).map((database) => ({ database, pattern: false })),
      ];
      for (const x of [...originalSchemas, ...value.schemas]) {
        if (x.pattern && !entries.some((e) => schemaKey(e) === schemaKey(x))) {
          entries.push({ database: x.database, pattern: true });
        }
      }
      const find = (key: string) => value.schemas.find((x) => schemaKey(x) === key);
      const privileges = (key: string) => find(key)?.privileges ?? [];
      const setPrivileges = (entry: SchemaEntry, list: string[]) => {
        const rest = value.schemas.filter((x) => schemaKey(x) !== schemaKey(entry));
        set({ schemas: list.length ? [...rest, { ...entry, privileges: list }] : rest });
      };
      const selected = entries.find((e) => schemaKey(e) === selectedKey) ?? null;
      const current = selected ? privileges(schemaKey(selected)) : [];
      return (
        <div className="flex gap-3 h-full min-h-0">
          <div className="w-[200px] shrink-0 flex flex-col">
            <div className="text-[11px] text-text-muted mb-1.5">Databases</div>
            <div className="flex-1 min-h-0 overflow-auto border border-border rounded-md">
              {entries.map((entry) => {
                const key = schemaKey(entry);
                const n = privileges(key).length;
                return (
                  <button
                    key={key}
                    onClick={() => setSelectedKey(key)}
                    title={entry.pattern ? "Pattern: _ and % match any characters, so it may cover several databases" : undefined}
                    className={`w-full flex items-center gap-2 text-left text-xs px-2 py-1 cursor-pointer ${
                      selectedKey === key ? "bg-accent/20" : "hover:bg-text-primary/5"
                    }`}
                  >
                    <span className={`truncate ${n ? "text-text-primary font-medium" : "text-text-secondary"}`}>
                      {entry.database}
                    </span>
                    {entry.pattern && <span className="shrink-0 text-[10px] text-warning">pattern</span>}
                    {n > 0 && <span className="ml-auto text-[10px] text-text-muted">{n}</span>}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="flex-1 min-w-0">
            {selected ? (
              <Section
                title={`Privileges on ${selected.database}.*`}
                hint={
                  selected.pattern
                    ? "Pattern grant from the server: _ and % match any characters, so it covers every matching database."
                    : undefined
                }
                actions={
                  <>
                    <LinkButton onClick={() => setPrivileges(selected, READ_PRIVILEGES)}>Read</LinkButton>
                    <LinkButton onClick={() => setPrivileges(selected, WRITE_PRIVILEGES)}>Read/Write</LinkButton>
                    <LinkButton onClick={() => setPrivileges(selected, options.schema_privileges)}>All</LinkButton>
                    <LinkButton onClick={() => setPrivileges(selected, [])}>None</LinkButton>
                  </>
                }
              >
                <PrivilegeGrid
                  items={union(options.schema_privileges, current)}
                  selected={current}
                  onChange={(list) => setPrivileges(selected, list)}
                  columns={2}
                />
              </Section>
            ) : (
              <Hint text="Select a database." />
            )}
          </div>
        </div>
      );
    }
    default:
      return null;
  }
}

function union(a: string[], b: string[]): string[] {
  return [...a, ...b.filter((x) => !a.includes(x))];
}

// ---------------------------------------------------------------- kontrolki

function Form({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-3 max-w-[560px]">{children}</div>;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-3">
      <span className="w-[130px] shrink-0 text-xs text-text-secondary pt-1.5">{label}</span>
      <div className="flex-1 min-w-0 flex items-center">{children}</div>
    </div>
  );
}

function Section({
  title,
  hint,
  actions,
  children,
}: {
  title: string;
  hint?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2 min-h-0">
      <div className="flex items-baseline gap-2">
        <span className="text-xs text-text-primary font-medium">{title}</span>
        {actions && <span className="ml-auto flex gap-2">{actions}</span>}
      </div>
      {hint && <Hint text={hint} />}
      {children}
    </div>
  );
}

function Hint({ text }: { text: string }) {
  return <span className="text-[11px] text-text-muted leading-snug">{text}</span>;
}

function ReadOnly({ text }: { text: string }) {
  return <span className="text-xs text-text-primary pt-1.5">{text}</span>;
}

function ErrorBox({ text }: { text: string }) {
  return (
    <div className="text-[11px] text-error bg-error/10 border border-error/30 rounded-md px-2.5 py-2 break-words whitespace-pre-wrap select-text max-h-40 overflow-auto">
      {text}
    </div>
  );
}

function LinkButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button onClick={onClick} className="text-[11px] text-accent hover:underline cursor-pointer">
      {children}
    </button>
  );
}

function TextInput({
  value,
  onChange,
  disabled,
  placeholder,
  type = "text",
  autoFocus,
}: {
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  placeholder?: string;
  type?: string;
  autoFocus?: boolean;
}) {
  return (
    <input
      type={type}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      disabled={disabled}
      placeholder={placeholder}
      autoFocus={autoFocus}
      spellCheck={false}
      autoComplete="off"
      className={`${INPUT} flex-1`}
    />
  );
}

function Select({
  value,
  options,
  labels,
  onChange,
}: {
  value: string;
  options: string[];
  labels?: Record<string, string>;
  onChange: (v: string) => void;
}) {
  const list = options.includes(value) ? options : [value, ...options];
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} className={`${INPUT} flex-1 cursor-pointer`}>
      {list.map((o) => (
        <option key={o} value={o}>
          {labels?.[o] ?? o}
        </option>
      ))}
    </select>
  );
}

function Check({
  checked,
  onChange,
  label,
  disabled,
  hint,
  small,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
  hint?: string;
  small?: boolean;
}) {
  return (
    <label
      className={`flex items-start gap-2 ${disabled ? "opacity-50" : "cursor-pointer"} ${
        small ? "text-[11px] text-text-muted" : "text-xs text-text-primary"
      }`}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 accent-[var(--color-accent)]"
      />
      <span className="flex flex-col">
        <span className="break-all">{label}</span>
        {hint && <span className="text-[11px] text-text-muted">{hint}</span>}
      </span>
    </label>
  );
}

function Radio({ checked, onChange, label }: { checked: boolean; onChange: () => void; label: string }) {
  return (
    <label className="flex items-center gap-1.5 text-xs text-text-primary cursor-pointer pt-1">
      <input type="radio" checked={checked} onChange={onChange} className="accent-[var(--color-accent)]" />
      {label}
    </label>
  );
}

function PasswordFields({
  isNew,
  password,
  confirm,
  onPassword,
  onConfirm,
}: {
  isNew: boolean;
  password: string;
  confirm: string;
  onPassword: (v: string) => void;
  onConfirm: (v: string) => void;
}) {
  const mismatch = confirm !== "" && password !== confirm;
  return (
    <>
      <Field label="Password">
        <TextInput
          type="password"
          value={password}
          onChange={onPassword}
          placeholder={isNew ? "" : "(unchanged)"}
        />
      </Field>
      <Field label="Confirm password">
        <TextInput type="password" value={confirm} onChange={onConfirm} placeholder={isNew ? "" : "(unchanged)"} />
        {mismatch && <span className="text-[11px] text-error ml-2 shrink-0">Does not match</span>}
      </Field>
    </>
  );
}

/** Lista z filtrem (od 12 pozycji). */
function FilterableList({ items, render, emptyText }: { items: string[]; render: (item: string) => ReactNode; emptyText?: string }) {
  const [filter, setFilter] = useState("");
  const q = filter.trim().toLowerCase();
  const shown = q ? items.filter((i) => i.toLowerCase().includes(q)) : items;
  return (
    <div className="flex flex-col gap-1.5">
      {items.length >= 12 && (
        <div className="flex items-center gap-1.5 h-7 px-2 rounded-md bg-bg-app border border-border focus-within:border-accent max-w-[280px]">
          <SearchIcon size={12} className="text-text-muted shrink-0" />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter"
            spellCheck={false}
            className="flex-1 min-w-0 bg-transparent outline-none text-xs text-text-primary placeholder:text-text-muted"
          />
        </div>
      )}
      <div className="border border-border rounded-md p-2 flex flex-col gap-1.5 overflow-auto max-h-[360px]">
        {shown.length === 0 ? (
          <span className="text-[11px] text-text-muted">{items.length === 0 ? emptyText ?? "Nothing to select" : "No matches"}</span>
        ) : (
          shown.map((item) => <div key={item}>{render(item)}</div>)
        )}
      </div>
    </div>
  );
}

function CheckList({
  items,
  selected,
  onChange,
  disabled,
  emptyText,
}: {
  items: string[];
  selected: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  emptyText?: string;
}) {
  const all = union(items, selected);
  return (
    <FilterableList
      items={all}
      emptyText={emptyText}
      render={(item) => (
        <Check
          checked={selected.includes(item)}
          disabled={disabled}
          onChange={(on) => onChange(on ? [...selected, item] : selected.filter((x) => x !== item))}
          label={item}
        />
      )}
    />
  );
}

function PrivilegeGrid({
  items,
  selected,
  onChange,
  columns = 3,
}: {
  items: string[];
  selected: string[];
  onChange: (next: string[]) => void;
  columns?: number;
}) {
  return (
    <div
      className="grid gap-x-4 gap-y-1.5 border border-border rounded-md p-2.5"
      style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
    >
      {items.map((p) => (
        <Check
          key={p}
          checked={selected.includes(p)}
          onChange={(on) => onChange(on ? [...selected, p] : selected.filter((x) => x !== p))}
          label={p}
        />
      ))}
    </div>
  );
}
