import type { PgDumpFormat, PgDumpOptions } from "../../../types/database";
import { CheckOption, ContentPicker, SectionTitle } from "./OptionControls";

const FORMATS: { value: PgDumpFormat; label: string; hint: string }[] = [
  { value: "custom", label: "Custom", hint: "Compressed .dump for pg_restore (pick objects, parallel restore)" },
  { value: "plain", label: "Plain SQL", hint: "Readable .sql script, restore with psql or run it in an editor" },
  { value: "tar", label: "Tar", hint: ".tar archive for pg_restore" },
];

export function PgDumpOptionsPanel({
  options,
  onChange,
  disabled,
}: {
  options: PgDumpOptions;
  onChange: (o: PgDumpOptions) => void;
  disabled: boolean;
}) {
  const set = <K extends keyof PgDumpOptions>(key: K, value: PgDumpOptions[K]) => onChange({ ...options, [key]: value });
  const plainOnly = disabled || options.format !== "plain" || options.content === "data_only";
  return (
    <>
      <section className="flex flex-col gap-2">
        <SectionTitle>Format</SectionTitle>
        <div className="grid grid-cols-3 gap-2">
          {FORMATS.map((f) => (
            <label
              key={f.value}
              className={`flex flex-col gap-0.5 p-2.5 rounded-lg border ${disabled ? "" : "cursor-pointer"}
                ${options.format === f.value ? "border-accent bg-accent/10" : "border-border hover:bg-text-primary/5"}`}
            >
              <span className="flex items-center gap-2">
                <input
                  type="radio"
                  name="dump-format"
                  checked={options.format === f.value}
                  onChange={() => set("format", f.value)}
                  disabled={disabled}
                  className="accent-[var(--color-accent)]"
                />
                <span className="text-xs text-text-primary font-medium">{f.label}</span>
              </span>
              <span className="text-[11px] text-text-muted leading-snug">{f.hint}</span>
            </label>
          ))}
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <SectionTitle>Content</SectionTitle>
        <ContentPicker value={options.content} onChange={(v) => set("content", v)} disabled={disabled} />
        <div className="grid grid-cols-2 gap-x-4 gap-y-2 mt-1">
          <CheckOption
            checked={options.no_owner}
            onChange={(v) => set("no_owner", v)}
            disabled={disabled}
            label="No owner"
            hint="Skip ALTER … OWNER (restore as another user)"
          />
          <CheckOption
            checked={options.no_privileges}
            onChange={(v) => set("no_privileges", v)}
            disabled={disabled}
            label="No privileges"
            hint="Skip GRANT / REVOKE"
          />
          <CheckOption
            checked={options.clean}
            onChange={(v) => set("clean", v)}
            disabled={plainOnly}
            label="Drop objects first"
            hint="DROP … IF EXISTS before CREATE (plain SQL)"
          />
          <CheckOption
            checked={options.create}
            onChange={(v) => set("create", v)}
            disabled={plainOnly}
            label="Create database"
            hint="CREATE DATABASE and connect to it (plain SQL)"
          />
        </div>
      </section>
    </>
  );
}
