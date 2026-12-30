// Strony okna Security: login, rola i uzytkownik bazy SQL Servera.

import { useState } from "react";
import {
  Check,
  CheckList,
  Field,
  Form,
  Hint,
  INPUT,
  PasswordFields,
  Radio,
  ReadOnly,
  Section,
  Select,
  TextInput,
} from "./controls";
import type { TypedPageProps } from "./pageProps";
import type { MssqlDbUser, MssqlLogin, MssqlMapping, MssqlRole } from "../../../types/database";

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

export function MssqlLoginPage({ page, value, isNew, original, options, onChange, ...pw }: TypedPageProps<MssqlLogin>) {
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

export function MssqlRolePage({ page, value, isNew, options, onChange }: TypedPageProps<MssqlRole>) {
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

export function MssqlUserPage({ page, value, isNew, options, onChange }: TypedPageProps<MssqlDbUser>) {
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
