import { describe, expect, it } from "vitest";
import { formatElapsed } from "./queryProgress";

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
