import { memo, useEffect, useMemo, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import { securityApply, securityLoad, securityScript } from "../../api/tauri";
import { MssqlLoginPage, MssqlRolePage, MssqlUserPage } from "./Security/MssqlPages";
import { MysqlAccountPage } from "./Security/MysqlAccountPage";
import { PgRolePage } from "./Security/PgRolePage";
import { ErrorBox } from "./Security/controls";
import type { PageProps } from "./Security/pageProps";
import type {
  MssqlRole,
  OptionsFor,
  Principal,
  PrincipalEditor,
  PrincipalRef,
  SecurityOptions,
} from "../../types/database";
import { formatError, normalizeError } from "../../utils/errors";
import { folderDatabase, principalLabel } from "../../utils/principal";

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
