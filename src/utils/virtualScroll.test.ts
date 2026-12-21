import { describe, expect, it } from "vitest";
import { MAX_SCROLL_HEIGHT, needsScaling, scaledScrollTopFor, scaledWindow } from "./virtualScroll";

const ROW = 24;
const TOTAL = 1_000_000; // 24 mln px > limit
const VIEW = 600;
const OVERSCAN = 5;

describe("needsScaling", () => {
  it("scales only above the height limit", () => {
    expect(needsScaling(1000, ROW)).toBe(false);
    expect(needsScaling(TOTAL, ROW)).toBe(true);
  });
});

describe("scaledWindow", () => {
  it("starts at the first row", () => {
    const w = scaledWindow(0, VIEW, TOTAL, ROW, OVERSCAN);
    expect(w.start).toBe(0);
    expect(w.top).toBe(0);
    expect(w.end).toBe(VIEW / ROW + OVERSCAN + 1);
    expect(w.scale).toBeGreaterThan(1);
  });

  it("reaches the last row at the bottom of the scroll range", () => {
    const w = scaledWindow(MAX_SCROLL_HEIGHT - VIEW, VIEW, TOTAL, ROW, OVERSCAN);
    expect(w.end).toBe(TOTAL);
    expect(w.bottom).toBeCloseTo(0, 3);
  });

  it("keeps the rendered block inside the fixed scroll height", () => {
    for (const scrollTop of [0, 1, 12345, 7_500_000, MAX_SCROLL_HEIGHT - VIEW]) {
      const w = scaledWindow(scrollTop, VIEW, TOTAL, ROW, OVERSCAN);
      expect(w.top + (w.end - w.start) * ROW + w.bottom).toBeCloseTo(MAX_SCROLL_HEIGHT, 3);
      // Pierwszy widoczny wiersz jest renderowany i stoi przy gornej krawedzi widoku
      expect(w.top).toBeLessThanOrEqual(scrollTop);
      expect(w.top + (w.end - w.start) * ROW).toBeGreaterThanOrEqual(scrollTop + VIEW);
    }
  });
});

describe("scaledScrollTopFor", () => {
  it("is the inverse of scaledWindow", () => {
    for (const row of [0, 10, 123_456, 500_000, TOTAL - 25]) {
      const w = scaledWindow(scaledScrollTopFor(row, VIEW, TOTAL, ROW), VIEW, TOTAL, ROW, 0);
      expect(Math.abs(w.start - row)).toBeLessThanOrEqual(1);
    }
  });
});
