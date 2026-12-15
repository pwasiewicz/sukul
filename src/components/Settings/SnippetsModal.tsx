import { useEffect, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import type { DatabaseEngine } from "../../types/database";
import { DEFAULT_SNIPPETS, loadSnippets, saveSnippets, type Snippet } from "../../utils/snippets";
import { PlusIcon } from "../ui/Icons";

const ENGINE_LABEL: Record<DatabaseEngine, string> = { postgres: "PostgreSQL", mssql: "SQL Server", mysql: "MySQL" };

const FIELD =
  "w-full px-2.5 py-1.5 bg-bg-primary border border-border rounded-md text-text-primary text-xs focus:border-accent focus:outline-none";

/** Edytor snippetow (localStorage). Zmiany zapisywane przyciskiem Save. */
export function SnippetsModal({ onClose }: { onClose: () => void }) {
  const [snippets, setSnippets] = useState<Snippet[]>(() => [...loadSnippets()]);
  const [selectedId, setSelectedId] = useState<string | null>(() => snippets[0]?.id ?? null);
  const selected = snippets.find((s) => s.id === selectedId) ?? null;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const update = (patch: Partial<Snippet>) => {
    if (!selectedId) return;
    setSnippets((prev) => prev.map((s) => (s.id === selectedId ? { ...s, ...patch } : s)));
  };

  const add = () => {
    const s: Snippet = { id: crypto.randomUUID(), prefix: "new", description: "", body: "SELECT $0" };
    setSnippets((prev) => [...prev, s]);
    setSelectedId(s.id);
  };

  const remove = () => {
    if (!selectedId) return;
    const idx = snippets.findIndex((s) => s.id === selectedId);
    const next = snippets.filter((s) => s.id !== selectedId);
    setSnippets(next);
    setSelectedId(next[Math.min(idx, next.length - 1)]?.id ?? null);
  };

  const reset = async () => {
    const ok = await ask("Replace all snippets with the defaults?", { title: "Reset snippets", kind: "warning" });
    if (!ok) return;
    setSnippets(DEFAULT_SNIPPETS);
    setSelectedId(DEFAULT_SNIPPETS[0]?.id ?? null);
  };

  const save = () => {
    saveSnippets(snippets.filter((s) => s.prefix.trim() && s.body.trim()).map((s) => ({ ...s, prefix: s.prefix.trim() })));
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-[55] flex items-center justify-center bg-black/50 backdrop-blur-[2px]"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div role="dialog" aria-modal="true" aria-labelledby="snippets-title" className="bg-bg-secondary border border-border rounded-xl shadow-2xl w-[780px] h-[520px] flex flex-col">
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-border">
          <div>
            <h2 id="snippets-title" className="text-text-primary text-sm font-semibold">Snippets</h2>
            <p className="text-[11px] text-text-muted mt-0.5">
              Type the prefix in the editor and pick it from suggestions. Body syntax: <code className="font-mono">{"${1:table}"}</code> tab stops, <code className="font-mono">$0</code> final cursor.
            </p>
          </div>
          <button onClick={onClose} className="text-text-muted hover:text-text-primary text-lg cursor-pointer">&#x2715;</button>
        </div>

        <div className="flex-1 flex min-h-0">
          <div className="w-60 border-r border-border flex flex-col">
            <div className="flex-1 overflow-y-auto p-1.5">
              {snippets.map((s) => (
                <button
                  key={s.id}
                  onClick={() => setSelectedId(s.id)}
                  className={`w-full text-left px-2.5 py-1.5 rounded-md cursor-pointer flex flex-col
                    ${s.id === selectedId ? "bg-accent/20" : "hover:bg-text-primary/5"}`}
                >
                  <span className="flex items-center gap-1.5 text-xs">
                    <span className="font-mono text-text-primary">{s.prefix || "(empty)"}</span>
                    {s.engine && <span className="text-[10px] text-text-muted">{ENGINE_LABEL[s.engine]}</span>}
                  </span>
                  <span className="text-[11px] text-text-muted truncate">{s.description || " "}</span>
                </button>
              ))}
            </div>
            <div className="p-2 border-t border-border flex gap-1.5">
              <button onClick={add} className="tool-btn h-7 px-2 text-xs"><PlusIcon size={13} />Add</button>
              <button onClick={remove} disabled={!selected} className="tool-btn h-7 px-2 text-xs">Delete</button>
              <button onClick={reset} className="tool-btn h-7 px-2 text-xs ml-auto">Defaults</button>
            </div>
          </div>

          <div className="flex-1 p-4 flex flex-col gap-3 min-w-0">
            {selected ? (
              <>
                <div className="flex gap-3">
                  <label className="w-32">
                    <span className="block text-text-secondary text-[11px] mb-1">Prefix</span>
                    <input className={FIELD + " font-mono"} value={selected.prefix} onChange={(e) => update({ prefix: e.target.value.replace(/\s/g, "") })} />
                  </label>
                  <label className="flex-1">
                    <span className="block text-text-secondary text-[11px] mb-1">Description</span>
                    <input className={FIELD} value={selected.description} onChange={(e) => update({ description: e.target.value })} />
                  </label>
                  <label className="w-36">
                    <span className="block text-text-secondary text-[11px] mb-1">Engine</span>
                    <select
                      className={FIELD + " cursor-pointer"}
                      value={selected.engine ?? ""}
                      onChange={(e) => update({ engine: (e.target.value || undefined) as DatabaseEngine | undefined })}
                    >
                      <option value="">All</option>
                      {(Object.keys(ENGINE_LABEL) as DatabaseEngine[]).map((k) => (
                        <option key={k} value={k}>{ENGINE_LABEL[k]}</option>
                      ))}
                    </select>
                  </label>
                </div>
                <label className="flex-1 flex flex-col min-h-0">
                  <span className="block text-text-secondary text-[11px] mb-1">Body</span>
                  <textarea
                    className={FIELD + " flex-1 font-mono resize-none leading-relaxed"}
                    spellCheck={false}
                    value={selected.body}
                    onChange={(e) => update({ body: e.target.value })}
                  />
                </label>
              </>
            ) : (
              <div className="flex-1 flex items-center justify-center text-text-muted text-xs">No snippet selected</div>
            )}
          </div>
        </div>

        <div className="flex justify-end gap-2 px-5 py-3 border-t border-border">
          <button onClick={onClose} className="px-3 py-1.5 text-xs rounded-md text-text-secondary hover:bg-bg-elevated cursor-pointer">Cancel</button>
          <button onClick={save} className="px-3 py-1.5 text-xs rounded-md bg-accent text-on-accent hover:bg-accent-hover cursor-pointer">Save</button>
        </div>
      </div>
    </div>
  );
}
