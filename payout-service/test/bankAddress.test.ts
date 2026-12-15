import { describe, expect, it } from "vitest";
import { bankAddress, newMuxedId, parseBankAddress } from "../src/bankAddress.js";
import { PAYOUT } from "./helpers.js";

describe("bank addresses", () => {
  it("are the payout account plus the muxed ID, and parse back", () => {
    const address = bankAddress(PAYOUT, "1001");
    expect(address).toMatch(/^M/);
    expect(parseBankAddress(address)).toEqual({ payoutAccount: PAYOUT, muxedId: "1001" });
  });

  it("differ per bank account on the same payout account", () => {
    expect(bankAddress(PAYOUT, "1001")).not.toBe(bankAddress(PAYOUT, "1002"));
  });

  it("rejects anything that isn't an M... address", () => {
    expect(parseBankAddress(PAYOUT)).toBeNull();
    expect(parseBankAddress("not an address")).toBeNull();
  });

  it("muxed IDs are random, non-zero and fit in 63 bits", () => {
    const ids = new Set(Array.from({ length: 200 }, newMuxedId));
    expect(ids.size).toBe(200);
    for (const id of ids) {
      expect(BigInt(id)).toBeGreaterThan(0n);
      expect(BigInt(id)).toBeLessThan(2n ** 63n);
    }
  });
});
