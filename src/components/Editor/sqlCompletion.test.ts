import { describe, expect, it } from "vitest";
import type * as monacoNs from "monaco-editor";
import type { ColumnInfo, DatabaseEngine } from "../../types/database";
import { provideSqlCompletions, quoteIdentIfNeeded } from "./sqlCompletion";
import type { SchemaCache } from "./schemaMetadata";

// --- Atrapy Monaco: tylko to, czego uzywa provider ---

/** Rodzaj pozycji jako nazwa (np. "Field") — czytelniejsze asercje niz liczby. */
const fakeMonaco = {
  languages: {
    CompletionItemKind: new Proxy({}, { get: (_t, name) => name }),
    CompletionItemInsertTextRule: { InsertAsSnippet: 4 },
  },
} as unknown as typeof monacoNs;

let version = 0;

/** Model z tekstu; `|` oznacza kursor. */
function modelAt(source: string): { model: monacoNs.editor.ITextModel; position: monacoNs.Position } {
  const cursor = source.indexOf("|");
  const text = source.slice(0, cursor) + source.slice(cursor + 1);
  const lines = text.split("\n");
  const lineStarts = [0];
  for (const line of lines.slice(0, -1)) lineStarts.push(lineStarts[lineStarts.length - 1] + line.length + 1);
  const offsetAt = (p: { lineNumber: number; column: number }) => lineStarts[p.lineNumber - 1] + p.column - 1;
  const positionAt = (offset: number) => {
    let line = lineStarts.length - 1;
    while (lineStarts[line] > offset) line--;
    return { lineNumber: line + 1, column: offset - lineStarts[line] + 1 };
  };
  const v = ++version;
  const model = {
    getValue: () => text,
    getValueLength: () => text.length,
    getVersionId: () => v,
    getOffsetAt: offsetAt,
    getPositionAt: positionAt,
    getLineMaxColumn: (line: number) => lines[line - 1].length + 1,
    getValueInRange: (r: monacoNs.IRange) =>
      text.slice(offsetAt({ lineNumber: r.startLineNumber, column: r.startColumn }), offsetAt({ lineNumber: r.endLineNumber, column: r.endColumn })),
  } as unknown as monacoNs.editor.ITextModel;
  return { model, position: positionAt(cursor) as monacoNs.Position };
}

const col = (name: string, ordinal: number, pk = false): ColumnInfo => ({
  name,
  data_type: "int",
  is_nullable: !pk,
  is_primary_key: pk,
  ordinal_position: ordinal,
});

function makeCache(): SchemaCache {
  const tables = new Map([
    ["public.users", { schema: "public", name: "users", columns: [col("id", 1, true), col("name", 2), col("email", 3)] }],
    ["public.orders", { schema: "public", name: "orders", columns: [col("id", 1, true), col("user_id", 2), col("total", 3)] }],
    ["sales.invoice", { schema: "sales", name: "Invoice", columns: [col("no", 1, true)] }],
  ]);
  return {
    tables,
    schemas: ["public", "sales"],
    foreignKeys: [
      { name: "fk_orders_users", schema: "public", table: "orders", columns: ["user_id"], ref_schema: "public", ref_table: "users", ref_columns: ["id"] },
    ],
    routines: [
      { name: "calc", routine_type: "FUNCTION", data_type: "int", schema: "public" },
      { name: "refresh", routine_type: "PROCEDURE", data_type: null, schema: "public" },
    ],
    version: 1,
  };
}

function complete(source: string, engine: DatabaseEngine = "postgres", cache = makeCache()) {
  const { model, position } = modelAt(source);
  return provideSqlCompletions({ monaco: fakeMonaco, cache, engine }, model, position).suggestions;
}

const labels = (items: monacoNs.languages.CompletionItem[], kind?: string) =>
  items.filter((s) => !kind || s.kind === (kind as unknown)).map((s) => s.label as string);

describe("quoteIdentIfNeeded", () => {
  it("quotes only when needed, per engine", () => {
    expect(quoteIdentIfNeeded("postgres", "users")).toBe("users");
    expect(quoteIdentIfNeeded("postgres", "Users")).toBe('"Users"');
    expect(quoteIdentIfNeeded("postgres", 'a"b')).toBe('"a""b"');
    expect(quoteIdentIfNeeded("postgres", "select")).toBe('"select"');
    expect(quoteIdentIfNeeded("mssql", "Users")).toBe("Users");
    expect(quoteIdentIfNeeded("mssql", "my col]")).toBe("[my col]]]");
    expect(quoteIdentIfNeeded("mysql", "a`b")).toBe("`a``b`");
    expect(quoteIdentIfNeeded("mysql", "1abc")).toBe("`1abc`");
  });
});

describe("provideSqlCompletions", () => {
  it("suggests columns of tables used in the statement first", () => {
    const items = complete("select | from users");
    const cols = items.filter((s) => s.kind === ("Field" as unknown));
    expect(cols.map((s) => s.label)).toEqual(["id", "name", "email"]);
    expect(cols.every((s) => (s.sortText ?? "").startsWith("0"))).toBe(true);
    // W SELECT nie ma tabel
    expect(labels(items, "Class")).toEqual([]);
  });

  it("completes columns after an alias", () => {
    const items = complete("select u.| from users u");
    expect(labels(items)).toEqual(["id", "name", "email"]);
  });

  it("completes columns after a qualified table name", () => {
    expect(labels(complete("select sales.Invoice.| from x"))).toEqual(["no"]);
    expect(labels(complete("select orders.| from orders"))).toEqual(["id", "user_id", "total"]);
  });

  it("completes tables and routines after a schema name", () => {
    const items = complete("select * from public.|");
    expect(labels(items, "Class").sort()).toEqual(["orders", "users"]);
    expect(labels(items, "Function")).toEqual(["calc"]);
    expect(labels(items, "Method")).toEqual(["refresh"]);
    expect(items.find((s) => s.label === "calc")?.insertText).toBe("calc($0)");
  });

  it("suggests qualified tables and schemas after FROM", () => {
    const items = complete("select * from |");
    expect(labels(items, "Class").sort()).toEqual(["public.orders", "public.users", "sales.Invoice"]);
    expect(items.find((s) => s.label === "sales.Invoice")?.insertText).toBe('sales."Invoice"');
    expect(labels(items, "Module")).toEqual(["public", "sales"]);
    expect(labels(items, "Field")).toEqual([]);
  });

  it("suggests tables after a comma in the FROM list", () => {
    expect(labels(complete("select * from users, |"), "Class")).toContain("public.orders");
  });

  it("suggests JOIN ... ON from foreign keys", () => {
    const items = complete("select * from users u join |");
    const fk = items.filter((s) => s.kind === ("Reference" as unknown));
    expect(fk.map((s) => s.insertText)).toEqual(["public.orders o ON o.user_id = u.id"]);
    expect(fk[0].detail).toBe("FK fk_orders_users");
  });

  it("follows foreign keys in the outgoing direction and avoids alias clashes", () => {
    const items = complete("select * from orders u join |");
    expect(items.filter((s) => s.kind === ("Reference" as unknown)).map((s) => s.insertText)).toEqual([
      "public.users u2 ON u2.id = u.user_id",
    ]);
  });

  it("qualifies columns that exist in several tables", () => {
    const items = complete("select | from users u join orders o on o.user_id = u.id");
    const cols = labels(items, "Field");
    expect(cols).toEqual(expect.arrayContaining(["u.id", "o.id", "name", "total"]));
    expect(cols).not.toContain("id");
    expect(items.find((s) => s.label === "u.id")?.insertText).toBe("u.id");
    expect(labels(items, "Variable")).toEqual(["u", "o"]);
  });

  it("uses only the statement under the cursor", () => {
    const cols = labels(complete("select * from orders;\nselect | from users"), "Field");
    expect(cols).toEqual(["id", "name", "email"]);
  });

  it("gives nothing inside strings and comments", () => {
    expect(complete("select 'a|b' from users")).toEqual([]);
    expect(complete("select 1 -- a|b")).toEqual([]);
  });

  it("offers snippets, functions and keywords at the start of a statement", () => {
    const items = complete("|");
    expect(labels(items, "Keyword")).toContain("SELECT");
    expect(labels(items, "Function")).toContain("calc");
    expect(items.some((s) => s.kind === ("Snippet" as unknown) && (s.sortText ?? "").startsWith("0"))).toBe(true);
  });

  it("replaces the word being typed", () => {
    const { position } = modelAt("select na|");
    const item = complete("select na| from users").find((s) => s.label === "name");
    expect(item?.range).toEqual({
      startLineNumber: position.lineNumber,
      endLineNumber: position.lineNumber,
      startColumn: position.column - 2,
      endColumn: position.column,
    });
  });

  it("quotes identifiers for SQL Server", () => {
    const cache = makeCache();
    cache.tables.set("dbo.my table", { schema: "dbo", name: "my table", columns: [col("first name", 1)] });
    cache.version++;
    const items = complete("select * from |", "mssql", cache);
    expect(items.find((s) => s.label === "dbo.my table")?.insertText).toBe("dbo.[my table]");
    const cols = complete("select | from [dbo].[my table]", "mssql", cache);
    expect(cols.find((s) => s.label === "first name")?.insertText).toBe("[first name]");
  });
});
