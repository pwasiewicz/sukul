// Strony okna Security: rola PostgreSQL.

import {
  Check,
  Field,
  FilterableList,
  Form,
  Hint,
  INPUT,
  PasswordFields,
  Section,
  TextInput,
} from "./controls";
import type { TypedPageProps } from "./pageProps";
import type { PgRole } from "../../../types/database";

export function PgRolePage({ page, value, isNew, original, options, onChange, ...pw }: TypedPageProps<PgRole>) {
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
