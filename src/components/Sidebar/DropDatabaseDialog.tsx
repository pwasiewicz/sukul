import { memo, useEffect, useState } from "react";
import type { DatabaseEngine } from "../../types/database";
import { formatError, normalizeError } from "../../utils/errors";

interface DropDatabaseDialogProps {
  database: string;
  engine: DatabaseEngine;
  /** Polaczenie oznaczone jako produkcyjne (czerwony kolor) — zawsze wymaga wpisania nazwy. */
  isProduction: boolean;
  /** Rzuca przy bledzie — dialog zostaje otwarty i pokazuje komunikat. */
  onConfirm: (force: boolean) => Promise<void>;
  onClose: () => void;
}

/** Co pokazujemy w trakcie operacji — DROP moze legalnie trwac dlugo. */
const BUSY_HINTS: Record<DatabaseEngine, { normal: string; exclusive: string }> = {
  postgres: {
    normal: "Waiting for the server...",
    exclusive: "Terminating sessions and dropping the database...",
  },
  mssql: {
    normal: "Waiting for the server...",
    exclusive: "Rolling back open transactions. A large transaction can take minutes to roll back.",
  },
  mysql: {
    normal: "Waiting up to 15 s for locks held by open transactions...",
    exclusive: "Killing connections, then waiting up to 15 s for locks...",
  },
};

const MODE_HINTS: Record<DatabaseEngine, { normal: string; exclusive: string }> = {
  postgres: {
    normal: "DROP DATABASE. Fails if anyone else is connected to the database.",
    exclusive:
      "Terminates every session connected to the database, then drops it (WITH (FORCE) on PostgreSQL 13+, pg_terminate_backend on older servers).",
  },
  mssql: {
    normal: "DROP DATABASE. Fails if the database is in use.",
    exclusive:
      "SET SINGLE_USER WITH ROLLBACK IMMEDIATE, then DROP. Open transactions are rolled back and all connections are closed.",
  },
  mysql: {
    normal: "DROP DATABASE. Waits up to 15 s for open transactions that hold locks on its tables.",
    exclusive: "KILLs every connection using the database (requires CONNECTION_ADMIN/SUPER for other users), then drops it.",
  },
};

export const DropDatabaseDialog = memo(function DropDatabaseDialog({
  database,
  engine,
  isProduction,
  onConfirm,
  onClose,
}: DropDatabaseDialogProps) {
  const [force, setForce] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [typedName, setTypedName] = useState("");
  const hints = MODE_HINTS[engine];
  // Produkcja albo zamykanie cudzych polaczen: potwierdzenie wpisaniem nazwy bazy
  const needsTypedName = isProduction || force;
  const canSubmit = !busy && (!needsTypedName || typedName === database);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm(force);
    } catch (e) {
      setError(formatError(normalizeError(e, "Failed to drop database")));
      setBusy(false);
    }
  };

  const option = (value: boolean, label: string, hint: string) => (
    <label
      className={`flex gap-2.5 p-2.5 rounded-lg border cursor-pointer
        ${force === value ? "border-accent bg-accent/10" : "border-border hover:bg-text-primary/5"}`}
    >
      <input
        type="radio"
        name="drop-mode"
        checked={force === value}
        onChange={() => setForce(value)}
        disabled={busy}
        className="mt-0.5 accent-[var(--color-accent)]"
      />
      <span className="flex flex-col gap-0.5">
        <span className="text-xs text-text-primary font-medium">{label}</span>
        <span className="text-[11px] text-text-muted leading-snug">{hint}</span>
      </span>
    </label>
  );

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
        aria-labelledby="drop-db-title"
        className="bg-bg-secondary border border-border rounded-xl shadow-2xl w-[460px] flex flex-col"
      >
        <div className="px-5 py-3.5 border-b border-border">
          <h2 id="drop-db-title" className="text-text-primary text-sm font-semibold">
            Drop database
          </h2>
          <p className="text-[11px] text-text-muted mt-0.5">
            <span className="font-mono text-text-primary">{database}</span> will be permanently deleted. This cannot be
            undone.
          </p>
        </div>

        <div className="p-4 flex flex-col gap-2">
          {option(false, "Normal", hints.normal)}
          {option(true, "Exclusive (close all connections)", hints.exclusive)}
          {needsTypedName && (
            <label className="flex flex-col gap-1 mt-1">
              <span className="text-[11px] text-text-secondary">
                {isProduction && <span className="text-error font-medium">Production connection. </span>}
                Type <span className="font-mono text-text-primary select-text">{database}</span> to confirm:
              </span>
              <input
                value={typedName}
                onChange={(e) => setTypedName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") submit();
                }}
                disabled={busy}
                spellCheck={false}
                autoComplete="off"
                className="h-7 px-2 rounded-md bg-bg-app border border-border focus:border-accent outline-none text-xs font-mono text-text-primary"
              />
            </label>
          )}
          {busy && (
            <div className="flex items-center gap-2 text-[11px] text-text-muted">
              <span className="w-2.5 h-2.5 border-[1.5px] border-accent border-t-transparent rounded-full animate-spin shrink-0" />
              {force ? BUSY_HINTS[engine].exclusive : BUSY_HINTS[engine].normal}
            </div>
          )}
          {error && (
            <div className="text-[11px] text-error bg-error/10 border border-error/30 rounded-md px-2.5 py-2 break-words whitespace-pre-wrap select-text max-h-40 overflow-auto">
              {error}
            </div>
          )}
        </div>

        <div className="px-4 py-3 border-t border-border flex justify-end gap-2">
          <button onClick={onClose} disabled={busy} autoFocus className="tool-btn h-7 px-3 text-xs">
            Cancel
          </button>
          <button
            onClick={submit}
            disabled={!canSubmit}
            className="h-7 px-3 rounded-md text-xs font-medium bg-error text-white hover:opacity-90 disabled:opacity-50 cursor-pointer"
          >
            {busy ? "Dropping..." : force ? "Close connections & drop" : "Drop"}
          </button>
        </div>
      </div>
    </div>
  );
});
