import { useEffect, useRef, useState } from "react";
import { useTheme, type ThemeName } from "../../hooks/useTheme";
import { MONACO_THEMES } from "../../themes/monacoThemes";
import {
  MAX_ROWS_OPTIONS,
  formatRowLimit,
  getBlankLineSeparates,
  getMaxRows,
  getParamsEnabled,
  setBlankLineSeparates,
  setMaxRows,
  setParamsEnabled,
} from "../../utils/querySettings";
import { SnippetsModal } from "./SnippetsModal";

interface SettingsModalProps {
  onClose: () => void;
}

const UI_THEMES: { id: ThemeName; label: string; swatch: string }[] = [
  { id: "nova", label: "Nova", swatch: "#1d2639" },
  { id: "mocha", label: "Mocha", swatch: "#1e1e2e" },
  { id: "latte", label: "Latte", swatch: "#eff1f5" },
  { id: "gray", label: "Gray", swatch: "#1e1e1e" },
];

export function SettingsModal({ onClose }: SettingsModalProps) {
  const { theme, setTheme, monacoTheme, setMonacoTheme } = useTheme();
  const [maxRows, setMaxRowsState] = useState(getMaxRows);
  const [blankLine, setBlankLine] = useState(getBlankLineSeparates);
  const [paramsOn, setParamsOn] = useState(getParamsEnabled);
  const [showSnippets, setShowSnippets] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = "settings-modal-title";

  useEffect(() => {
    if (showSnippets) return; // Esc zamyka najpierw okno snippetow
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, showSnippets]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const focusable = dialog.querySelectorAll<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    );
    const first = focusable[0];
    const last = focusable[focusable.length - 1];

    first?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || focusable.length === 0) return;
      if (e.shiftKey) {
        if (document.activeElement === first) {
          e.preventDefault();
          last.focus();
        }
      } else {
        if (document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    dialog.addEventListener("keydown", onKeyDown);
    return () => dialog.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <>
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-[2px]"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="bg-bg-secondary border border-border rounded-xl shadow-2xl w-[460px] max-h-[80vh] overflow-y-auto"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-border">
          <h2 id={titleId} className="text-text-primary text-sm font-semibold">Settings</h2>
          <button
            onClick={onClose}
            className="text-text-muted hover:text-text-primary text-lg cursor-pointer"
          >
            &#x2715;
          </button>
        </div>

        <div className="px-5 py-4 space-y-6">
          {/* App Theme */}
          <div>
            <label className="block text-text-secondary text-xs font-medium mb-3">
              App Theme
            </label>
            <div className="flex flex-wrap gap-2">
              {UI_THEMES.map((t) => {
                const isActive = theme === t.id;
                return (
                  <button
                    key={t.id}
                    onClick={() => setTheme(t.id)}
                    className={`flex items-center gap-2 px-3 py-2 rounded-md border text-xs cursor-pointer transition-colors
                      ${isActive
                        ? "border-accent bg-accent/10 text-accent"
                        : "border-border bg-bg-primary text-text-secondary hover:border-text-muted"
                      }`}
                  >
                    <span
                      className="w-4 h-4 rounded-full border border-border shrink-0"
                      style={{ backgroundColor: t.swatch }}
                    />
                    {t.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Editor Theme */}
          <div>
            <label className="block text-text-secondary text-xs font-medium mb-2">
              Editor Theme
            </label>
            <select
              value={monacoTheme}
              onChange={(e) => setMonacoTheme(e.target.value)}
              className="w-full px-3 py-2 text-xs bg-bg-primary border border-border rounded-md text-text-primary focus:border-accent focus:outline-none cursor-pointer"
            >
              {MONACO_THEMES.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
          </div>

          {/* Row limit */}
          <div>
            <label className="block text-text-secondary text-xs font-medium mb-2">
              Max rows per result
            </label>
            <select
              value={maxRows}
              onChange={(e) => {
                const v = Number(e.target.value);
                setMaxRowsState(v);
                setMaxRows(v);
              }}
              className="w-full px-3 py-2 text-xs bg-bg-primary border border-border rounded-md text-text-primary focus:border-accent focus:outline-none cursor-pointer"
            >
              {MAX_ROWS_OPTIONS.map((v) => (
                <option key={v} value={v}>
                  {formatRowLimit(v)}
                </option>
              ))}
            </select>
            <p className="mt-1 text-text-muted text-[11px]">
              Larger results are cut off. Unlimited can freeze the app on huge tables.
            </p>
          </div>

          {/* Editor behaviour */}
          <div>
            <label className="block text-text-secondary text-xs font-medium mb-2">Query editor</label>
            <div className="space-y-2.5">
              <label className="flex items-start gap-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5 accent-[var(--color-accent)] cursor-pointer"
                  checked={blankLine}
                  onChange={(e) => { setBlankLine(e.target.checked); setBlankLineSeparates(e.target.checked); }}
                />
                <span>
                  <span className="block text-xs text-text-primary">Blank line separates statements</span>
                  <span className="block text-[11px] text-text-muted">Ctrl+Enter runs the statement at the cursor, delimited by <code className="font-mono">;</code>, GO and blank lines.</span>
                </span>
              </label>
              <label className="flex items-start gap-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5 accent-[var(--color-accent)] cursor-pointer"
                  checked={paramsOn}
                  onChange={(e) => { setParamsOn(e.target.checked); setParamsEnabled(e.target.checked); }}
                />
                <span>
                  <span className="block text-xs text-text-primary">Ask for <code className="font-mono">:name</code> parameters</span>
                  <span className="block text-[11px] text-text-muted">Before running, prompt for values of <code className="font-mono">:param</code> placeholders.</span>
                </span>
              </label>
              <button
                onClick={() => setShowSnippets(true)}
                className="px-3 py-1.5 text-xs rounded-md border border-border bg-bg-primary text-text-secondary hover:border-text-muted cursor-pointer"
              >
                Manage snippets…
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
    {showSnippets && <SnippetsModal onClose={() => setShowSnippets(false)} />}
    </>
  );
}
