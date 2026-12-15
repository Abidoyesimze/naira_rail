import { describe, expect, it } from "vitest";
import { formatUnits, parseUnits } from "../src/amounts.js";

describe("amounts", () => {
  it("parses plain decimals into 7-decimal units", () => {
    expect(parseUnits("25")).toBe(250_000_000n);
    expect(parseUnits("12.5")).toBe(125_000_000n);
    expect(parseUnits("0.0000001")).toBe(1n);
  });

  it("rejects anything else", () => {
    for (const bad of ["", "-1", "0", "1e3", "1,000", "1.00000001", "abc", "1.2.3"]) expect(() => parseUnits(bad)).toThrow();
  });

  it("formats without trailing zeros", () => {
    expect(formatUnits(250_000_000n)).toBe("25");
    expect(formatUnits(125_500_000n)).toBe("12.55");
    expect(formatUnits(0n)).toBe("0");
  });
});
