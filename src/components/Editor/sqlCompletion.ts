import type * as monacoNs from "monaco-editor";
import type { ColumnInfo, DatabaseEngine } from "../../types/database";
import { isSignificant, lexSql, splitStatements, statementAt, type SqlStatement, type Token } from "../../utils/sqlLexer";
import { ALL_KEYWORDS, functionsFor, keywordsFor } from "../../utils/sqlKeywords";
import { loadSnippets, snippetsFor } from "../../utils/snippets";
import { getBlankLineSeparates } from "../../utils/querySettings";

import type { CachedTable, SchemaCache } from "./schemaMetadata";

// --- Identyfikatory ---

const DEFAULT_SCHEMA: Record<DatabaseEngine, string | null> = {
  postgres: "public",
  mssql: "dbo",
  mysql: null, // database = schema, nazwy bez prefiksu
};

function unquote(name: string): string {
  if (name.length >= 2) {
    const f = name[0];
    const l = name[name.length - 1];
    if ((f === '"' && l === '"') || (f === "`" && l === "`")) return name.slice(1, -1).replaceAll(f + f, f);
    if (f === "[" && l === "]") return name.slice(1, -1).replaceAll("]]", "]");
  }
  return name;
}

/** Cytuje identyfikator tylko gdy to konieczne (PG: wielkie litery tez). */
export function quoteIdentIfNeeded(engine: DatabaseEngine | undefined, name: string): string {
  const plain = engine === "postgres" || !engine ? /^[a-z_][a-z0-9_$]*$/ : /^[A-Za-z_][\w$]*$/;
  if (plain.test(name) && !ALL_KEYWORDS.has(name.toUpperCase())) return name;
  if (engine === "mssql") return `[${name.replace(/]/g, "]]")}]`;
  if (engine === "mysql") return `\`${name.replace(/`/g, "``")}\``;
  return `"${name.replace(/"/g, '""')}"`;
}

function qualifiedName(engine: DatabaseEngine | undefined, schema: string, name: string): string {
  return `${quoteIdentIfNeeded(engine, schema)}.${quoteIdentIfNeeded(engine, name)}`;
}

// --- Tokeny modelu (cache per wersja modelu) ---

/** Powyzej tego rozmiaru analizowane jest tylko okno wokol kursora — pelny lex dokumentu
 *  na kazdy klawisz bylby odczuwalny (~50 ms/MB). Okno zaczyna sie od poczatku linii. */
const FULL_PARSE_LIMIT = 200_000;
const WINDOW = 50_000;

interface ParsedModel {
  key: string;
  /** Offset poczatku `text` w dokumencie. */
  base: number;
  text: string;
  tokens: Token[];
  statements: SqlStatement[];
}

const parsedCache = new WeakMap<monacoNs.editor.ITextModel, ParsedModel>();

function parseModel(model: monacoNs.editor.ITextModel, engine: DatabaseEngine | undefined, offset: number): ParsedModel {
  const blankLines = getBlankLineSeparates();
  const length = model.getValueLength();
  let base = 0;
  let end = length;
  if (length > FULL_PARSE_LIMIT) {
    const from = model.getPositionAt(Math.max(0, offset - WINDOW));
    const to = model.getPositionAt(Math.min(length, offset + WINDOW));
    base = model.getOffsetAt({ lineNumber: from.lineNumber, column: 1 });
    end = model.getOffsetAt({ lineNumber: to.lineNumber, column: model.getLineMaxColumn(to.lineNumber) });
  }
  const key = `${model.getVersionId()}|${engine}|${blankLines}|${base}|${end}`;
  const cached = parsedCache.get(model);
  if (cached && cached.key === key) return cached;

  let text: string;
  if (base === 0 && end === length) {
    text = model.getValue();
  } else {
    const a = model.getPositionAt(base);
    const b = model.getPositionAt(end);
    text = model.getValueInRange({ startLineNumber: a.lineNumber, startColumn: a.column, endLineNumber: b.lineNumber, endColumn: b.column });
  }
  const tokens = lexSql(text, engine);
  const statements = splitStatements(text, engine, { blankLineSeparates: blankLines }, tokens);
  const parsed = { key, base, text, tokens, statements };
  parsedCache.set(model, parsed);
  return parsed;
}

// --- Tabele uzyte w zapytaniu ---

interface TableRef {
  schema?: string;
  name: string;
  alias?: string;
}

const TABLE_INTRO = new Set(["FROM", "JOIN", "UPDATE", "INTO", "TABLE"]);

/** FROM/JOIN/UPDATE/INTO a [AS] x, b y ... — z pominieciem podzapytan w FROM. */
function extractTableRefs(text: string, tokens: Token[]): TableRef[] {
  const sig = tokens.filter(isSignificant);
  const refs: TableRef[] = [];
  const val = (t: Token | undefined) => (t ? text.slice(t.start, t.end) : "");
  const isName = (t: Token | undefined) =>
    !!t && (t.type === "ident" || (t.type === "word" && !ALL_KEYWORDS.has(val(t).toUpperCase())));

  let i = 0;
  while (i < sig.length) {
    const t = sig[i];
    const upper = t.type === "word" ? val(t).toUpperCase() : "";
    if (!TABLE_INTRO.has(upper)) { i++; continue; }
    const fromList = upper === "FROM";
    i++;
    for (;;) {
      if (!isName(sig[i])) break;
      const parts = [unquote(val(sig[i]))];
      i++;
      while (val(sig[i]) === "." && sig[i + 1] && (sig[i + 1].type === "word" || sig[i + 1].type === "ident")) {
        parts.push(unquote(val(sig[i + 1])));
        i += 2;
      }
      if (val(sig[i]) === "(") break; // funkcja tablicowa
      if (sig[i]?.type === "word" && val(sig[i]).toUpperCase() === "AS") i++;
      let alias: string | undefined;
      if (isName(sig[i])) {
        alias = unquote(val(sig[i]));
        i++;
      }
      const name = parts[parts.length - 1];
      const schema = parts.length >= 2 ? parts[parts.length - 2] : undefined;
      refs.push({ schema, name, alias });
      if (fromList && val(sig[i]) === ",") { i++; continue; }
      break;
    }
  }
  return refs;
}

// --- Struktury pochodne cache (liczone raz na wersje cache, nie na kazdy klawisz) ---

/** Pozycja tabeli bez `range`/`sortText` (te zaleza od miejsca wywolania). */
interface TableItemBase {
  label: string;
  detail: string;
  insertText: string;
  sortKey: string;
}

interface Derived {
  version: number;
  engine: DatabaseEngine | undefined;
  /** nazwa tabeli (lowercase) → pierwsza tabela o tej nazwie */
  byName: Map<string, CachedTable>;
  tableItems: TableItemBase[];
}

const derivedCache = new WeakMap<SchemaCache, Derived>();

function derive(cache: SchemaCache, engine: DatabaseEngine | undefined): Derived {
  const cached = derivedCache.get(cache);
  if (cached && cached.version === cache.version && cached.engine === engine) return cached;
  const byName = new Map<string, CachedTable>();
  const tableItems: TableItemBase[] = [];
  for (const info of cache.tables.values()) {
    const lower = info.name.toLowerCase();
    if (!byName.has(lower)) byName.set(lower, info);
    tableItems.push({
      label: `${info.schema}.${info.name}`,
      detail: info.schema,
      insertText: qualifiedName(engine, info.schema, info.name),
      sortKey: info.schema + "." + info.name,
    });
  }
  const derived = { version: cache.version, engine, byName, tableItems };
  derivedCache.set(cache, derived);
  return derived;
}

function findTable(cache: SchemaCache, derived: Derived, name: string, schema?: string): CachedTable | undefined {
  if (schema) return cache.tables.get(`${schema}.${name}`.toLowerCase());
  return derived.byName.get(name.toLowerCase());
}

function makeAlias(table: string, used: Set<string>): string {
  const words = table
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .split(/[_\s]+/)
    .filter(Boolean);
  let base = words.map((w) => w[0]).join("").toLowerCase() || "t";
  if (ALL_KEYWORDS.has(base.toUpperCase())) base = base + "_";
  let alias = base;
  for (let n = 2; used.has(alias.toLowerCase()); n++) alias = base + n;
  used.add(alias.toLowerCase());
  return alias;
}

// --- Provider ---

const COLUMN_CONTEXT = new Set([
  "SELECT", "WHERE", "ON", "AND", "OR", "BY", "HAVING", "SET", "WHEN", "THEN", "ELSE", "CASE",
  "DISTINCT", "NOT", "RETURNING", "OUTPUT", "USING",
]);
const CLAUSE_KEYWORDS = new Set([
  ...COLUMN_CONTEXT, "FROM", "JOIN", "UPDATE", "INTO", "VALUES", "LIMIT", "OFFSET", "TOP",
]);

export interface CompletionContext {
  monaco: typeof monacoNs;
  cache: SchemaCache;
  engine: DatabaseEngine | undefined;
}

export function provideSqlCompletions(
  { monaco, cache, engine }: CompletionContext,
  model: monacoNs.editor.ITextModel,
  position: monacoNs.Position
): monacoNs.languages.CompletionList {
  const Kind = monaco.languages.CompletionItemKind;
  const asSnippet = monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet;
  const suggestions: monacoNs.languages.CompletionItem[] = [];
  const derived = derive(cache, engine);

  const docOffset = model.getOffsetAt(position);
  const { text, tokens, statements, base } = parseModel(model, engine, docOffset);
  const offset = docOffset - base; // offsety tokenow sa wzgledem `text`

  // Kursor w stringu albo komentarzu — bez podpowiedzi
  const at = tokens.find((t) => t.start < offset && offset < t.end);
  if (at && (at.type === "string" || at.type === "comment")) return { suggestions: [] };

  const stmt = statementAt(statements, offset);
  const stmtTokens = stmt ? tokens.slice(stmt.tokenFrom, stmt.tokenTo) : [];
  const refs = extractTableRefs(text, stmtTokens);
  const resolved = refs
    .map((r) => ({ ref: r, table: findTable(cache, derived, r.name, r.schema) }))
    .filter((x): x is { ref: TableRef; table: CachedTable } => !!x.table);

  const lineText = model.getValueInRange({
    startLineNumber: position.lineNumber,
    startColumn: 1,
    endLineNumber: position.lineNumber,
    endColumn: position.column,
  });
  const rangeFor = (len: number) => ({
    startLineNumber: position.lineNumber,
    endLineNumber: position.lineNumber,
    startColumn: position.column - len,
    endColumn: position.column,
  });

  const columnItem = (col: ColumnInfo, detailPrefix: string, insert: string, range: monacoNs.IRange, sort: string) => ({
    label: col.name,
    kind: Kind.Field,
    detail: `${detailPrefix}${col.data_type}${col.is_primary_key ? " · PK" : ""}${col.is_nullable ? " · NULL" : ""}`,
    insertText: insert,
    range,
    sortText: sort + String(col.ordinal_position).padStart(4, "0"),
  });

  // --- 1. Po kropce: schema.table. / alias. / table. / schema. ---
  const IDENT = '(?:[\\w$#@]+|"[^"]+"|\\[[^\\]]+\\]|`[^`]+`)';
  const dotMatch = new RegExp(`(${IDENT})(?:\\.(${IDENT}))?\\.([\\w$#@]*)$`).exec(lineText);
  if (dotMatch) {
    const range = rangeFor(dotMatch[3].length);
    const first = unquote(dotMatch[1]);
    const second = dotMatch[2] ? unquote(dotMatch[2]) : undefined;

    const pushColumns = (t: CachedTable) => {
      for (const col of t.columns) {
        suggestions.push(columnItem(col, "", quoteIdentIfNeeded(engine, col.name), range, "0"));
      }
    };

    if (second) {
      const t = findTable(cache, derived, second, first);
      if (t) pushColumns(t);
      return { suggestions };
    }

    const aliasRef = resolved.find((x) => (x.ref.alias ?? "").toLowerCase() === first.toLowerCase());
    if (aliasRef) { pushColumns(aliasRef.table); return { suggestions }; }

    const schemaName = cache.schemas.find((s) => s.toLowerCase() === first.toLowerCase());
    const byName = resolved.find((x) => x.ref.name.toLowerCase() === first.toLowerCase())?.table ?? findTable(cache, derived, first);
    if (byName && !schemaName) { pushColumns(byName); return { suggestions }; }

    if (schemaName) {
      for (const info of cache.tables.values()) {
        if (info.schema !== schemaName) continue;
        suggestions.push({
          label: info.name, kind: Kind.Class, detail: info.schema,
          insertText: quoteIdentIfNeeded(engine, info.name), range, sortText: "0" + info.name,
        });
      }
      for (const r of cache.routines) {
        if (r.schema !== schemaName) continue;
        const isFn = r.routine_type.toUpperCase() === "FUNCTION";
        suggestions.push({
          label: r.name, kind: isFn ? Kind.Function : Kind.Method,
          detail: `${r.routine_type.toLowerCase()}${r.data_type ? " → " + r.data_type : ""}`,
          insertText: isFn ? `${quoteIdentIfNeeded(engine, r.name)}($0)` : quoteIdentIfNeeded(engine, r.name),
          insertTextRules: isFn ? asSnippet : undefined, range, sortText: "1" + r.name,
        });
      }
      return { suggestions };
    }
    if (byName) pushColumns(byName);
    return { suggestions };
  }

  // --- 2. Kontekst: poprzedni token kodu w zapytaniu ---
  const wordLen = (/[\w$#@]*$/.exec(lineText)?.[0] ?? "").length;
  const qualifiedLen = (/[\w$#@.]*$/.exec(lineText)?.[0] ?? "").length;
  const before = stmtTokens.filter((t) => isSignificant(t) && t.end <= offset - wordLen);
  const prev = before[before.length - 1];
  const prevVal = prev ? text.slice(prev.start, prev.end).toUpperCase() : "";
  let clause = "";
  for (let k = before.length - 1; k >= 0; k--) {
    const v = before[k].type === "word" ? text.slice(before[k].start, before[k].end).toUpperCase() : "";
    if (CLAUSE_KEYWORDS.has(v)) { clause = v; break; }
  }

  const tableContext =
    (prev?.type === "word" && TABLE_INTRO.has(prevVal)) || (clause === "FROM" && prevVal === ",");
  const columnContext = !tableContext && (COLUMN_CONTEXT.has(clause) || clause === "VALUES");
  const atStatementStart = !prev;

  const tableItems = (range: monacoNs.IRange, sortPrefix: string) => {
    for (const t of derived.tableItems) {
      suggestions.push({
        label: t.label, kind: Kind.Class, detail: t.detail,
        insertText: t.insertText, range, sortText: sortPrefix + t.sortKey,
      });
    }
  };

  if (tableContext) {
    const range = rangeFor(qualifiedLen);
    // JOIN: podpowiedzi z kluczy obcych do tabel juz uzytych w zapytaniu
    if (prevVal === "JOIN" && resolved.length > 0) {
      const used = new Set(refs.map((r) => (r.alias ?? r.name).toLowerCase()));
      const seen = new Set<string>();
      for (const { ref, table } of resolved) {
        const from = quoteIdentIfNeeded(engine, ref.alias ?? ref.name);
        for (const fk of cache.foreignKeys) {
          const outgoing = fk.schema === table.schema && fk.table === table.name;
          const incoming = fk.ref_schema === table.schema && fk.ref_table === table.name;
          if (!outgoing && !incoming) continue;
          // Dla FK tabeli do samej siebie oba kierunki — wystarczy jeden
          const [tSchema, tName, tCols, myCols] = outgoing
            ? [fk.ref_schema, fk.ref_table, fk.ref_columns, fk.columns]
            : [fk.schema, fk.table, fk.columns, fk.ref_columns];
          const key = `${tSchema}.${tName}:${fk.name}:${from}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const alias = makeAlias(tName, new Set(used));
          const cond = tCols
            .map((c, i) => `${alias}.${quoteIdentIfNeeded(engine, c)} = ${from}.${quoteIdentIfNeeded(engine, myCols[i])}`)
            .join(" AND ");
          const target = qualifiedName(engine, tSchema, tName);
          suggestions.push({
            label: `${tSchema}.${tName} ${alias} ON ${cond}`,
            kind: Kind.Reference,
            detail: `FK ${fk.name}`,
            insertText: `${target} ${alias} ON ${cond}`,
            filterText: `${tSchema}.${tName}`,
            range,
            sortText: "0" + tName,
          });
        }
      }
    }
    tableItems(range, "1");
    for (const schema of cache.schemas) {
      suggestions.push({ label: schema, kind: Kind.Module, insertText: quoteIdentIfNeeded(engine, schema), range, sortText: "2" + schema });
    }
    return { suggestions };
  }

  const range = rangeFor(wordLen);

  // Kolumny tabel z zapytania; nazwa wystepujaca w kilku tabelach — z aliasem
  if (resolved.length > 0) {
    const counts = new Map<string, number>();
    for (const { table } of resolved) for (const c of table.columns) counts.set(c.name.toLowerCase(), (counts.get(c.name.toLowerCase()) ?? 0) + 1);
    for (const { ref, table } of resolved) {
      const qual = ref.alias ?? ref.name;
      for (const col of table.columns) {
        const ambiguous = resolved.length > 1 && (counts.get(col.name.toLowerCase()) ?? 0) > 1;
        const insert = ambiguous
          ? `${quoteIdentIfNeeded(engine, qual)}.${quoteIdentIfNeeded(engine, col.name)}`
          : quoteIdentIfNeeded(engine, col.name);
        const item = columnItem(col, resolved.length > 1 ? `${qual} · ` : "", insert, range, columnContext ? "0" : "1");
        if (ambiguous) item.label = `${qual}.${col.name}`;
        suggestions.push(item);
      }
      if (ref.alias) {
        suggestions.push({ label: ref.alias, kind: Kind.Variable, detail: `alias · ${table.schema}.${table.name}`, insertText: ref.alias, range, sortText: "1" + ref.alias });
      }
    }
  }

  // Snippety — na poczatku zapytania najwyzej, gdzie indziej nizej
  const defaultSchema = engine ? DEFAULT_SCHEMA[engine] : null;
  for (const s of snippetsFor(loadSnippets(), engine)) {
    suggestions.push({
      label: s.prefix,
      kind: Kind.Snippet,
      detail: s.description || "snippet",
      documentation: { value: "```sql\n" + s.body.replace(/\$\{\d+:([^}]*)\}/g, "$1").replace(/\$\d+/g, "") + "\n```" },
      insertText: s.body,
      insertTextRules: asSnippet,
      range,
      sortText: (atStatementStart ? "0" : "5") + s.prefix,
    });
  }

  if (!columnContext) tableItems(range, "2");

  // Funkcje uzytkownika i wbudowane
  for (const r of cache.routines) {
    if (r.routine_type.toUpperCase() !== "FUNCTION") continue;
    const name = r.schema === defaultSchema || !defaultSchema
      ? quoteIdentIfNeeded(engine, r.name)
      : qualifiedName(engine, r.schema, r.name);
    suggestions.push({
      label: r.schema === defaultSchema || !defaultSchema ? r.name : `${r.schema}.${r.name}`,
      kind: Kind.Function, detail: `function${r.data_type ? " → " + r.data_type : ""}`,
      insertText: `${name}($0)`, insertTextRules: asSnippet, range, sortText: "3" + r.name,
    });
  }
  for (const fn of functionsFor(engine)) {
    suggestions.push({
      label: fn, kind: Kind.Function, detail: "built-in",
      insertText: `${fn}($0)`, insertTextRules: asSnippet, range, sortText: "3" + fn,
    });
  }

  if (!columnContext) {
    for (const schema of cache.schemas) {
      suggestions.push({ label: schema, kind: Kind.Module, insertText: quoteIdentIfNeeded(engine, schema), range, sortText: "4" + schema });
    }
  }
  for (const kw of keywordsFor(engine)) {
    suggestions.push({ label: kw, kind: Kind.Keyword, insertText: kw, range, sortText: "6" + kw });
  }
  return { suggestions };
}
