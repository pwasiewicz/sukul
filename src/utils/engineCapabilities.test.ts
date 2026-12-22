import { describe, expect, it } from "vitest";
import { canRenameDatabase } from "./engineCapabilities";

describe("canRenameDatabase", () => {
  it("allows PostgreSQL and SQL Server only", () => {
    expect(canRenameDatabase("postgres")).toBe(true);
    expect(canRenameDatabase("mssql")).toBe(true);
    expect(canRenameDatabase("mysql")).toBe(false);
    expect(canRenameDatabase(undefined)).toBe(false);
  });
});
