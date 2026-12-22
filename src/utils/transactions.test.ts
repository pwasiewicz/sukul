import { describe, expect, it } from "vitest";
import type { EditorTab } from "../types/database";
import { closeTabChoice, endTxFeedback, openTx, tabsWithOpenTx, txDropPrompt } from "./transactions";

function tab(id: string, workspaceId: string, tx?: EditorTab["tx"]): EditorTab {
  return { id, workspaceId, title: `Tab ${id}`, tx } as EditorTab;
}

const conns = new Map([
  ["ws1", "rt1"],
  ["ws2", "rt2"],
]);

describe("openTx", () => {
  it("returns the status only on the connection it was read on", () => {
    expect(openTx(tab("a", "ws1", { status: "active", connectionId: "rt1" }), conns)).toBe("active");
    expect(openTx(tab("a", "ws1", { status: "failed", connectionId: "rt1" }), conns)).toBe("failed");
    // Po ponownym polaczeniu (nowy runtime id) sesji juz nie ma
    expect(openTx(tab("a", "ws1", { status: "active", connectionId: "old" }), conns)).toBeNull();
    expect(openTx(tab("a", "ws3", { status: "active", connectionId: "rt3" }), conns)).toBeNull();
  });

  it("ignores idle and missing state", () => {
    expect(openTx(tab("a", "ws1", { status: "idle", connectionId: "rt1" }), conns)).toBeNull();
    expect(openTx(tab("a", "ws1"), conns)).toBeNull();
  });
});

describe("tabsWithOpenTx", () => {
  const tabs = [
    tab("a", "ws1", { status: "active", connectionId: "rt1" }),
    tab("b", "ws2", { status: "failed", connectionId: "rt2" }),
    tab("c", "ws2"),
  ];

  it("filters by workspace ids", () => {
    expect(tabsWithOpenTx(tabs, conns).map((t) => t.id)).toEqual(["a", "b"]);
    expect(tabsWithOpenTx(tabs, conns, new Set(["ws2"])).map((t) => t.id)).toEqual(["b"]);
  });
});

describe("txDropPrompt", () => {
  it("uses singular and plural", () => {
    expect(txDropPrompt([tab("a", "ws1")], "Exiting")).toBe(
      "This tab has an open transaction:\n• Tab a\n\nExiting rolls it back."
    );
    expect(txDropPrompt([tab("a", "ws1"), tab("b", "ws1")], "Disconnecting")).toContain(
      "2 tabs have open transactions"
    );
  });
});

describe("closeTabChoice", () => {
  it("accepts button keys and labels", () => {
    expect(closeTabChoice("Yes")).toBe("commit");
    expect(closeTabChoice("Commit")).toBe("commit");
    expect(closeTabChoice("No")).toBe("rollback");
    expect(closeTabChoice("Roll back")).toBe("rollback");
    expect(closeTabChoice("Cancel")).toBe("cancel");
    expect(closeTabChoice("")).toBe("cancel");
  });
});

describe("endTxFeedback", () => {
  it("does not report a commit that did not happen", () => {
    const fb = endTxFeedback(true, { outcome: "no_transaction", status: "idle" });
    expect(fb.kind).toBe("warning");
    expect(fb.text).toMatch(/Nothing was committed/);
  });

  it("reports success only for done", () => {
    expect(endTxFeedback(true, { outcome: "done", status: "idle" })).toEqual({
      kind: "success",
      text: "Transaction committed",
    });
    expect(endTxFeedback(false, { outcome: "no_transaction", status: "idle" }).kind).toBe("info");
  });

  it("describes the state after a failed commit", () => {
    const fb = endTxFeedback(true, { outcome: "failed", status: "idle" }, "deferred FK");
    expect(fb).toEqual({ kind: "error", text: "Commit failed — the transaction was rolled back: deferred FK" });
    expect(endTxFeedback(true, { outcome: "refused", status: "failed" }, "aborted").text).toBe(
      "Commit refused: aborted"
    );
  });
});
