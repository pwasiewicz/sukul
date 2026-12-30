import { describe, expect, it } from "vitest";
import pgSplitCases from "../../test-fixtures/pg-statement-split.json";
import type { DatabaseEngine } from "../types/database";
import {
  findParams,
  guessSourceTable,
  guessSourceTables,
  lexSql,
  mayModifyData,
  splitStatements,
  statementAt,
  substituteParams,
  type TokenType,
} from "./sqlLexer";

/** Tresc zapytan (bez separatorow). */
function split(text: string, engine: DatabaseEngine | undefined, blankLineSeparates = false): string[] {
  return splitStatements(text, engine, { blankLineSeparates }).map((s) => text.slice(s.start, s.end));
}

/** Tokeny bez bialych znakow jako [typ, tekst]. */
function tokens(text: string, engine: DatabaseEngine | undefined): [TokenType, string][] {
  return lexSql(text, engine)
    .filter((t) => t.type !== "ws")
    .map((t) => [t.type, text.slice(t.start, t.end)]);
}

describe("lexSql", () => {
  it("covers the whole text with adjacent tokens", () => {
    const text = "select a, 'x;y' -- c\n/* d */ from [t] where b = :p and c::int > 1.5e3";
    for (const engine of ["postgres", "mssql", "mysql"] as const) {
      const toks = lexSql(text, engine);
      expect(toks[0].start).toBe(0);
      expect(toks[toks.length - 1].end).toBe(text.length);
      for (let i = 1; i < toks.length; i++) expect(toks[i].start).toBe(toks[i - 1].end);
    }
  });

  it("recognizes quoted identifiers per engine", () => {
    expect(tokens('"a b"', "postgres")).toEqual([["ident", '"a b"']]);
    expect(tokens('"a b"', "mysql")).toEqual([["string", '"a b"']]);
    expect(tokens("`a b`", "mysql")).toEqual([["ident", "`a b`"]]);
    expect(tokens("[a ]]b]", "mssql")).toEqual([["ident", "[a ]]b]"]]);
    // W PG [ to zwykly operator (tablice)
    expect(tokens("[a]", "postgres")[0]).toEqual(["op", "["]);
  });

  it("handles string prefixes and escapes", () => {
    expect(tokens("N'zażółć'", "mssql")).toEqual([["string", "N'zażółć'"]]);
    expect(tokens("'it''s'", "postgres")).toEqual([["string", "'it''s'"]]);
    // E'' w PG: backslash escapuje apostrof
    expect(tokens("E'a\\'b' x", "postgres")).toEqual([["string", "E'a\\'b'"], ["word", "x"]]);
    // Zwykly string w PG: backslash to zwykly znak
    expect(tokens("'a\\' x", "postgres")).toEqual([["string", "'a\\'"], ["word", "x"]]);
    // MySQL: backslash escapuje zawsze
    expect(tokens("'a\\'b' x", "mysql")).toEqual([["string", "'a\\'b'"], ["word", "x"]]);
    // Prefiks tylko na poczatku slowa: `fooN'x'` to slowo + string
    expect(tokens("fooN'x'", "mssql")).toEqual([["word", "fooN"], ["string", "'x'"]]);
  });

  it("handles comments", () => {
    expect(tokens("-- a\nb", "postgres")).toEqual([["comment", "-- a"], ["word", "b"]]);
    expect(tokens("# a\nb", "mysql")).toEqual([["comment", "# a"], ["word", "b"]]);
    expect(tokens("#tmp", "mssql")).toEqual([["word", "#tmp"]]);
    // PG zagniezdza komentarze blokowe
    expect(tokens("/* a /* b */ c */ d", "postgres")).toEqual([["comment", "/* a /* b */ c */"], ["word", "d"]]);
    expect(tokens("/* a /* b */ c", "mssql")).toEqual([["comment", "/* a /* b */"], ["word", "c"]]);
    // Niedomkniety komentarz siega do konca
    expect(tokens("/* open", "postgres")).toEqual([["comment", "/* open"]]);
  });

  it("handles PG dollar quoting and positional parameters", () => {
    expect(tokens("$$ a; 'b $$ c", "postgres")).toEqual([["string", "$$ a; 'b $$"], ["word", "c"]]);
    expect(tokens("$fn$ $$ $fn$", "postgres")).toEqual([["string", "$fn$ $$ $fn$"]]);
    expect(tokens("$1", "postgres")).toEqual([["word", "$1"]]);
  });

  it("recognizes GO only alone on its line", () => {
    expect(tokens("a\n  go 3  \nb", "mssql")).toEqual([["word", "a"], ["delim", "go 3  "], ["word", "b"]]);
    expect(tokens("select go from t", "mssql").map(([t]) => t)).not.toContain("delim");
    expect(tokens("a\nGO\nb", "postgres").map(([t]) => t)).not.toContain("delim");
  });
});

// Te same przypadki sprawdza `cargo test` dla podzialu w backendzie (`db/postgres/statements.rs`)
describe("splitStatements matches the PostgreSQL backend", () => {
  it.each(pgSplitCases)("$name", ({ sql, statements }) => {
    expect(split(sql, "postgres")).toEqual(statements);
  });
});

describe("splitStatements", () => {
  it("splits on semicolons outside strings and comments", () => {
    expect(split("select 1; select 2", "postgres")).toEqual(["select 1", "select 2"]);
    expect(split("select ';'; select 2", "postgres")).toEqual(["select ';'", "select 2"]);
    // Koniec zapytania = ostatni token kodu (komentarz przed `;` nie wchodzi)
    expect(split("select 1 /* ; */; select 2", "postgres")).toEqual(["select 1", "select 2"]);
  });

  it("keeps a leading comment with its statement and drops comment-only fragments", () => {
    expect(split("-- head;\nselect 1;\n-- tail", "postgres")).toEqual(["-- head;\nselect 1"]);
  });

  it("ignores empty statements", () => {
    expect(split(";;select 1;;", "postgres")).toEqual(["select 1"]);
    expect(split("", "postgres")).toEqual([]);
    expect(split("  \n -- only comment", "postgres")).toEqual([]);
  });

  it("reports separator positions", () => {
    const text = "select 1 ;  select 2";
    const [a, b] = splitStatements(text, "postgres", { blankLineSeparates: false });
    expect(text.slice(a.start, a.end)).toBe("select 1");
    expect(text.slice(a.start, a.sendEnd)).toBe("select 1 ;");
    expect(a.fullEnd).toBe(a.sendEnd);
    expect(b.sendEnd).toBe(b.end);
  });

  it("does not split PG function bodies", () => {
    const fn = "create function f() returns int as $$ begin return 1; end; $$ language plpgsql";
    expect(split(`${fn}; select 2`, "postgres")).toEqual([fn, "select 2"]);
    expect(split("select E'a\\';b'; select 2", "postgres")).toEqual(["select E'a\\';b'", "select 2"]);
    expect(split("select 'a\\'; select 2", "postgres")).toEqual(["select 'a\\'", "select 2"]);
  });

  it("does not split BEGIN..END blocks", () => {
    const proc = "create procedure p as begin select 1; select 2; end";
    expect(split(`${proc}; select 3`, "mssql")).toEqual([proc, "select 3"]);
    const nested = "begin if 1=1 begin select 1; end; select case when 1=1 then 2 end; end";
    expect(split(`${nested}; select 3`, "mssql")).toEqual([nested, "select 3"]);
  });

  it("treats transaction BEGIN as a plain statement", () => {
    expect(split("begin tran; update t set a = 1; commit", "mssql")).toEqual([
      "begin tran",
      "update t set a = 1",
      "commit",
    ]);
    expect(split("begin; select 1; commit;", "postgres")).toEqual(["begin", "select 1", "commit"]);
    expect(split("begin transaction isolation level serializable; select 1", "postgres")).toEqual([
      "begin transaction isolation level serializable",
      "select 1",
    ]);
  });

  it("does not close a block on END IF / END LOOP", () => {
    const proc = "create procedure p() begin if x then select 1; end if; while y do select 2; end while; end";
    expect(split(`${proc}; select 3`, "mysql")).toEqual([proc, "select 3"]);
  });

  it("keeps CASE..END inside one statement", () => {
    expect(split("select case when a = 1 then 'x' end from t; select 2", "postgres")).toEqual([
      "select case when a = 1 then 'x' end from t",
      "select 2",
    ]);
  });

  it("splits on GO for SQL Server", () => {
    const text = "select 1\nGO\nselect 2\ngo 5\nselect 3";
    expect(split(text, "mssql")).toEqual(["select 1", "select 2", "select 3"]);
    const [first] = splitStatements(text, "mssql", { blankLineSeparates: false });
    expect(first.sendEnd).toBe(first.end); // GO nie jest wysylane
  });

  it("supports MySQL DELIMITER", () => {
    const text = [
      "DELIMITER //",
      "create procedure p() begin select 1; end//",
      "DELIMITER ;",
      "select 2;",
    ].join("\n");
    expect(split(text, "mysql")).toEqual(["create procedure p() begin select 1; end", "select 2"]);
  });

  it("optionally splits on blank lines, but not inside parentheses or blocks", () => {
    const text = "select 1\n\nselect 2";
    expect(split(text, "postgres", true)).toEqual(["select 1", "select 2"]);
    expect(split(text, "postgres", false)).toEqual([text]);
    expect(split("select (\n\n1)", "postgres", true)).toEqual(["select (\n\n1)"]);
    expect(split("begin\nselect 1;\n\nselect 2;\nend", "mssql", true)).toEqual(["begin\nselect 1;\n\nselect 2;\nend"]);
    // Linia z samymi spacjami tez jest pusta
    expect(split("select 1\n  \t\nselect 2", "postgres", true)).toEqual(["select 1", "select 2"]);
  });
});

describe("statementAt", () => {
  const text = "  select 1;\n\nselect 2;\n";
  const statements = splitStatements(text, "postgres", { blankLineSeparates: false });
  const at = (offset: number) => {
    const s = statementAt(statements, offset);
    return s && text.slice(s.start, s.end);
  };

  it("returns the statement containing the cursor", () => {
    expect(at(text.indexOf("1"))).toBe("select 1");
    expect(at(text.indexOf("2"))).toBe("select 2");
  });

  it("returns the previous statement when the cursor is between statements", () => {
    expect(at(text.indexOf(";") + 1)).toBe("select 1");
    expect(at(text.length)).toBe("select 2");
  });

  it("returns the first statement when the cursor is before it", () => {
    expect(at(0)).toBe("select 1");
  });

  it("returns null without statements", () => {
    expect(statementAt([], 0)).toBeNull();
  });
});

describe("params", () => {
  const params = (text: string, engine: DatabaseEngine = "postgres") => findParams(text, lexSql(text, engine));

  it("finds :name parameters in order of first use", () => {
    expect(params("select * from t where a = :id and b = :name or c = :id")).toEqual(["id", "name"]);
  });

  it("ignores casts, assignments, strings, comments and slices", () => {
    expect(params("select a::int, ':no', \"x:y\" -- :c\n, :yes")).toEqual(["yes"]);
    expect(params("set @a := 1", "mysql")).toEqual([]);
    expect(params("select arr[1:2], a:b")).toEqual([]);
    expect(params("select [a:b]", "mssql")).toEqual([]);
  });

  it("substitutes only known parameters", () => {
    const text = "select :a, :b, :a, ':a'";
    expect(substituteParams(text, lexSql(text, "postgres"), { a: "1" })).toBe("select 1, :b, 1, ':a'");
    expect(substituteParams(text, lexSql(text, "postgres"), {})).toBe(text);
  });
});

describe("guessSourceTable", () => {
  it("returns the single source table as written", () => {
    expect(guessSourceTable("select * from users", "postgres")).toBe("users");
    expect(guessSourceTable("SELECT a FROM dbo.users u WHERE x = 1", "mssql")).toBe("dbo.users");
    expect(guessSourceTable("select * from [dbo].[my table] as t", "mssql")).toBe("[dbo].[my table]");
    expect(guessSourceTable('select * from "Sch"."T" order by 1', "postgres")).toBe('"Sch"."T"');
    expect(guessSourceTable("with c as (select 1 from x) select * from c", "postgres")).toBe("c");
    expect(guessSourceTable("select (select max(id) from x) from t", "postgres")).toBe("t");
  });

  it("returns null when the source is not a single table", () => {
    expect(guessSourceTable("select * from a join b on a.id = b.id", "postgres")).toBeNull();
    expect(guessSourceTable("select * from a, b", "postgres")).toBeNull();
    expect(guessSourceTable("select * from a x, b y", "postgres")).toBeNull();
    expect(guessSourceTable("select * from generate_series(1, 3)", "postgres")).toBeNull();
    expect(guessSourceTable("select * from (select 1) s", "postgres")).toBeNull();
    expect(guessSourceTable("select 1 from a union select 1 from b", "postgres")).toBeNull();
    expect(guessSourceTable("update t set a = 1", "postgres")).toBeNull();
    expect(guessSourceTable("select 1", "postgres")).toBeNull();
  });

  it("matches statements to result sets", () => {
    expect(guessSourceTables("select * from a; select * from b", "postgres", 2)).toEqual(["a", "b"]);
    expect(guessSourceTables("select * from a", "postgres", 1)).toEqual(["a"]);
    expect(guessSourceTables("select * from a; select * from b", "postgres", 3)).toEqual([null, null, null]);
  });
});

describe("mayModifyData", () => {
  it.each([
    "SELECT * FROM t",
    "-- delete\nselect 'drop table x', [update] from t",
    "(select 1) union (select 2)",
    "WITH c AS (SELECT 1 AS a) SELECT * FROM c",
    "DECLARE @update int = 1; SELECT @update",
  ])("read only: %s", (sql) => expect(mayModifyData(sql, "mssql")).toBe(false));

  it.each([
    "delete from t",
    "SELECT 1; DELETE FROM t",
    "WITH c AS (SELECT 1 AS a) UPDATE c SET a = 2",
    "SELECT * INTO #x FROM t",
    "sp_rename 'a', 'b'",
    "EXEC dbo.p",
  ])("modifies: %s", (sql) => expect(mayModifyData(sql, "mssql")).toBe(true));
});
