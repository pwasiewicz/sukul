import { describe, expect, it } from "vitest";
import type { DumpToolChoice } from "../types/database";
import {
  backupFileName,
  enginePrefs,
  extensionFor,
  localDir,
  mergeTools,
  optionsFor,
  pickTool,
  saveEnginePrefs,
  withExtension,
} from "./backup";

const tool = (path: string, versionNum: number, level: DumpToolChoice["compat"]["level"] = "ok"): DumpToolChoice => ({
  path,
  version: String(versionNum),
  version_num: versionNum,
  flavor: "PostgreSQL",
  compat: { level, message: level === "ok" ? null : "x" },
});

describe("tool choice", () => {
  it("prefers the remembered tool unless it is incompatible", () => {
    const tools = [tool("/new", 170000), tool("/old", 140000)];
    expect(pickTool(tools, "/old")?.path).toBe("/old");
    expect(pickTool([tool("/new", 170000), tool("/old", 140000, "incompatible")], "/old")?.path).toBe("/new");
    expect(pickTool(tools, "/gone")?.path).toBe("/new");
    expect(pickTool([])).toBeNull();
  });

  it("skips tools with warnings when a clean one exists", () => {
    const tools = [tool("/maria", 110402, "warning"), tool("/mysql", 80036)];
    expect(pickTool(tools)?.path).toBe("/mysql");
    expect(pickTool([tool("/a", 1, "warning")])?.path).toBe("/a");
  });

  it("merges without duplicates, newest first", () => {
    const merged = mergeTools([tool("/a", 150000)], [tool("/b", 170000), tool("/a", 150000)]);
    expect(merged.map((t) => t.path)).toEqual(["/b", "/a"]);
  });
});

describe("options", () => {
  it("fills new fields from defaults and keeps the engine tag", () => {
    const pg = optionsFor("postgres", { format: "plain" } as never);
    expect(pg).toMatchObject({ engine: "postgres", format: "plain", no_owner: false });
    expect(extensionFor(pg)).toBe("sql");
    const my = optionsFor("mysql", { engine: "postgres", routines: false } as never);
    expect(my).toMatchObject({ engine: "mysql", routines: false, events: true });
    expect(extensionFor(my)).toBe("sql");
  });

  it("stores preferences per engine", () => {
    saveEnginePrefs("postgres", { toolPath: "/pg" });
    saveEnginePrefs("mysql", { toolPath: "/my" });
    saveEnginePrefs("postgres", { customTools: ["/x"] });
    expect(enginePrefs("postgres")).toEqual({ toolPath: "/pg", customTools: ["/x"] });
    expect(enginePrefs("mysql").toolPath).toBe("/my");
  });
});

describe("file names", () => {
  it("builds a timestamped, filesystem-safe name", () => {
    const d = new Date(2026, 11, 2, 9, 5, 7);
    expect(backupFileName("sales", "dump", d)).toBe("sales_20261202_090507.dump");
    expect(backupFileName('a/b:c*"d', "sql", d)).toBe("a_b_c__d_20261202_090507.sql");
    expect(backupFileName("..", "tar", d)).toBe("database_20261202_090507.tar");
  });

  it("swaps only known extensions", () => {
    expect(withExtension("/x/db.dump", "sql")).toBe("/x/db.sql");
    expect(withExtension("C:\\b\\db.SQL", "tar")).toBe("C:\\b\\db.tar");
    expect(withExtension("/x/db.bak", "sql")).toBe("/x/db.bak");
  });

  it("takes the directory of local paths", () => {
    expect(localDir("/home/u/db.dump")).toBe("/home/u");
    expect(localDir("C:\\Backups\\db.dump")).toBe("C:\\Backups");
    expect(localDir("/db.dump")).toBe("/");
    expect(localDir("db.dump")).toBe("");
  });
});
