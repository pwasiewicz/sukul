import type { PgCompression, PgDumpFormat, PgDumpOptions, Version } from "../../../types/database";
import { compareVersions, PG_COMPRESS_METHODS_SINCE, PG_MAX_JOBS } from "../../../utils/backup";
import { CheckOption, ContentPicker, SectionTitle } from "./OptionControls";

const FORMATS: { value: PgDumpFormat; label: string; hint: string }[] = [
  { value: "custom", label: "Custom", hint: "Compressed .dump for pg_restore (pick objects, parallel restore)" },
  { value: "directory", label: "Directory", hint: "Folder for pg_restore; dumps tables in parallel (fastest)" },
  { value: "plain", label: "Plain SQL", hint: "Readable .sql script, restore with psql or run it in an editor" },
  { value: "tar", label: "Tar", hint: "Uncompressed .tar archive for pg_restore" },
];

const COMPRESSIONS: { value: PgCompression; label: string; needsMethods?: boolean }[] = [
  { value: "default", label: "Default (gzip)" },
  { value: "zstd", label: "zstd — fast, small", needsMethods: true },
  { value: "lz4", label: "lz4 — fastest", needsMethods: true },
  { value: "gzip", label: "gzip" },
  { value: "none", label: "None" },
];

export function PgDumpOptionsPanel({
  options,
  onChange,
  disabled,
  toolVersion,
}: {
  options: PgDumpOptions;
  onChange: (o: PgDumpOptions) => void;
  disabled: boolean;
  /** Wybrany pg_dump (lz4/zstd od 16). */
  toolVersion: Version | null;
}) {
  const set = <K extends keyof PgDumpOptions>(key: K, value: PgDumpOptions[K]) => onChange({ ...options, [key]: value });
  const plainOnly = disabled || options.format !== "plain" || options.content === "data_only";
  const compressible = options.format === "custom" || options.format === "directory";
  const methods = !toolVersion || compareVersions(toolVersion, PG_COMPRESS_METHODS_SINCE) >= 0;
  const methodMissing = compressible && !methods && (options.compression === "lz4" || options.compression === "zstd");
  const select =
    "h-7 px-2 rounded-md bg-bg-app border border-border focus:border-accent outline-none text-[12px] text-text-primary disabled:opacity-50";
  return (
    <>
      <section className="flex flex-col gap-2">
        <SectionTitle>Format</SectionTitle>
        <div className="grid grid-cols-4 gap-2">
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
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 mt-1 text-[12px] text-text-primary">
          <label className={`flex items-center gap-2 ${compressible ? "" : "opacity-50"}`}>
            Compression
            <select
              value={options.compression}
              onChange={(e) => set("compression", e.target.value as PgCompression)}
              disabled={disabled || !compressible}
              className={select}
            >
              {COMPRESSIONS.map((c) => (
                <option key={c.value} value={c.value} disabled={c.needsMethods && !methods}>
                  {c.label}
                  {c.needsMethods && !methods ? " (pg_dump 16+)" : ""}
                </option>
              ))}
            </select>
          </label>
          <label className={`flex items-center gap-2 ${options.format === "directory" ? "" : "opacity-50"}`}>
            Parallel jobs
            <input
              type="number"
              min={1}
              max={PG_MAX_JOBS}
              value={options.jobs}
              onChange={(e) => set("jobs", Math.min(PG_MAX_JOBS, Math.max(1, Math.round(Number(e.target.value) || 1))))}
              disabled={disabled || options.format !== "directory"}
              className={`${select} w-16`}
              title="Each job opens its own connection to the server"
            />
          </label>
        </div>
        {methodMissing && (
          <p className="text-[11px] text-warning leading-snug">
            lz4 and zstd need pg_dump 16 or newer — pick another compression or a newer pg_dump.
          </p>
        )}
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
