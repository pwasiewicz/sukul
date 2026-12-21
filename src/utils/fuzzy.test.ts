import { describe, expect, it } from "vitest";
import { fuzzyMatch, fuzzyScore } from "./fuzzy";

const score = (query: string, text: string) => fuzzyScore(query, text, text.toLowerCase());

/** Kandydaci posortowani od najlepszego dopasowania. */
const rank = (query: string, texts: string[]) =>
  texts
    .map((t) => ({ t, s: score(query, t) }))
    .filter((x) => x.s !== null)
    .sort((a, b) => b.s! - a.s!)
    .map((x) => x.t);

describe("fuzzyMatch", () => {
  it("matches everything with an empty query", () => {
    expect(fuzzyMatch("", "anything")).toEqual({ score: 0, positions: [] });
  });

  it("returns null when characters are missing or out of order", () => {
    expect(fuzzyMatch("xyz", "orders")).toBeNull();
    expect(fuzzyMatch("sro", "orders")).toBeNull();
  });

  it("reports positions of a contiguous match", () => {
    expect(fuzzyMatch("der", "orders")?.positions).toEqual([2, 3, 4]);
  });

  it("prefers word starts for subsequence matches", () => {
    expect(fuzzyMatch("ol", "order_lines")?.positions).toEqual([0, 6]);
    expect(fuzzyMatch("ol", "orderLines")?.positions).toEqual([0, 5]);
    expect(fuzzyMatch("ul", "user.login")?.positions).toEqual([0, 5]);
  });

  it("agrees with fuzzyScore", () => {
    for (const [q, t] of [["ol", "Order_Lines"], ["ord", "orders"], ["x", "abc"]]) {
      expect(score(q, t)).toBe(fuzzyMatch(q, t)?.score ?? null);
    }
  });
});

describe("ranking", () => {
  it("puts an exact match first, then prefix, then word start, then the middle of a word", () => {
    expect(rank("order", ["preorders", "order_items", "orders", "order", "sales_order"])).toEqual([
      "order",
      "orders",
      "order_items",
      "sales_order",
      "preorders",
    ]);
  });

  it("ranks initials above a substring in the middle of a word", () => {
    expect(rank("ol", ["roles", "order_lines"])).toEqual(["order_lines", "roles"]);
  });

  it("prefers shorter names for the same match", () => {
    expect(rank("user", ["users_archive_2020", "users"])).toEqual(["users", "users_archive_2020"]);
  });
});
