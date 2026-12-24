import { beforeEach, describe, expect, it } from "vitest";
import type { ServerSession } from "../types/database";
import {
  analyzeBlocking,
  countByScope,
  filterSessions,
  formatAge,
  formatCount,
  loadActivityPrefs,
  oneLine,
  reuseUnchanged,
  saveActivityPrefs,
  sessionKey,
  sessionQueryScript,
  sortSessions,
} from "./activity";

function session(id: number, patch: Partial<ServerSession> = {}): ServerSession {
  return {
    id,
    stamp: `t${id}`,
    origin: "other",
    state: "idle",
    state_label: "idle",
    user: "app",
    database: "shop",
    client: "10.0.0.5:5000",
    application: "api",
    wait: null,
    blocked_by: [],
    query: "SELECT 1",
    query_truncated: false,
    state_ms: 1000,
    transaction_ms: null,
    connected_ms: 60_000,
    cpu_ms: null,
    reads: null,
    writes: null,
    ...patch,
  };
}

describe("analyzeBlocking", () => {
  it("finds the head of a chain and counts everyone below it", () => {
    // 1 blokuje 2, 2 blokuje 3 i 4
    const info = analyzeBlocking([
      session(1, { state: "idle_in_transaction" }),
      session(2, { state: "active", blocked_by: [1] }),
      session(3, { state: "active", blocked_by: [2] }),
      session(4, { state: "active", blocked_by: [2] }),
    ]);
    expect(info.get(1)).toEqual({ blocks: [2], blockedTotal: 3, head: true });
    expect(info.get(2)).toEqual({ blocks: [3, 4], blockedTotal: 2, head: false });
    expect(info.has(3)).toBe(false);
  });

  it("survives a deadlock cycle without a head", () => {
    const info = analyzeBlocking([session(1, { blocked_by: [2] }), session(2, { blocked_by: [1] })]);
    expect(info.get(1)).toEqual({ blocks: [2], blockedTotal: 1, head: false });
    expect(info.get(2)?.head).toBe(false);
  });

  it("treats a blocker outside the list as not waiting", () => {
    // Blokujacy niewidoczny (brak uprawnien) — czekajacy nie robi z siebie poczatku lancucha
    const info = analyzeBlocking([session(5, { blocked_by: [9] }), session(6, { blocked_by: [5] })]);
    expect(info.get(9)?.head).toBe(true);
    expect(info.get(5)?.head).toBe(false);
  });
});

describe("filterSessions", () => {
  const list = [
    session(1, { state: "active", query: "UPDATE orders SET x = 1" }),
    session(2, { state: "idle_in_transaction", transaction_ms: 5000 }),
    session(3, { state: "background", application: "autovacuum launcher", query: null }),
    session(4, { state: "idle", user: "report" }),
    session(5, { state: "active", blocked_by: [2] }),
  ];
  const blocking = analyzeBlocking(list);

  it("hides background sessions unless asked", () => {
    expect(filterSessions(list, { scope: "all", text: "", showSystem: false }, blocking).map((s) => s.id)).toEqual([
      1, 2, 4, 5,
    ]);
    expect(filterSessions(list, { scope: "all", text: "", showSystem: true }, blocking)).toHaveLength(5);
  });

  it("filters by scope", () => {
    const ids = (scope: "active" | "transaction" | "blocking") =>
      filterSessions(list, { scope, text: "", showSystem: false }, blocking).map((s) => s.id);
    expect(ids("active")).toEqual([1, 5]);
    expect(ids("transaction")).toEqual([2]);
    expect(ids("blocking")).toEqual([2, 5]);
  });

  it("matches every search term anywhere", () => {
    const f = (text: string) => filterSessions(list, { scope: "all", text, showSystem: false }, blocking).map((s) => s.id);
    expect(f("orders update")).toEqual([1]);
    expect(f("REPORT")).toEqual([4]);
    expect(f("4")).toContain(4);
  });

  it("counts per scope", () => {
    expect(countByScope(list, false, blocking)).toEqual({ all: 4, active: 2, transaction: 1, blocking: 2 });
  });
});

describe("sortSessions", () => {
  it("puts blocking chains first, then active by duration", () => {
    const list = [
      session(1, { state: "idle", state_ms: 99_000 }),
      session(2, { state: "active", state_ms: 100 }),
      session(3, { state: "active", state_ms: 9000 }),
      session(4, { state: "idle_in_transaction", state_ms: 1 }),
      session(5, { state: "active", blocked_by: [4], state_ms: 50 }),
    ];
    const sorted = sortSessions(list, { key: "priority", desc: false }, analyzeBlocking(list));
    expect(sorted.map((s) => s.id)).toEqual([4, 5, 3, 2, 1]);
  });

  it("sorts columns with empty values last in both directions", () => {
    const list = [session(1, { cpu_ms: null }), session(2, { cpu_ms: 5 }), session(3, { cpu_ms: 50 })];
    const b = analyzeBlocking(list);
    expect(sortSessions(list, { key: "cpu_ms", desc: true }, b).map((s) => s.id)).toEqual([3, 2, 1]);
    expect(sortSessions(list, { key: "cpu_ms", desc: false }, b).map((s) => s.id)).toEqual([2, 3, 1]);
  });
});

describe("formatting", () => {
  it("formats durations", () => {
    expect(formatAge(null)).toBe("");
    expect(formatAge(850)).toBe("850 ms");
    expect(formatAge(1234)).toBe("1.2 s");
    expect(formatAge(42_000)).toBe("42 s");
    expect(formatAge(245_000)).toBe("4m 05s");
    expect(formatAge(2 * 3600_000 + 14 * 60_000)).toBe("2h 14m");
    expect(formatAge(3 * 86_400_000 + 4 * 3600_000)).toBe("3d 4h");
  });

  it("formats counts", () => {
    expect(formatCount(1234)).toBe("1,234");
    expect(formatCount(12_345)).toBe("12.3K");
    expect(formatCount(3_000_000)).toBe("3M");
  });

  it("flattens queries", () => {
    expect(oneLine("SELECT *\n  FROM t\twhere 1=1")).toBe("SELECT * FROM t where 1=1");
    expect(oneLine("x".repeat(10), 4)).toBe("xxxx…");
    // Dlugi tekst: przyciety przed splaszczeniem, z wielokropkiem
    const long = `SELECT ${"a, ".repeat(100_000)}1`;
    const line = oneLine(long, 50);
    expect(line).toHaveLength(51);
    expect(line.endsWith("…")).toBe(true);
    // Biale znaki na koncu przycietego fragmentu nie gubia wielokropka
    expect(oneLine(`x${" ".repeat(100)}y`, 10)).toBe("x…");
  });

  it("keys sessions by id and stamp", () => {
    expect(sessionKey({ id: 5, stamp: "" })).toBe("5|");
    expect(sessionKey(session(5))).not.toBe(sessionKey(session(5, { stamp: "later" })));
  });
});

describe("reuseUnchanged", () => {
  it("keeps objects of unchanged sessions", () => {
    const prev = [session(1), session(2, { blocked_by: [1] }), session(3)];
    const next = [session(1), session(2, { blocked_by: [1] }), session(3, { state_ms: 5000 }), session(4)];
    const out = reuseUnchanged(prev, next);
    expect(out[0]).toBe(prev[0]);
    expect(out[1]).toBe(prev[1]);
    expect(out[2]).toBe(next[2]);
    expect(out[3]).toBe(next[3]);
  });

  it("does not reuse a session whose id now belongs to a new connection", () => {
    const prev = [session(1)];
    const next = [session(1, { stamp: "other" })];
    expect(reuseUnchanged(prev, next)[0]).toBe(next[0]);
  });

  it("notices changed blockers", () => {
    const prev = [session(2, { blocked_by: [1] })];
    const next = [session(2, { blocked_by: [3] })];
    expect(reuseUnchanged(prev, next)[0]).toBe(next[0]);
  });
});

describe("sessionQueryScript", () => {
  const at = new Date(2026, 0, 2, 3, 4, 5);

  it("adds a header with the origin", () => {
    const script = sessionQueryScript(session(7), { text: "DELETE FROM t", truncated: false, production: false, capturedAt: at });
    expect(script.split("\n")[0]).toBe("-- Session 7 · app · shop · api");
    expect(script.endsWith("\n\nDELETE FROM t")).toBe(true);
    expect(script).not.toContain("incomplete");
  });

  it("comments the query out on production", () => {
    const script = sessionQueryScript(session(7), {
      text: "DELETE FROM t\r\nWHERE id = 1",
      truncated: true,
      production: true,
      capturedAt: at,
    });
    expect(script).toContain("-- NOTE: the query text is incomplete");
    expect(script).toContain("PRODUCTION");
    expect(script.endsWith("-- DELETE FROM t\n-- WHERE id = 1")).toBe(true);
    // Zadna linia tresci nie wykona sie od F5
    const body = script.split("\n\n")[1];
    expect(body.split("\n").every((l) => l.startsWith("--"))).toBe(true);
  });
});

describe("prefs", () => {
  beforeEach(() => localStorage.clear());

  it("round-trips and rejects unknown intervals", () => {
    expect(loadActivityPrefs()).toEqual({ intervalMs: 5000, showSystem: false });
    saveActivityPrefs({ intervalMs: 2000, showSystem: true });
    expect(loadActivityPrefs()).toEqual({ intervalMs: 2000, showSystem: true });
    localStorage.setItem("sukul-activity-prefs", JSON.stringify({ intervalMs: 7 }));
    expect(loadActivityPrefs().intervalMs).toBe(5000);
  });
});
