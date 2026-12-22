import { describe, expect, it } from "vitest";
import type { PgDumpTool } from "../types/database";
import {
  backupFileName,
  isCompatible,
  localDir,
  majorLabel,
  pickTool,
  serverMajorNum,
  withFormatExtension,
} from "./pgDump";

const tool = (path: string, major: number): PgDumpTool => ({ path, version: `${major}.1`, major_num: major * 10_000 });

describe("versions", () => {
  it("normalizes server versions to majors", () => {
    expect(serverMajorNum(160002)).toBe(160000);
    expect(serverMajorNum(90624)).toBe(90600);
    expect(majorLabel(160000)).toBe("16");
    expect(majorLabel(90600)).toBe("9.6");
  });

  it("requires pg_dump at least as new as the server", () => {
    expect(isCompatible(tool("a", 16), 160004)).toBe(true);
    expect(isCompatible(tool("a", 16), 90624)).toBe(true);
    expect(isCompatible(tool("a", 15), 160004)).toBe(false);
  });

  it("prefers the remembered tool only when it is compatible", () => {
    const tools = [tool("/new", 17), tool("/old", 14)];
    expect(pickTool(tools, 140010, "/old")?.path).toBe("/old");
    expect(pickTool(tools, 160000, "/old")?.path).toBe("/new");
    expect(pickTool(tools, 160000, "/gone")?.path).toBe("/new");
    expect(pickTool([], 160000)).toBeNull();
  });
});

describe("file names", () => {
  it("builds a timestamped, filesystem-safe name", () => {
    const d = new Date(2026, 11, 2, 9, 5, 7);
    expect(backupFileName("sales", "custom", d)).toBe("sales_20261202_090507.dump");
    expect(backupFileName('a/b:c*"d', "plain", d)).toBe("a_b_c__d_20261202_090507.sql");
    expect(backupFileName("..", "tar", d)).toBe("database_20261202_090507.tar");
  });

  it("swaps only known extensions", () => {
    expect(withFormatExtension("/x/db.dump", "plain")).toBe("/x/db.sql");
    expect(withFormatExtension("C:\\b\\db.SQL", "tar")).toBe("C:\\b\\db.tar");
    expect(withFormatExtension("/x/db.bak", "plain")).toBe("/x/db.bak");
  });

  it("takes the directory of local paths", () => {
    expect(localDir("/home/u/db.dump")).toBe("/home/u");
    expect(localDir("C:\\Backups\\db.dump")).toBe("C:\\Backups");
    expect(localDir("/db.dump")).toBe("/");
    expect(localDir("db.dump")).toBe("");
  });
});
