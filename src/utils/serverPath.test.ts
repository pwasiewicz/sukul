import { describe, expect, it } from "vitest";
import {
  baseName,
  dirName,
  extension,
  formatBytes,
  joinPath,
  normalizePath,
  parentPath,
  pathSegments,
  samePath,
} from "./serverPath";

const WIN = "\\";

describe("normalizePath", () => {
  it("normalizes Windows paths", () => {
    expect(normalizePath(" c:/Data//backup\\ ", WIN)).toBe("C:\\Data\\backup");
    expect(normalizePath("C:", WIN)).toBe("C:\\");
    expect(normalizePath("//srv/share/dir/", WIN)).toBe("\\\\srv\\share\\dir");
  });

  it("normalizes Linux paths", () => {
    expect(normalizePath("/var//opt/mssql/", "/")).toBe("/var/opt/mssql");
    expect(normalizePath("", "/")).toBe("");
  });
});

describe("parentPath", () => {
  it("walks up to the root and stops there", () => {
    expect(parentPath("C:\\a\\b", WIN)).toBe("C:\\a");
    expect(parentPath("C:\\a", WIN)).toBe("C:\\");
    expect(parentPath("C:\\", WIN)).toBeNull();
    expect(parentPath("\\\\srv\\share\\dir", WIN)).toBe("\\\\srv\\share\\");
    expect(parentPath("\\\\srv\\share\\", WIN)).toBeNull();
    expect(parentPath("/var/opt", "/")).toBe("/var");
    expect(parentPath("/var", "/")).toBe("/");
    expect(parentPath("/", "/")).toBeNull();
  });
});

describe("joinPath", () => {
  it("adds a separator only when needed", () => {
    expect(joinPath("C:\\", "x.bak", WIN)).toBe("C:\\x.bak");
    expect(joinPath("C:\\dir", "x.bak", WIN)).toBe("C:\\dir\\x.bak");
    expect(joinPath("/var", "x", "/")).toBe("/var/x");
    expect(joinPath("", "x", "/")).toBe("x");
  });
});

describe("pathSegments", () => {
  it("splits drive paths", () => {
    expect(pathSegments("C:\\a\\b", WIN)).toEqual([
      { label: "C:", path: "C:\\" },
      { label: "a", path: "C:\\a" },
      { label: "b", path: "C:\\a\\b" },
    ]);
  });

  it("splits Linux and UNC paths", () => {
    expect(pathSegments("/var/opt", "/")).toEqual([
      { label: "/", path: "/" },
      { label: "var", path: "/var" },
      { label: "opt", path: "/var/opt" },
    ]);
    expect(pathSegments("\\\\srv\\share\\dir", WIN)).toEqual([
      { label: "\\\\srv\\share", path: "\\\\srv\\share\\" },
      { label: "dir", path: "\\\\srv\\share\\dir" },
    ]);
  });
});

describe("file names", () => {
  it("works with either separator", () => {
    expect(baseName("C:\\x\\db.bak")).toBe("db.bak");
    expect(baseName("/x/db.bak")).toBe("db.bak");
    expect(baseName("db.bak")).toBe("db.bak");
    expect(dirName("C:\\x\\db.bak")).toBe("C:\\x");
    expect(dirName("db.bak")).toBe("");
  });

  it("extracts lowercase extensions", () => {
    expect(extension("DB.BAK")).toBe(".bak");
    expect(extension("a.tar.gz")).toBe(".gz");
    expect(extension(".hidden")).toBe("");
    expect(extension("noext")).toBe("");
  });
});

describe("samePath", () => {
  it("is case-insensitive only on Windows", () => {
    expect(samePath("C:\\Data", "c:/data/", WIN)).toBe(true);
    expect(samePath("/Data", "/data", "/")).toBe(false);
    expect(samePath("/data/", "/data", "/")).toBe(true);
  });
});

describe("formatBytes", () => {
  it("formats sizes", () => {
    expect(formatBytes(null)).toBe("");
    expect(formatBytes(Number.NaN)).toBe("");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(150 * 1024)).toBe("150 KB");
    expect(formatBytes(3.25 * 1024 ** 3)).toBe("3.3 GB");
    expect(formatBytes(1024 ** 5)).toBe("1024 TB");
  });
});
