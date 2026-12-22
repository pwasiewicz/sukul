import { describe, expect, it } from "vitest";
import type { EditorTab } from "../types/database";
import { renameTabsDatabase } from "./useTabs";

const tab = (id: string, workspaceId: string, initialDatabase?: string) =>
  ({ id, workspaceId, initialDatabase }) as EditorTab;

describe("renameTabsDatabase", () => {
  it("moves only tabs of the same connection set to the old name", () => {
    const tabs = [tab("a", "w1", "old"), tab("b", "w2", "old"), tab("c", "w1", "other"), tab("d", "w1")];
    const out = renameTabsDatabase(tabs, "w1", "old", "new");
    expect(out.map((t) => t.initialDatabase)).toEqual(["new", "old", "other", undefined]);
    expect(out[1]).toBe(tabs[1]);
  });

  it("returns the same array when nothing matches", () => {
    const tabs = [tab("a", "w1", "x")];
    expect(renameTabsDatabase(tabs, "w1", "old", "new")).toBe(tabs);
  });
});
