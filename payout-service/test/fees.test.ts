import { describe, expect, it } from "vitest";
import { inclusionFee, MAX_INCLUSION_FEE } from "../src/stellar/fees.js";

const stats = (p90: string) => ({ getFeeStats: async () => ({ sorobanInclusionFee: { p90 } }) as never });

describe("inclusionFee", () => {
  it("bids over what recent transactions paid, so a busy ledger doesn't drop it", async () => {
    expect(await inclusionFee(stats("200"))).toBe("300");
  });
  it("never bids under the minimum or over the cap", async () => {
    expect(await inclusionFee(stats("10"))).toBe("100");
    expect(await inclusionFee(stats("99999999"))).toBe(String(MAX_INCLUSION_FEE));
  });
  it("falls back to the minimum when fee stats aren't available", async () => {
    expect(await inclusionFee({})).toBe("100");
    expect(await inclusionFee({ getFeeStats: async () => Promise.reject(new Error("down")) })).toBe("100");
  });
});
