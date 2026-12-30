import { describe, expect, it } from "vitest";
import { databaseChildren, schemaChildren, serverChildren } from "./dbNodes";

const server = { connectionId: "c", workspaceId: "w", engine: "postgres" as const };

describe("tree nodes", () => {
  it("lists databases and puts Security last", () => {
    const nodes = serverChildren(server, ["a", "b"]);
    expect(nodes.map((n) => n.id)).toEqual(["db-w-a", "db-w-b", "sec-w"]);
    expect(nodes[0].meta).toMatchObject({ connectionId: "c", workspaceId: "w", database: "a" });
  });

  it("adds database Security only for SQL Server", () => {
    expect(databaseChildren({ ...server, database: "a" }, ["public"]).map((n) => n.id)).toEqual(["schema-w-a-public"]);
    expect(databaseChildren({ ...server, engine: "mssql", database: "a" }, ["dbo"]).map((n) => n.id)).toEqual([
      "schema-w-a-dbo",
      "sec-w-a",
    ]);
  });

  it("groups schema objects and keeps ids of overloads unique", () => {
    const nodes = schemaChildren(
      { ...server, database: "a", schema: "s" },
      [
        { name: "t", table_type: "BASE TABLE" },
        { name: "v", table_type: "VIEW" },
      ],
      [
        { name: "f", routine_type: "FUNCTION", data_type: "int" },
        { name: "f", routine_type: "FUNCTION", data_type: null },
        { name: "p", routine_type: "PROCEDURE", data_type: null },
      ]
    );
    expect(nodes.map((n) => n.name)).toEqual(["Tables (1)", "Views (1)", "Functions (2)", "Procedures (1)"]);
    expect(nodes.map((n) => n.children!.map((c) => c.id))).toEqual([
      ["table-w-a-s-t"],
      ["view-w-a-s-v"],
      ["routine-w-a-s-f-f0", "routine-w-a-s-f-f1"],
      ["routine-w-a-s-p-p0"],
    ]);
    expect(nodes[2].children!.map((c) => c.name)).toEqual(["f -> int", "f"]);
  });
});
