import { Address, nativeToScVal, Operation, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { tokenContract } from "../src/constants.js";
import { assertAuthorizesOnly, checkPayment, MIN_PAYMENT } from "../src/payments.js";
import { authEntryFor, BANK, pay, payerWith, randomContract, refuse, rule, UNIT, WALLET } from "./helpers.js";

const state = (overrides = {}) => ({ bank: BANK, rule: rule(), balance: 500n * UNIT, recentRepeat: null, ...overrides });

describe("checkPayment (before anything is signed)", () => {
  it("allows an approved account within limit and balance", () => {
    expect(checkPayment(pay(), state())).toBeNull();
  });

  it("refuses an account that isn't the owner's", () => {
    expect(checkPayment(pay(), state({ bank: undefined }))).toMatch(/isn't registered/);
  });

  it("refuses when the agent has no rule for the token", () => {
    expect(checkPayment(pay({ token: "USDT0" }), state({ rule: undefined }))).toMatch(/isn't turned on for USDT0/);
  });

  it("refuses an account the owner didn't approve for the agent", () => {
    expect(checkPayment(pay(), state({ rule: rule({ recipients: [] }) }))).toMatch(/isn't approved/);
  });

  it("refuses over today's remaining limit", () => {
    const r = rule({ limit: 100n * UNIT, spent: 80n * UNIT });
    expect(checkPayment(pay({ amount: 21n * UNIT }), state({ rule: r }))).toMatch(/20 of 100 left/);
    expect(checkPayment(pay({ amount: 20n * UNIT }), state({ rule: r }))).toBeNull();
  });

  it("refuses more than the balance, and dust the payout service would hold", () => {
    expect(checkPayment(pay(), state({ balance: 10n * UNIT }))).toMatch(/only has 10 USDC/);
    expect(checkPayment(pay({ amount: MIN_PAYMENT - 1n }), state())).toMatch(/under 1 USDC/);
  });

  it("refuses a repeat unless the owner confirmed it", () => {
    const recentRepeat = { createdAt: "2026-12-10T10:00:00Z" };
    expect(checkPayment(pay(), state({ recentRepeat }))).toMatch(/already|was sent/);
    expect(checkPayment(pay({ confirmRepeat: true }), state({ recentRepeat }))).toBeNull();
  });
});

describe("assertAuthorizesOnly", () => {
  // The host function a transfer operation carries.
  const transfer = (amount: bigint) => {
    const op = Operation.invokeContractFunction({
      contract: tokenContract("USDC"),
      function: "transfer",
      args: [new Address(WALLET).toScVal(), new Address(BANK.address).toScVal(), nativeToScVal(amount, { type: "i128" })],
    });
    const body = xdr.Operation.fromXDR(op.toXDR()).body;
    if (body.type !== "invokeHostFunction") throw new Error("not a host function");
    return body.invokeHostFunctionOp.hostFunction;
  };

  it("accepts the exact transfer for the wallet", () => {
    const func = transfer(25n * UNIT);
    expect(() => assertAuthorizesOnly(authEntryFor(WALLET, func), WALLET, func)).not.toThrow();
  });

  it("accepts V2 address credentials, which simulation now returns", () => {
    const func = transfer(25n * UNIT);
    expect(() => assertAuthorizesOnly(authEntryFor(WALLET, func, [], true), WALLET, func)).not.toThrow();
  });

  it("rejects an entry for a different account or a different call", () => {
    const func = transfer(25n * UNIT);
    expect(() => assertAuthorizesOnly(authEntryFor(randomContract(), func), WALLET, func)).toThrow(/different account/);
    expect(() => assertAuthorizesOnly(authEntryFor(WALLET, transfer(999n * UNIT)), WALLET, func)).toThrow(/not the call/);
  });

  it("rejects an entry that also authorizes something else", () => {
    const func = transfer(25n * UNIT);
    const extra = authEntryFor(WALLET, transfer(1n)).rootInvocation;
    expect(() => assertAuthorizesOnly(authEntryFor(WALLET, func, [extra]), WALLET, func)).toThrow(/more than the call/);
  });
});

describe("payer", () => {
  it("signs one transfer, sends it through the relayer and records it", async () => {
    const { payer, relayed, db } = payerWith();
    const result = await payer.pay(pay());
    expect(result).toMatchObject({ status: "CONFIRMED", amount: "25", token: "USDC", txHash: "ab".repeat(32) });
    expect(relayed).toHaveLength(1);

    const func = xdr.HostFunction.fromXDR(relayed[0]!.func, "base64");
    expect(func.type).toBe("hostFunctionTypeInvokeContract");
    if (func.type !== "hostFunctionTypeInvokeContract") return;
    expect(Address.fromScAddress(func.invokeContract.contractAddress).toString()).toBe(tokenContract("USDC"));
    expect(func.invokeContract.functionName.toString()).toBe("transfer");

    const signed = xdr.SorobanAuthorizationEntry.fromXDR(relayed[0]!.auth[0]!, "base64");
    if (signed.credentials.type !== "sorobanCredentialsAddress") throw new Error("expected address credentials");
    expect(signed.credentials.address.signatureExpirationLedger).toBe(1060);
    expect(signed.credentials.address.signature.type).not.toBe("scvVoid");

    expect(db.prepare("select status from agent_payments").get()).toEqual({ status: "CONFIRMED" });
  });

  it("signs a V2 authorization from the simulation and relays it", async () => {
    const { payer, relayed } = payerWith({
      chain: {
        async simulate(tx) {
          const func = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func;
          return { result: { auth: [authEntryFor(WALLET, func, [], true)], retval: xdr.ScVal.scvVoid() } } as never;
        },
      },
    });
    expect(await payer.pay(pay())).toMatchObject({ status: "CONFIRMED" });
    const signed = xdr.SorobanAuthorizationEntry.fromXDR(relayed[0]!.auth[0]!, "base64");
    if (signed.credentials.type !== "sorobanCredentialsAddressV2") throw new Error("expected V2 address credentials");
    expect(signed.credentials.addressV2.signatureExpirationLedger).toBe(1060);
    expect(signed.credentials.addressV2.signature.type).not.toBe("scvVoid");
  });

  it("refuses without signing or sending when a check fails", async () => {
    const { payer, relayed, simulated } = payerWith({ chain: { agentRules: async () => [rule({ recipients: [] })] } });
    expect(await payer.pay(pay())).toMatchObject({ refused: expect.stringMatching(/isn't approved/) });
    expect(simulated).toHaveLength(0);
    expect(relayed).toHaveLength(0);
  });

  it("won't sign for wallet code it doesn't know", async () => {
    const { payer, relayed } = payerWith({ chain: { wasmHash: async () => "ff".repeat(32) } });
    expect(await payer.pay(pay())).toMatchObject({ refused: expect.stringMatching(/doesn't know how to sign/) });
    expect(relayed).toHaveLength(0);
  });

  it("refuses the same payment twice in a row until the owner confirms", async () => {
    const { payer, relayed } = payerWith();
    await payer.pay(pay());
    expect(await payer.pay(pay())).toMatchObject({ refused: expect.stringMatching(/was sent at/) });
    expect(await payer.pay(pay({ confirmRepeat: true }))).toMatchObject({ status: "CONFIRMED" });
    expect(relayed).toHaveLength(2);
  });

  it("serializes payments from one wallet", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const { payer } = payerWith({
      chain: {
        balances: async () => {
          maxInFlight = Math.max(maxInFlight, ++inFlight);
          await new Promise((r) => setTimeout(r, 5));
          inFlight--;
          return { USDC: 500n * UNIT, USDT0: 0n };
        },
      },
    });
    await Promise.all([payer.pay(pay({ amount: 2n * UNIT })), payer.pay(pay({ amount: 3n * UNIT }))]);
    expect(maxInFlight).toBe(1);
  });

  it("records a relayer refusal as FAILED, and no answer as UNKNOWN", async () => {
    const refused = payerWith({ api: { relay: refuse("Simulation failed: Error(Contract, #3245)") } });
    expect(await refused.payer.pay(pay())).toMatchObject({ status: "FAILED", error: expect.stringMatching(/3245/) });

    const silent = payerWith({
      api: {
        relay: async () => {
          throw new TypeError("fetch failed");
        },
      },
    });
    expect(await silent.payer.pay(pay())).toMatchObject({ status: "UNKNOWN" });
    // Still counted for the repeat check: it may have gone through.
    expect(await silent.payer.pay(pay())).toMatchObject({ refused: expect.stringMatching(/was sent at/) });
    expect(silent.db.prepare("select status from agent_payments").all()).toEqual([{ status: "SUBMITTING" }]);
  });

  it("reports SUBMITTED when confirmation doesn't come in time", async () => {
    const { payer } = payerWith({ chain: { transactionStatus: async () => "NOT_FOUND" } });
    expect(await payer.pay(pay())).toMatchObject({ status: "SUBMITTED" });
  });

  it("keeps the record of a failed relay out of the repeat check", async () => {
    const { payer } = payerWith({ api: { relay: refuse("nope") } });
    await payer.pay(pay());
    const again = await payer.pay(pay());
    expect("refused" in again ? again.refused : "").not.toMatch(/was sent at/);
  });
});
