import { describe, expect, it, vi } from "vitest";
import { emitDatabaseRenamed, onDatabaseRenamed, type DatabaseRenamed } from "./databaseEvents";

const event: DatabaseRenamed = { connectionId: "c1", workspaceId: "w1", from: "old", to: "new" };

describe("databaseEvents", () => {
  it("delivers to subscribers until unsubscribed", () => {
    const listener = vi.fn();
    const off = onDatabaseRenamed(listener);
    emitDatabaseRenamed(event);
    off();
    emitDatabaseRenamed(event);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(event);
  });

  it("a failing listener does not stop the others", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const after = vi.fn();
    const offA = onDatabaseRenamed(() => {
      throw new Error("boom");
    });
    const offB = onDatabaseRenamed(after);
    emitDatabaseRenamed(event);
    offA();
    offB();
    spy.mockRestore();
    expect(after).toHaveBeenCalledOnce();
  });
});
