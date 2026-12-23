import type { MysqlDumpOptions } from "../../../types/database";
import { CheckOption, ContentPicker, SectionTitle } from "./OptionControls";

export function MysqlDumpOptionsPanel({
  options,
  onChange,
  disabled,
}: {
  options: MysqlDumpOptions;
  onChange: (o: MysqlDumpOptions) => void;
  disabled: boolean;
}) {
  const set = <K extends keyof MysqlDumpOptions>(key: K, value: MysqlDumpOptions[K]) =>
    onChange({ ...options, [key]: value });
  const dataOnly = options.content === "data_only";
  return (
    <section className="flex flex-col gap-2">
      <SectionTitle>Content</SectionTitle>
      <ContentPicker value={options.content} onChange={(v) => set("content", v)} disabled={disabled} />
      <div className="grid grid-cols-2 gap-x-4 gap-y-2 mt-1">
        <CheckOption
          checked={options.routines}
          onChange={(v) => set("routines", v)}
          disabled={disabled || dataOnly}
          label="Routines"
          hint="Stored procedures and functions"
        />
        <CheckOption
          checked={options.events}
          onChange={(v) => set("events", v)}
          disabled={disabled || dataOnly}
          label="Events"
          hint="Scheduled events (needs the EVENT privilege)"
        />
        <CheckOption
          checked={options.single_transaction}
          onChange={(v) => set("single_transaction", v)}
          disabled={disabled}
          label="Single transaction"
          hint="Consistent InnoDB snapshot without locking tables"
        />
        <CheckOption
          checked={options.create_database}
          onChange={(v) => set("create_database", v)}
          disabled={disabled || dataOnly}
          label="Create database"
          hint="CREATE DATABASE and USE at the top of the file"
        />
        <CheckOption
          checked={options.compress}
          onChange={(v) => set("compress", v)}
          disabled={disabled}
          label="Compress traffic"
          hint="zstd/zlib between server and tool — faster over slow links and SSH"
        />
      </div>
    </section>
  );
}
