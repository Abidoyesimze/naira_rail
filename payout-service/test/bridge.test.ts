import { describe, expect, it } from "vitest";
import { RegistrationError } from "../src/bankAccounts.js";
import { bankAddress } from "../src/bankAddress.js";
import { listBridgeDestinations, registerBridgeDestination } from "../src/bridgeDestinations.js";
import { getPayout, listPayoutsForOwner, markInFlightForReview, processPayout, recordTransfer, type PayoutDeps } from "../src/payouts.js";
import { burnableUnits, evmToBytes32, FORWARD_HOOK, maxFee, type Burner, type Iris } from "../src/stellar/cctp.js";
import type { IncomingTransfer } from "../src/stellar/transferEvents.js";
import { fakeForwarder, makeDeps, OWNER, PAYOUT, STRANGER } from "./helpers.js";

const EVM = "0x" + "ab".repeat(20);
const FEES = { minimumFeeBps: 0, forwardMed: 524_800n, forwardHigh: 526_940n };

function bridgeDeps(options: { burn?: Burner["burn"]; message?: Iris["message"]; overrides?: Partial<PayoutDeps> } = {}) {
  const burns: { amount: bigint; domain: number; evmAddress: string; maxFee: bigint }[] = [];
  const forwarder = fakeForwarder();
  const deps = makeDeps({
    forwarder,
    bridge: {
      burner: {
        async burn(amount, domain, evmAddress, fee) {
          burns.push({ amount, domain, evmAddress, maxFee: fee });
          return options.burn ? options.burn(amount, domain, evmAddress, fee) : "burn-tx";
        },
      },
      iris: { fees: async () => FEES, message: options.message ?? (async () => null) },
    },
    ...options.overrides,
  });
  return { deps, burns, forwarder };
}

const register = (deps: PayoutDeps, chain = "Base", evmAddress = EVM) => registerBridgeDestination(deps, { owner: OWNER, chain, evmAddress });

function transfer(muxedId: string, overrides: Partial<IncomingTransfer> = {}): IncomingTransfer {
  return { eventId: "evt-1", txHash: "tx-1", ledger: 10, from: OWNER, to: PAYOUT, token: "USDC", amount: "20.0000017", muxedId, ...overrides };
}

describe("CCTP helpers", () => {
  it("rounds to CCTP's 6 decimals and pads EVM addresses", () => {
    expect(burnableUnits("20.0000017")).toBe(200_000_010n);
    expect(burnableUnits("5")).toBe(50_000_000n);
    expect(evmToBytes32(EVM).toString("hex")).toBe("00".repeat(12) + "ab".repeat(20));
    expect(FORWARD_HOOK.toString("hex")).toBe("636374702d666f7277617264" + "00".repeat(20));
  });

  it("caps the fee at Circle's high estimate plus the protocol fee", () => {
    expect(maxFee(100n * 10_000_000n, FEES)).toBe(526_940n);
    expect(maxFee(100n * 10_000_000n, { ...FEES, minimumFeeBps: 1.3 })).toBe(526_940n + 130_000n);
  });
});

describe("bridge addresses", () => {
  it("registers one address per (chain, address) for a wallet, as an M-address on the payout account", () => {
    const { deps } = bridgeDeps();
    const a = register(deps);
    expect(register(deps, "Base", EVM.toUpperCase().replace("0X", "0x")).id).toBe(a.id);
    expect(register(deps, "Arbitrum").id).not.toBe(a.id);
    expect(a).toMatchObject({ chain: "Base", domain: 6, evmAddress: EVM });
    expect(bankAddress(PAYOUT, a.id)).toMatch(/^M/);
    expect(listBridgeDestinations(deps.db, OWNER)).toHaveLength(2);
  });

  it("refuses unknown chains, bad or zero addresses, and wallets not made here", () => {
    const { deps } = bridgeDeps();
    expect(() => register(deps, "Solana")).toThrow(RegistrationError);
    expect(() => register(deps, "Base", "0x1234")).toThrow(/0x followed by 40 hex/);
    expect(() => register(deps, "Base", "0x" + "0".repeat(40))).toThrow(/zero address/);
    expect(() => registerBridgeDestination({ ...deps, isRegistered: () => false }, { owner: OWNER, chain: "Base", evmAddress: EVM })).toThrow(
      /wasn't created through NairaRail/,
    );
  });
});

describe("bridge flow", () => {
  it("burns USDC at a bridge address to the registered address, then records the mint", async () => {
    let minted = false;
    const { deps, burns, forwarder } = bridgeDeps({
      message: async () => (minted ? { status: "complete", forwardState: "CONFIRMED", forwardTxHash: "0xmint" } : { status: "pending_confirmations", forwardState: null, forwardTxHash: null }),
    });
    const destination = register(deps);
    recordTransfer(deps.db, transfer(destination.id));

    const burned = await processPayout(deps, "evt-1");
    expect(burns).toEqual([{ amount: 200_000_010n, domain: 6, evmAddress: EVM, maxFee: 526_940n }]);
    expect(forwarder.calls).toEqual([]); // never sent to CowryPay
    expect(burned).toMatchObject({ status: "BRIDGED", bridgeDestinationId: destination.id, forwardTxHash: "burn-tx" });

    expect(await processPayout(deps, "evt-1")).toMatchObject({ status: "BRIDGED", detail: "Circle: pending_confirmations" });
    minted = true;
    expect(await processPayout(deps, "evt-1")).toMatchObject({ status: "MINTED", mintTxHash: "0xmint" });
    expect(listPayoutsForOwner(deps.db, OWNER)).toEqual([expect.objectContaining({ status: "MINTED" })]);
  });

  it("holds a bridge from anyone but the owner, of USDT0, or too small to cover Circle's fee", async () => {
    const cases: [Partial<IncomingTransfer>, string][] = [
      [{ from: STRANGER }, "sender_not_owner"],
      [{ token: "USDT0" }, "bridge_needs_usdc"],
      [{ amount: "0.5" }, "below_minimum"],
    ];
    for (const [overrides, reason] of cases) {
      const { deps, burns } = bridgeDeps();
      recordTransfer(deps.db, transfer(register(deps).id, overrides));
      expect(await processPayout(deps, "evt-1")).toMatchObject({ status: "HELD", reason });
      expect(burns).toEqual([]);
    }
  });

  it("holds bridges when bridging is off", async () => {
    const { deps } = bridgeDeps({ overrides: { bridge: null } });
    recordTransfer(deps.db, transfer(register(deps).id));
    expect(await processPayout(deps, "evt-1")).toMatchObject({ status: "HELD", reason: "bridging_off" });
  });

  it("waits, without burning, when Circle's fee API is down", async () => {
    const { deps, burns } = bridgeDeps();
    deps.bridge!.iris.fees = async () => {
      throw new Error("503");
    };
    recordTransfer(deps.db, transfer(register(deps).id));
    expect(await processPayout(deps, "evt-1")).toMatchObject({ status: "RECEIVED" });
    expect(burns).toEqual([]);
  });

  it("sends a failed or unclear burn to review, never retrying it", async () => {
    const { deps, burns } = bridgeDeps({
      burn: async () => {
        throw new Error("timeout");
      },
    });
    recordTransfer(deps.db, transfer(register(deps).id));
    expect(await processPayout(deps, "evt-1")).toMatchObject({ status: "NEEDS_REVIEW", detail: expect.stringMatching(/CCTP burn failed/) });
    await processPayout(deps, "evt-1");
    expect(burns).toHaveLength(1);
  });

  it("marks a burn interrupted by a restart for review", () => {
    const { deps } = bridgeDeps();
    recordTransfer(deps.db, transfer(register(deps).id));
    deps.db.prepare("update payouts set status = 'BRIDGING'").run();
    expect(markInFlightForReview(deps.db)).toBe(1);
    expect(getPayout(deps.db, "evt-1")!.status).toBe("NEEDS_REVIEW");
  });
});
