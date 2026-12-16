// Wyszukiwarka obiektow (Ctrl+T): tabele, widoki, funkcje, procedury i bazy
// wszystkich polaczonych serwerow. Indeks w utils/objectIndex.ts (przetrwa zamkniecie).

import { memo, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { DatabaseEngine, Workspace, WorkspaceItem } from "../../types/database";
import {
  ensureObjectIndex,
  getConnectionIndex,
  objectIndexVersion,
  subscribeObjectIndex,
} from "../../utils/objectIndex";
import { fuzzyMatch } from "../../utils/fuzzy";
import { connectionColorHex } from "../../utils/connectionColors";
import { quoteIdentIfNeeded } from "../Editor/sqlCompletion";
import { DatabaseIcon, FunctionIcon, ProcedureIcon, SearchIcon, TableIcon, ViewIcon } from "../ui/Icons";

export type SearchKind = "table" | "view" | "function" | "procedure" | "database";

export interface SearchItem {
  workspaceId: string;
  connectionId: string;
  connectionName: string;
  engine: DatabaseEngine;
  color?: string;
  database: string;
  /** Pusty dla `kind: "database"` */
  schema: string;
  name: string;
  kind: SearchKind;
}

/** open = Enter (dane tabeli / definicja / nowa karta na bazie), insert = Shift+Enter (nazwa do edytora) */
export type SearchPickMode = "open" | "insert";

interface ObjectSearchProps {
  workspace: Workspace;
  /** workspaceId → runtime connectionId */
  activeConnections: Map<string, string>;
  /** Polaczenie i baza aktywnej karty — ich obiekty wyzej w wynikach */
  activeWorkspaceId: string | null;
  activeDatabase: string | undefined;
  /** `insertText` = nazwa do wstawienia (tylko mode "insert") */
  onPick: (item: SearchItem, mode: SearchPickMode, insertText: string) => void;
  onClose: () => void;
}

const MAX_RESULTS = 200;
const KIND_ORDER: Record<SearchKind, number> = { table: 0, view: 1, function: 2, procedure: 3, database: 4 };
const ROUTINE_COLOR = "text-[#b480e0]";

interface Scored {
  item: SearchItem;
  score: number;
  positions: number[];
}

interface ConnInfo {
  name: string;
  engine: DatabaseEngine;
  color?: string;
}

function collectConnections(items: WorkspaceItem[], out: Map<string, ConnInfo>) {
  for (const item of items) {
    if (item.kind === "Folder") collectConnections(item.children, out);
    else out.set(item.id, { name: item.config.display_name, engine: item.config.engine, color: item.config.color });
  }
}

export const ObjectSearch = memo(function ObjectSearch({
  workspace,
  activeConnections,
  activeWorkspaceId,
  activeDatabase,
  onPick,
  onClose,
}: ObjectSearchProps) {
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const version = useSyncExternalStore(subscribeObjectIndex, objectIndexVersion);

  const activeConnectionId = activeWorkspaceId ? activeConnections.get(activeWorkspaceId) : undefined;

  const startIndexing = (force: boolean) => {
    const priority = new Map<string, string | undefined>();
    if (activeConnectionId) priority.set(activeConnectionId, activeDatabase);
    // Polaczenie aktywnej karty indeksowane pierwsze
    const ids = [...activeConnections.values()].sort(
      (a, b) => Number(b === activeConnectionId) - Number(a === activeConnectionId)
    );
    ensureObjectIndex(ids, priority, force);
  };

  // Indeksowanie przy otwarciu: tylko polaczenia jeszcze nieznane (cache miedzy otwarciami)
  useEffect(() => {
    startIndexing(false);
    // Po zamknieciu fokus wraca tam, skad otwarto palete (edytor, drzewo)
    const previous = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    return () => {
      const now = document.activeElement;
      if (!now || now === document.body || now === inputRef.current) previous?.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const conns = useMemo(() => {
    const map = new Map<string, ConnInfo>();
    collectConnections(workspace.items, map);
    return map;
  }, [workspace.items]);

  const items = useMemo(() => {
    const out: SearchItem[] = [];
    for (const [wsId, connId] of activeConnections) {
      const info = conns.get(wsId);
      const idx = getConnectionIndex(connId);
      if (!info || !idx?.databases) continue;
      const base = { workspaceId: wsId, connectionId: connId, connectionName: info.name, engine: info.engine, color: info.color };
      for (const db of idx.databases) {
        out.push({ ...base, database: db, schema: "", name: db, kind: "database" });
        for (const o of idx.objects.get(db) ?? []) {
          out.push({ ...base, database: db, schema: o.schema, name: o.name, kind: o.kind });
        }
      }
    }
    return out;
    // version: indeks jest mutowany w miejscu, zmiana wersji = nowe dane
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, activeConnections, conns]);

  const status = useMemo(() => {
    let total = 0;
    let indexed = 0;
    let crawling = false;
    const errors: string[] = [];
    for (const [wsId, connId] of activeConnections) {
      const idx = getConnectionIndex(connId);
      if (!idx) continue;
      crawling ||= idx.crawling;
      if (idx.error) errors.push(`${conns.get(wsId)?.name ?? wsId}: ${idx.error}`);
      total += idx.databases?.length ?? 0;
      indexed += idx.objects.size + idx.failed.size;
      for (const [db, msg] of idx.failed) errors.push(`${db}: ${msg}`);
    }
    return { total, indexed, crawling, errors };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, activeConnections, conns]);

  const results = useMemo(() => {
    const tokens = deferredQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return [];
    const scored: Scored[] = [];
    for (const item of items) {
      const m = matchItem(item, tokens);
      if (!m) continue;
      let score = m.score;
      if (item.connectionId === activeConnectionId) {
        score += 10;
        if (item.database === activeDatabase) score += 10;
      }
      scored.push({ item, score, positions: m.positions });
    }
    scored.sort(
      (a, b) =>
        b.score - a.score ||
        KIND_ORDER[a.item.kind] - KIND_ORDER[b.item.kind] ||
        a.item.name.length - b.item.name.length ||
        a.item.name.localeCompare(b.item.name)
    );
    return scored.slice(0, MAX_RESULTS);
  }, [items, deferredQuery, activeConnectionId, activeDatabase]);

  useEffect(() => setSelected(0), [deferredQuery]);

  useEffect(() => {
    const row = listRef.current?.querySelector<HTMLElement>(`[data-idx="${selected}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const pick = (index: number, mode: SearchPickMode) => {
    const r = results[index];
    if (!r) return;
    onClose();
    onPick(r.item, mode, mode === "insert" ? insertTextFor(r.item) : "");
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const move = (delta: number) => {
      e.preventDefault();
      if (results.length === 0) return;
      setSelected((s) => Math.max(0, Math.min(results.length - 1, s + delta)));
    };
    switch (e.key) {
      case "ArrowDown":
        return move(1);
      case "ArrowUp":
        return move(-1);
      case "PageDown":
        return move(10);
      case "PageUp":
        return move(-10);
      case "Enter":
        e.preventDefault();
        return pick(selected, e.shiftKey ? "insert" : "open");
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        return onClose();
      case "F5":
        // Bez preventDefault WebView przeladowalby cala aplikacje
        e.preventDefault();
        e.stopPropagation();
        return startIndexing(true);
    }
  };

  const showConnectionName = activeConnections.size > 1;

  return (
    <div
      className="fixed inset-0 z-50 flex justify-center items-start pt-[12vh] bg-black/30"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Go to object"
        className="popover p-0! w-[640px] max-w-[92vw] flex flex-col overflow-hidden"
        onKeyDown={onKeyDown}
      >
        <div className="flex items-center gap-2 px-3 h-10 border-b border-border">
          <SearchIcon size={15} className="text-text-muted shrink-0" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Go to table, view, function, procedure or database…"
            className="flex-1 bg-transparent outline-none text-sm text-text-primary placeholder:text-text-muted"
            spellCheck={false}
            autoComplete="off"
          />
          {status.crawling && (
            <span className="w-3.5 h-3.5 border-[1.5px] border-accent border-t-transparent rounded-full animate-spin shrink-0" />
          )}
        </div>

        <div ref={listRef} className="max-h-[56vh] overflow-y-auto py-1" role="listbox">
          {results.map((r, i) => (
            <ResultRow
              key={`${r.item.connectionId}|${r.item.database}|${r.item.schema}|${r.item.kind}|${r.item.name}`}
              index={i}
              result={r}
              selected={i === selected}
              showConnectionName={showConnectionName}
              onHover={setSelected}
              onPick={pick}
            />
          ))}
          {results.length === 0 && (
            <div className="px-4 py-6 text-center text-xs text-text-muted">
              {activeConnections.size === 0
                ? "No active connections. Connect to a server first."
                : deferredQuery.trim()
                  ? status.crawling
                    ? "No matches yet — still indexing…"
                    : "No matches"
                  : `Type to search ${items.length.toLocaleString()} objects`}
            </div>
          )}
        </div>

        <div className="flex items-center gap-3 px-3 h-7 border-t border-border text-[11px] text-text-muted">
          <span>
            {status.crawling
              ? `Indexing ${status.indexed}/${status.total} databases…`
              : `${status.total} database${status.total === 1 ? "" : "s"} indexed`}
          </span>
          {status.errors.length > 0 && (
            <span className="text-warning" title={status.errors.join("\n")}>
              {status.errors.length} failed
            </span>
          )}
          <span className="ml-auto flex gap-3">
            <span>↵ open</span>
            <span>⇧↵ insert name</span>
            <span>F5 refresh</span>
          </span>
        </div>
      </div>
    </div>
  );
});

/** Kazdy token musi pasowac do nazwy (fuzzy) albo kontekstu (serwer/baza/schemat).
 *  Token z kropka: `schemat.nazwa` / `baza.schemat.nazwa` (czesci przed kropka — podciag). */
function matchItem(item: SearchItem, tokens: string[]): { score: number; positions: number[] } | null {
  let score = 0;
  const positions = new Set<number>();
  for (const token of tokens) {
    if (token.includes(".")) {
      const parts = token.split(".");
      const namePart = parts.pop()!;
      const qualifiers = parts.filter(Boolean);
      const scope = [item.database, item.schema].map((s) => s.toLowerCase());
      if (!qualifiers.every((q) => scope.some((s) => s.includes(q)))) return null;
      if (item.kind === "database") return null;
      const m = fuzzyMatch(namePart, item.name);
      if (!m) return null;
      score += m.score + 20;
      m.positions.forEach((p) => positions.add(p));
      continue;
    }
    const m = fuzzyMatch(token, item.name);
    if (m) {
      score += m.score;
      m.positions.forEach((p) => positions.add(p));
      continue;
    }
    const ctx = `${item.connectionName} ${item.database} ${item.schema}`.toLowerCase();
    if (!ctx.includes(token)) return null;
    score += 5;
  }
  return { score, positions: [...positions].sort((a, b) => a - b) };
}

/** Schemat domyslny pomijany (public/dbo); MySQL: schemat = baza, sama nazwa. */
const DEFAULT_SCHEMA: Partial<Record<DatabaseEngine, string>> = { postgres: "public", mssql: "dbo" };

function insertTextFor(item: SearchItem): string {
  const name = quoteIdentIfNeeded(item.engine, item.name);
  if (item.kind === "database" || item.engine === "mysql" || !item.schema) return name;
  if (item.schema === DEFAULT_SCHEMA[item.engine]) return name;
  return `${quoteIdentIfNeeded(item.engine, item.schema)}.${name}`;
}

function KindIcon({ kind }: { kind: SearchKind }) {
  switch (kind) {
    case "table":
      return <TableIcon size={14} className="text-accent shrink-0" />;
    case "view":
      return <ViewIcon size={14} className="text-success shrink-0" />;
    case "function":
      return <FunctionIcon size={14} className={`${ROUTINE_COLOR} shrink-0`} />;
    case "procedure":
      return <ProcedureIcon size={14} className={`${ROUTINE_COLOR} shrink-0`} />;
    case "database":
      return <DatabaseIcon size={14} className="text-accent shrink-0" />;
  }
}

function HighlightedName({ text, positions, hitClass }: { text: string; positions: number[]; hitClass: string }) {
  if (positions.length === 0) return <>{text}</>;
  const set = new Set(positions);
  const parts: React.ReactNode[] = [];
  let i = 0;
  while (i < text.length) {
    const hit = set.has(i);
    let j = i;
    while (j < text.length && set.has(j) === hit) j++;
    const chunk = text.slice(i, j);
    parts.push(hit ? <span key={i} className={hitClass}>{chunk}</span> : chunk);
    i = j;
  }
  return <>{parts}</>;
}

const ResultRow = memo(function ResultRow({
  index,
  result,
  selected,
  showConnectionName,
  onHover,
  onPick,
}: {
  index: number;
  result: Scored;
  selected: boolean;
  showConnectionName: boolean;
  onHover: (index: number) => void;
  onPick: (index: number, mode: SearchPickMode) => void;
}) {
  const { item, positions } = result;
  const colorHex = connectionColorHex(item.color);
  const location = item.kind === "database"
    ? []
    : item.engine === "mysql" || !item.schema
      ? [item.database]
      : [item.database, item.schema];
  if (showConnectionName) location.push(item.connectionName);

  return (
    <div
      data-idx={index}
      role="option"
      aria-selected={selected}
      className={`flex items-center gap-2 mx-1 px-2 h-7 rounded-[5px] text-xs cursor-pointer ${
        selected ? "bg-accent text-on-accent" : "text-text-primary"
      }`}
      onMouseMove={() => !selected && onHover(index)}
      onClick={(e) => onPick(index, e.shiftKey ? "insert" : "open")}
    >
      <KindIcon kind={item.kind} />
      <span className="truncate">
        <HighlightedName
          text={item.name}
          positions={positions}
          hitClass={selected ? "font-semibold underline underline-offset-2" : "text-accent font-semibold"}
        />
      </span>
      <span className={`ml-auto pl-3 flex items-center gap-1.5 shrink-0 truncate max-w-[55%] ${selected ? "opacity-80" : "text-text-muted"}`}>
        {location.join(" · ")}
        {colorHex && <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: colorHex }} />}
      </span>
    </div>
  );
});
