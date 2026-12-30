// Kontrolki formularzy okna Security.

import { type ReactNode, useState } from "react";
import { SearchIcon } from "../../ui/Icons";

export const INPUT =
  "h-7 px-2 rounded-md bg-bg-app border border-border focus:border-accent outline-none text-xs text-text-primary disabled:opacity-60 min-w-0";

export function union(a: string[], b: string[]): string[] {
  return [...a, ...b.filter((x) => !a.includes(x))];
}

export function Form({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-3 max-w-[560px]">{children}</div>;
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-3">
      <span className="w-[130px] shrink-0 text-xs text-text-secondary pt-1.5">{label}</span>
      <div className="flex-1 min-w-0 flex items-center">{children}</div>
    </div>
  );
}

export function Section({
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

export function Hint({ text }: { text: string }) {
  return <span className="text-[11px] text-text-muted leading-snug">{text}</span>;
}

export function ReadOnly({ text }: { text: string }) {
  return <span className="text-xs text-text-primary pt-1.5">{text}</span>;
}

export function ErrorBox({ text }: { text: string }) {
  return (
    <div className="text-[11px] text-error bg-error/10 border border-error/30 rounded-md px-2.5 py-2 break-words whitespace-pre-wrap select-text max-h-40 overflow-auto">
      {text}
    </div>
  );
}

export function LinkButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button onClick={onClick} className="text-[11px] text-accent hover:underline cursor-pointer">
      {children}
    </button>
  );
}

export function TextInput({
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

export function Select({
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

export function Check({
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

export function Radio({ checked, onChange, label }: { checked: boolean; onChange: () => void; label: string }) {
  return (
    <label className="flex items-center gap-1.5 text-xs text-text-primary cursor-pointer pt-1">
      <input type="radio" checked={checked} onChange={onChange} className="accent-[var(--color-accent)]" />
      {label}
    </label>
  );
}

export function PasswordFields({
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
export function FilterableList({ items, render, emptyText }: { items: string[]; render: (item: string) => ReactNode; emptyText?: string }) {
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

export function CheckList({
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

export function PrivilegeGrid({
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
