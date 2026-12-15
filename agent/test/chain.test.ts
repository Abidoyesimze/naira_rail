import { describe, expect, it } from "vitest";
import { StrKey } from "@stellar/stellar-sdk";
import { matchAgentRule, type RawRule } from "../src/chain.js";
import { ED25519_VERIFIER, RECIPIENT_GUARD_POLICY, SPENDING_LIMIT_POLICY, tokenContract } from "../src/constants.js";
import { AGENT } from "./helpers.js";

const key = Buffer.from(StrKey.decodeEd25519PublicKey(AGENT.publicKey()));

const raw = (overrides: Partial<RawRule> = {}): RawRule => ({
  id: 3,
  name: "agent:USDC",
  context_type: ["CallContract", tokenContract("USDC")],
  signers: [["External", ED25519_VERIFIER, new Uint8Array(key)]],
  policies: [RECIPIENT_GUARD_POLICY, SPENDING_LIMIT_POLICY],
  valid_until: null,
  ...overrides,
});

describe("matchAgentRule", () => {
  it("finds this agent's rule for a token", () => {
    expect(matchAgentRule(raw(), key, 100)).toEqual({ token: "USDC", tokenContract: tokenContract("USDC") });
  });

  it("ignores the owner's rule and other agents' rules", () => {
    expect(matchAgentRule(raw({ name: "Default", context_type: ["Default"] }), key, 100)).toBeNull();
    const otherKey = new Uint8Array(32).fill(7);
    expect(matchAgentRule(raw({ signers: [["External", ED25519_VERIFIER, otherKey]] }), key, 100)).toBeNull();
  });

  it("ignores a rule whose name and contract disagree", () => {
    expect(matchAgentRule(raw({ context_type: ["CallContract", tokenContract("USDT0")] }), key, 100)).toBeNull();
  });

  it("won't use a rule missing either policy", () => {
    expect(matchAgentRule(raw({ policies: [SPENDING_LIMIT_POLICY] }), key, 100)).toBeNull();
    expect(matchAgentRule(raw({ policies: [RECIPIENT_GUARD_POLICY] }), key, 100)).toBeNull();
  });

  it("ignores an expired rule", () => {
    expect(matchAgentRule(raw({ valid_until: 99 }), key, 100)).toBeNull();
    expect(matchAgentRule(raw({ valid_until: 100 }), key, 100)).not.toBeNull();
  });
});
