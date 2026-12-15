import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import { openDb } from "../src/db.js";
import type { PayoutDeps } from "../src/payouts.js";
import type { BankDetails, NairaPayoutResult, PayoutRail } from "../src/rail/types.js";
import type { Forwarder } from "../src/stellar/forward.js";
import type { TokenSymbol } from "../src/tokens.js";

export const PAYOUT = Keypair.random().publicKey();
export const OWNER = StrKey.encodeContract(randomBytes(32));
export const STRANGER = StrKey.encodeContract(randomBytes(32));

export const GTBANK = { code: "058", name: "Guaranty Trust Bank" };

/** A rail that records calls, with switchable failures. */
export function fakeRail(overrides: Partial<PayoutRail> = {}) {
  const calls = { forwardedTo: [] as string[], paid: [] as { token: TokenSymbol; amount: string; bank: BankDetails }[] };
  const rail: PayoutRail = {
    kind: "cowrypay",
    listBanks: async () => [GTBANK],
    verifyAccount: async () => "TOLU ADEYEMI",
    depositTarget: async () => ({ address: "GCOWRYPAYDEPOSIT", memo: "4242" }),
    waitForBalance: async () => {},
    nairaRate: async () => 1550,
    payNaira: async (token, amount, bank): Promise<NairaPayoutResult> => {
      calls.paid.push({ token, amount, bank });
      return { sendId: "send-1", state: "PAYOUT_INITIATED", nairaAmount: "15500.00", message: "Sent" };
    },
    ...overrides,
  };
  return { rail, calls };
}

export function fakeForwarder(impl?: Forwarder["forward"]): Forwarder & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    forward: async (token, amount, target) => {
      calls.push(`${amount} ${token}->${target.address}#${target.memo}`);
      return impl ? impl(token, amount, target) : "forward-tx-hash";
    },
  };
}

export function makeDeps(overrides: Partial<PayoutDeps> = {}): PayoutDeps {
  return {
    db: openDb(":memory:"),
    rail: fakeRail().rail,
    forwarder: fakeForwarder(),
    isRegistered: () => true,
    minPayoutUsd: 1,
    creditTimeoutMs: 1_000,
    bridge: null,
    ...overrides,
  };
}
