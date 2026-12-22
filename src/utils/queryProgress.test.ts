import { describe, expect, it, vi } from "vitest";

type Handler = (e: { payload: { query_id: string; run_id: number; rows: number } }) => void;
const handlers: Handler[] = [];
vi.mock("@tauri-apps/api/event", () => ({
  listen: (_name: string, fn: Handler) => {
    handlers.push(fn);
    return Promise.resolve(() => {});
  },
}));

const { formatElapsed, getQueryProgress, isQueryRunning, trackQueryProgress } = await import("./queryProgress");

/** Promise rozwiazywany recznie — zapytanie "trwa", dopoki test go nie zakonczy. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function emit(query_id: string, run_id: number, rows: number) {
  for (const h of handlers) h({ payload: { query_id, run_id, rows } });
}

describe("trackQueryProgress", () => {
  it("marks the tab as running until its own run finishes", async () => {
    const q = deferred<string>();
    const done = trackQueryProgress("tab-a", () => q.promise);
    expect(isQueryRunning("tab-a")).toBe(true);
    q.resolve("ok");
    await expect(done).resolves.toBe("ok");
    expect(isQueryRunning("tab-a")).toBe(false);
  });

  it("an older run neither clears the newer entry nor feeds its row count", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    let firstId = 0;
    let secondId = 0;
    const a = trackQueryProgress("tab-b", (id) => ((firstId = id), first.promise));
    const b = trackQueryProgress("tab-b", (id) => ((secondId = id), second.promise));
    expect(secondId).toBeGreaterThan(firstId);

    emit("tab-b", firstId, 500);
    expect(getQueryProgress("tab-b")?.rows).toBe(0);
    emit("tab-b", secondId, 7);
    expect(getQueryProgress("tab-b")?.rows).toBe(7);
    first.resolve();
    await a;
    expect(isQueryRunning("tab-b")).toBe(true);

    second.resolve();
    await b;
    expect(isQueryRunning("tab-b")).toBe(false);
  });
});

describe("formatElapsed", () => {
  it("shows tenths of a second under a minute", () => {
    expect(formatElapsed(0)).toBe("0.0 s");
    expect(formatElapsed(449)).toBe("0.4 s");
    expect(formatElapsed(59_999)).toBe("59.9 s");
  });

  it("switches to m:ss and h:mm:ss", () => {
    expect(formatElapsed(60_000)).toBe("1:00");
    expect(formatElapsed(65_400)).toBe("1:05");
    expect(formatElapsed(3_723_000)).toBe("1:02:03");
  });

  it("clamps negative values", () => {
    expect(formatElapsed(-5)).toBe("0.0 s");
  });
});
