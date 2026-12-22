import type { ReactNode } from "react";
import type { DumpContent } from "../../../types/database";

export function SectionTitle({ children }: { children: ReactNode }) {
  return <div className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">{children}</div>;
}

export function CheckOption({
  checked,
  onChange,
  label,
  hint,
  disabled = false,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  hint: string;
  disabled?: boolean;
}) {
  return (
    <label className={`flex gap-2 items-start ${disabled ? "opacity-50" : "cursor-pointer"}`}>
      <input
        type="checkbox"
        checked={checked && !disabled}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 accent-[var(--color-accent)]"
      />
      <span className="flex flex-col">
        <span className="text-[12px] text-text-primary">{label}</span>
        <span className="text-[11px] text-text-muted leading-snug">{hint}</span>
      </span>
    </label>
  );
}

const CONTENTS: { value: DumpContent; label: string }[] = [
  { value: "all", label: "Schema and data" },
  { value: "schema_only", label: "Schema only" },
  { value: "data_only", label: "Data only" },
];

export function ContentPicker({
  value,
  onChange,
  disabled,
}: {
  value: DumpContent;
  onChange: (v: DumpContent) => void;
  disabled: boolean;
}) {
  return (
    <div className="flex gap-4">
      {CONTENTS.map((c) => (
        <label key={c.value} className="flex items-center gap-1.5 text-[12px] text-text-primary cursor-pointer">
          <input
            type="radio"
            name="dump-content"
            checked={value === c.value}
            onChange={() => onChange(c.value)}
            disabled={disabled}
            className="accent-[var(--color-accent)]"
          />
          {c.label}
        </label>
      ))}
    </div>
  );
}
