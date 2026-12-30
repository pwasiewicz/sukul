// Strony okna Security: konto/rola MySQL.

import { useState } from "react";
import {
  Check,
  CheckList,
  Field,
  Form,
  Hint,
  LinkButton,
  PasswordFields,
  PrivilegeGrid,
  ReadOnly,
  Section,
  TextInput,
  union,
} from "./controls";
import type { TypedPageProps } from "./pageProps";
import type { MysqlAccount, MysqlRoleRef, MysqlSchemaAccess } from "../../../types/database";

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

export function MysqlAccountPage({ page, value, isNew, original, options, onChange, ...pw }: TypedPageProps<MysqlAccount>) {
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
