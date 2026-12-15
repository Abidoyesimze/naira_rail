import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { checkBridge, MIN_BRIDGE } from "../src/bridge.js";
import { bridgeable, createIris, evmToBytes32, FORWARD_HOOK, quote } from "../src/cctp.js";
import { matchBridgeRule, spentInDay, spentInWindow, toDirectDestination, type RawRule } from "../src/chain.js";
import { BRIDGE_GUARD_POLICY, CCTP_TOKEN_MESSENGER_MINTER, ED25519_VERIFIER, tokenContract } from "../src/constants.js";
import { runTool } from "../src/tools.js";
import {
  AGENT,
  ARB_ADDRESS,
  BANK,
  BASE_ADDRESS,
  BRIDGE_DEST,
  bridgeReq,
  bridgeRuleFixture,
  bridgerWith,
  fakeApi,
  fakeChain,
  fakeIris,
  FEES,
  payerWith,
  refuse,
  rule,
  UNIT,
  WALLET,
} from "./helpers.js";

const approved = () => rule({ recipients: [BANK.address, BRIDGE_DEST.address] });
const state = (overrides = {}) => ({
  bridgeRule: null,
  destinations: [BRIDGE_DEST],
  usdcRule: approved(),
  balance: 500n * UNIT,
  quote: quote(20n * UNIT, FEES),
  recentRepeat: null,
  ...overrides,
});

describe("CCTP fees", () => {
  it("rounds amounts down to CCTP's 6 decimals", () => {
    expect(bridgeable(12_345_678n)).toBe(12_345_670n);
    expect(bridgeable(20n * UNIT)).toBe(20n * UNIT);
  });

  it("expects Circle's typical fee and caps at its high estimate plus the protocol fee", () => {
    expect(quote(20n * UNIT, FEES)).toEqual({ amount: 20n * UNIT, expectedFee: FEES.forwardMed, maxFee: FEES.forwardHigh });
    expect(quote(100n * UNIT, { ...FEES, minimumFeeBps: 1.3 }).maxFee - FEES.forwardHigh).toBe(130_000n);
  });

  it("reads Circle's fee API in Stellar units", async () => {
    const body = [
      { finalityThreshold: 1000, minimumFee: 0, forwardFee: { low: 1, med: 2, high: 3 } },
      { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 52382, med: 52480, high: 52694 } },
    ];
    const urls: string[] = [];
    const iris = createIris("https://iris.test", (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify(body));
    }) as typeof fetch);
    expect(await iris.fees(6)).toEqual({ minimumFeeBps: 0, forwardMed: 524_800n, forwardHigh: 526_940n });
    expect(urls[0]).toBe("https://iris.test/v2/burn/USDC/fees/27/6?forward=true");
  });
});

describe("checkBridge (before anything is signed)", () => {
  it("allows an approved bridge address within limit and balance", () => {
    expect(checkBridge(bridgeReq(), state())).toBeNull();
  });

  it("refuses an address the owner never added", () => {
    expect(checkBridge(bridgeReq(), state({ destinations: [] }))).toMatch(/isn't one of the owner's bridge destinations/);
  });

  it("refuses one the owner added but didn't approve for the agent", () => {
    expect(checkBridge(bridgeReq(), state({ usdcRule: rule() }))).toMatch(/isn't approved for the agent/);
  });

  it("refuses without a USDC rule", () => {
    expect(checkBridge(bridgeReq(), state({ usdcRule: undefined }))).toMatch(/isn't turned on for USDC/);
  });

  it("refuses tiny amounts, amounts the fee would eat, over the limit and over the balance", () => {
    expect(checkBridge(bridgeReq(), state({ quote: quote(MIN_BRIDGE - 10n, FEES) }))).toMatch(/under 1 USDC/);
    const pricey = { ...FEES, forwardHigh: 30n * UNIT };
    expect(checkBridge(bridgeReq(), state({ quote: quote(20n * UNIT, pricey) }))).toMatch(/would take all of it/);
    const spent = rule({ recipients: [BRIDGE_DEST.address], limit: 100n * UNIT, spent: 90n * UNIT });
    expect(checkBridge(bridgeReq(), state({ usdcRule: spent }))).toMatch(/10 of 100 left/);
    expect(checkBridge(bridgeReq(), state({ balance: 5n * UNIT }))).toMatch(/only has 5 USDC/);
  });

  it("refuses a repeat unless the owner confirmed it", () => {
    const recentRepeat = { createdAt: "2026-12-10T10:00:00Z" };
    expect(checkBridge(bridgeReq(), state({ recentRepeat }))).toMatch(/was sent at/);
    expect(checkBridge(bridgeReq({ confirmRepeat: true }), state({ recentRepeat }))).toBeNull();
  });
});

describe("createBridger", () => {
  it("signs exactly one USDC transfer to the bridge address and relays it", async () => {
    const { bridger, relayed, simulated } = bridgerWith();
    const result = await bridger.bridge(bridgeReq({ amount: 20n * UNIT + 7n }));
    expect(result).toMatchObject({ status: "CONFIRMED", amount: "20", chain: "Base", address: BASE_ADDRESS, expectedReceive: "19.94752" });

    const func = simulated[0]!;
    if (func.type !== "hostFunctionTypeInvokeContract") throw new Error("not a contract call");
    const call = func.invokeContract;
    expect(Address.fromScAddress(call.contractAddress).toString()).toBe(tokenContract("USDC"));
    expect(call.functionName.toString()).toBe("transfer");
    const [from, to, amount] = call.args.map((a: xdr.ScVal) => scValToNative(a));
    expect(from).toBe(WALLET);
    expect(to).toBe(BRIDGE_DEST.address);
    expect(amount).toBe(20n * UNIT); // dust rounded off before sending

    const signed = xdr.SorobanAuthorizationEntry.fromXDR(relayed[0]!.auth[0]!, "base64");
    expect(signed.rootInvocation.subInvocations).toHaveLength(0);
  });

  it("matches the 0x address case-insensitively", async () => {
    const { bridger } = bridgerWith();
    expect(await bridger.bridge(bridgeReq({ address: BASE_ADDRESS.toUpperCase().replace("0X", "0x") }))).toMatchObject({ status: "CONFIRMED" });
  });

  it("refuses before signing when a check fails", async () => {
    const { bridger, relayed, simulated } = bridgerWith();
    expect(await bridger.bridge(bridgeReq({ chain: "Arbitrum" }))).toEqual({ refused: expect.stringMatching(/isn't one of the owner's/) });
    expect(simulated).toHaveLength(0);
    expect(relayed).toHaveLength(0);
  });

  it("refuses to sign for wallet code it doesn't know", async () => {
    const { bridger, relayed } = bridgerWith({ chain: { wasmHash: async () => "00".repeat(32) } });
    expect(await bridger.bridge(bridgeReq())).toEqual({ refused: expect.stringMatching(/doesn't know how to sign/) });
    expect(relayed).toHaveLength(0);
  });

  it("refuses the same bridge twice in a row unless confirmed, but not after a failed one", async () => {
    const { bridger } = bridgerWith();
    await bridger.bridge(bridgeReq());
    expect(await bridger.bridge(bridgeReq())).toEqual({ refused: expect.stringMatching(/was sent at/) });
    expect(await bridger.bridge(bridgeReq({ confirmRepeat: true }))).toMatchObject({ status: "CONFIRMED" });

    const failing = bridgerWith({ api: { relay: refuse("simulation failed") } });
    expect(await failing.bridger.bridge(bridgeReq())).toMatchObject({ status: "FAILED" });
    expect(await failing.bridger.bridge(bridgeReq())).toMatchObject({ status: "FAILED" });
  });

  it("quotes without signing, ignoring a recent repeat", async () => {
    const { bridger, relayed } = bridgerWith();
    await bridger.bridge(bridgeReq());
    const q = await bridger.quote(bridgeReq());
    expect(q.refused).toBeNull();
    expect(relayed).toHaveLength(1);
  });
});

describe("bridge tools", () => {
  function ctx(api = {}) {
    const recipients = [BANK.address, BRIDGE_DEST.address];
    const { bridger } = bridgerWith({ api });
    return {
      wallet: WALLET,
      chain: fakeChain({ agentRules: async () => [rule({ recipients })] }).chain,
      api: fakeApi(api).api,
      payer: payerWith().payer,
      bridger,
      iris: fakeIris({ message: async () => ({ status: "complete", forwardState: "CONFIRMED", forwardTxHash: "0xarb" }) }),
    };
  }

  it("get_bridge_options lists the owner's addresses and which the agent may use", async () => {
    const out = JSON.parse((await runTool(ctx(), "get_bridge_options", {})).content);
    expect(out).toMatchObject({
      destinations: [{ chain: "Base", address: BASE_ADDRESS, route: "bridge_address" }],
      usdc_balance: "500",
      bridge_address_usdc_left_today: "100",
      direct: null,
    });
  });

  it("rejects a malformed address before anything else", async () => {
    const out = await runTool(ctx(), "bridge_usdc", { chain: "Base", address: "0x12", amount: "5", reason: "x", confirm_repeat: false });
    expect(out).toMatchObject({ isError: true, content: expect.stringMatching(/0x \+ 40 hex/) });
  });

  it("quote_bridge gives the fee and what arrives", async () => {
    const out = JSON.parse((await runTool(ctx(), "quote_bridge", { chain: "Base", address: BASE_ADDRESS, amount: "20" })).content);
    expect(out).toEqual({ route: "address", amount: "20", expected_fee: "0.05248", max_fee: "0.052694", expected_receive: "19.94752", allowed: true, refused: null });
  });

  it("bridge_usdc reports the result, and list_bridges follows the burn and mint", async () => {
    const hash = "ab".repeat(32);
    const c = ctx({
      payouts: async () => [
        {
          eventId: "e",
          txHash: hash,
          bankAccountId: null,
          bridgeDestinationId: BRIDGE_DEST.id,
          token: "USDC",
          amount: "20",
          status: "MINTED",
          reason: null,
          nairaAmount: null,
          forwardTxHash: "burn",
          mintTxHash: "0xmint",
          detail: null,
          createdAt: "",
        },
      ],
    });
    const sent = await runTool(c, "bridge_usdc", { chain: "Base", address: BASE_ADDRESS, amount: "20", reason: "x", confirm_repeat: false });
    expect(sent.isError).toBe(false);
    expect(sent.payment).toMatchObject({ status: "CONFIRMED" });
    const list = JSON.parse((await runTool(c, "list_bridges", {})).content);
    expect(list[0]).toMatchObject({ amount: "20 USDC", route: "address", mint: { status: "MINTED", destination_tx: "0xmint" } });
  });
});

// ---------- direct route: the agent burns, the bridge guard checks ----------

describe("reading the direct bridge rule", () => {
  const key = Buffer.from(AGENT.rawPublicKey());
  const raw = (overrides: Partial<RawRule> = {}): RawRule => ({
    id: 2,
    name: "agent:bridge",
    context_type: ["CallContract", CCTP_TOKEN_MESSENGER_MINTER],
    signers: [["External", ED25519_VERIFIER, new Uint8Array(key)]],
    policies: [BRIDGE_GUARD_POLICY],
    valid_until: null,
    ...overrides,
  });

  it("accepts the rule the app makes, and nothing looser", () => {
    expect(matchBridgeRule(raw(), key, 1000)).toBe(true);
    expect(matchBridgeRule(raw({ policies: [] }), key, 1000)).toBe(false);
    expect(matchBridgeRule(raw({ context_type: ["CallContract", tokenContract("USDC")] }), key, 1000)).toBe(false);
    expect(matchBridgeRule(raw({ signers: [["External", ED25519_VERIFIER, new Uint8Array(32)]] }), key, 1000)).toBe(false);
    expect(matchBridgeRule(raw({ valid_until: 999 }), key, 1000)).toBe(false);
  });

  it("decodes stored destinations and the rolling day's burns", () => {
    expect(toDirectDestination({ domain: 6, recipient: evmToBytes32(BASE_ADDRESS) })).toEqual({ domain: 6, chain: "Base", address: BASE_ADDRESS });
    expect(spentInDay([{ ledger: 100, amount: 5n }, { ledger: 1000, amount: 7n }], 100 + 17_280)).toBe(7n);
  });
});

describe("direct route", () => {
  const direct = (overrides = {}) =>
    state({ bridgeRule: bridgeRuleFixture(), destinations: [], ...overrides });
  const arb = (o = {}) => bridgeReq({ chain: "Arbitrum", address: ARB_ADDRESS, ...o });

  it("is used when the owner's bridge rule lists the address, and checks the guard's limits", () => {
    expect(checkBridge(arb(), direct())).toBeNull();
    expect(checkBridge(arb(), direct({ bridgeRule: bridgeRuleFixture({ spent: 90n * UNIT }) }))).toMatch(/10 of 100 USDC left/);
    expect(checkBridge(arb(), direct({ bridgeRule: bridgeRuleFixture({ allowance: 0n }) }))).toMatch(/run out/);
    expect(checkBridge(arb(), direct({ bridgeRule: bridgeRuleFixture({ allowance: 5n * UNIT }) }))).toMatch(/only 5 more USDC/);
    expect(checkBridge(arb(), direct({ quote: quote(2n * UNIT, FEES) }))).toMatch(/over the owner's 2% fee cap/);
    expect(checkBridge(arb(), direct({ bridgeRule: bridgeRuleFixture({ burnToken: tokenContract("USDT0") }) }))).toMatch(/isn't for USDC/);
  });

  it("signs one forwarded burn under the bridge rule, and nothing else", async () => {
    const { bridger, relayed, simulated } = bridgerWith({ chain: { bridgeRule: async () => bridgeRuleFixture() } });
    const result = await bridger.bridge(arb({ amount: 20n * UNIT + 3n }));
    expect(result).toMatchObject({ route: "direct", status: "CONFIRMED", amount: "20", chain: "Arbitrum", address: ARB_ADDRESS });

    const func = simulated[0]!;
    if (func.type !== "hostFunctionTypeInvokeContract") throw new Error("not a contract call");
    const call = func.invokeContract;
    expect(Address.fromScAddress(call.contractAddress).toString()).toBe(CCTP_TOKEN_MESSENGER_MINTER);
    expect(call.functionName.toString()).toBe("deposit_for_burn_with_hook");
    const [caller, amount, domain, recipient, token, destinationCaller, maxFee, finality, hook] = call.args.map((a: xdr.ScVal) => scValToNative(a));
    expect(caller).toBe(WALLET);
    expect(amount).toBe(20n * UNIT);
    expect(domain).toBe(3);
    expect(Buffer.from(recipient).equals(evmToBytes32(ARB_ADDRESS))).toBe(true);
    expect(token).toBe(tokenContract("USDC"));
    expect(Buffer.from(destinationCaller).equals(Buffer.alloc(32))).toBe(true);
    expect(maxFee).toBe(FEES.forwardHigh);
    expect(finality).toBe(2000);
    expect(Buffer.from(hook).equals(FORWARD_HOOK)).toBe(true);
    expect(relayed).toHaveLength(1);
  });

  it("falls back to the bridge address for one the rule doesn't list", async () => {
    const { bridger, simulated } = bridgerWith({ chain: { bridgeRule: async () => bridgeRuleFixture() } });
    expect(await bridger.bridge(bridgeReq())).toMatchObject({ route: "address", status: "CONFIRMED" });
    const func = simulated[0]!;
    if (func.type !== "hostFunctionTypeInvokeContract") throw new Error("not a contract call");
    expect(func.invokeContract.functionName.toString()).toBe("transfer");
  });

  it("list_bridges follows a direct burn through Circle", async () => {
    const recipients = [BANK.address, BRIDGE_DEST.address];
    const chain = { bridgeRule: async () => bridgeRuleFixture(), agentRules: async () => [rule({ recipients })] };
    const { bridger } = bridgerWith({ chain });
    const ctx = {
      wallet: WALLET,
      chain: fakeChain(chain).chain,
      api: fakeApi().api,
      payer: payerWith().payer,
      bridger,
      iris: fakeIris({ message: async () => ({ status: "complete", forwardState: "CONFIRMED", forwardTxHash: "0xarb" }) }),
    };
    await runTool(ctx, "bridge_usdc", { chain: "Arbitrum", address: ARB_ADDRESS, amount: "20", reason: "x", confirm_repeat: false });
    const list = JSON.parse((await runTool(ctx, "list_bridges", {})).content);
    expect(list[0]).toMatchObject({ route: "direct", mint: { status: "MINTED", destination_tx: "0xarb" } });
    const options = JSON.parse((await runTool(ctx, "get_bridge_options", {})).content);
    expect(options.destinations).toEqual([
      { chain: "Arbitrum", address: ARB_ADDRESS, route: "direct" },
      { chain: "Base", address: BASE_ADDRESS, route: "bridge_address" },
    ]);
    expect(options.direct).toMatchObject({ left_today: "100", fee_cap_percent: 2, cctp_allowance_left: "500" });
  });
});

describe("spentInWindow (spending-limit v0.8 has no getter for it)", () => {
  it("totals only the history entries still inside the rolling period", () => {
    const data = {
      period_ledgers: 17_280,
      spending_history: [
        { amount: 5n, ledger_sequence: 100 },
        { amount: 7n, ledger_sequence: 1_000 },
      ],
    };
    expect(spentInWindow(data, 1_000)).toBe(12n);
    expect(spentInWindow(data, 100 + 17_280)).toBe(7n);
    expect(spentInWindow(data, 1_000 + 17_280)).toBe(0n);
    expect(spentInWindow({ period_ledgers: 17_280, spending_history: [] }, 5)).toBe(0n);
  });
});
