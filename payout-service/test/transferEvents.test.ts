import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { formatUnits, parseTransferEvent, payoutTransferFilter } from "../src/stellar/transferEvents.js";
import { TOKENS } from "../src/tokens.js";
import { OWNER, PAYOUT } from "./helpers.js";

const MAINNET = TOKENS.mainnet;
const USDC_CONTRACT = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
const USDT0_CONTRACT = "CBSJZEIO5C7KC2SF3MKSNXXJSW5G3VTNBX4ATMKUI3B2MR4JKM4R26YF";

function event(value: xdr.ScVal, name = "transfer", contractId = USDC_CONTRACT) {
  return {
    id: "0000001-0000000001",
    txHash: "abc",
    ledger: 1,
    contractId,
    topic: [
      xdr.ScVal.scvSymbol(name),
      new Address(OWNER).toScVal(),
      new Address(PAYOUT).toScVal(),
      xdr.ScVal.scvString("USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"),
    ],
    value,
  };
}

const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
const muxedData = (amount: bigint, id: bigint) =>
  nativeToScVal({ amount, to_muxed_id: id }, { type: { amount: ["symbol", "i128"], to_muxed_id: ["symbol", "u64"] } });

describe("transfer events", () => {
  it("reads a transfer to a muxed bank address (amount + to_muxed_id)", () => {
    expect(parseTransferEvent(event(muxedData(12_5000000n, 1001n)), MAINNET)).toEqual({
      eventId: "0000001-0000000001",
      txHash: "abc",
      ledger: 1,
      from: OWNER,
      to: PAYOUT,
      token: "USDC",
      amount: "12.5",
      muxedId: "1001",
    });
  });

  it("reads a plain transfer with no bank ID", () => {
    expect(parseTransferEvent(event(i128(3_0000000n)), MAINNET)).toMatchObject({ amount: "3", muxedId: null });
  });

  it("ignores a non-numeric muxed ID (text memo from another wallet)", () => {
    const data = nativeToScVal(
      { amount: 1_0000000n, to_muxed_id: "hello" },
      { type: { amount: ["symbol", "i128"], to_muxed_id: ["symbol", "string"] } },
    );
    expect(parseTransferEvent(event(data), MAINNET)).toMatchObject({ muxedId: null });
  });

  it("ignores other event names", () => {
    expect(parseTransferEvent(event(i128(1n), "mint"), MAINNET)).toBeNull();
  });

  it("tags USDT0 transfers by their contract", () => {
    expect(parseTransferEvent(event(muxedData(5_0000000n, 7n), "transfer", USDT0_CONTRACT), MAINNET)).toMatchObject({
      token: "USDT0",
      amount: "5",
      muxedId: "7",
    });
  });

  it("ignores transfers on any other token contract", () => {
    const other = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";
    expect(parseTransferEvent(event(i128(1_0000000n), "transfer", other), MAINNET)).toBeNull();
  });

  it("USDT0 is mainnet only", () => {
    expect(TOKENS.testnet.map((t) => t.symbol)).toEqual(["USDC"]);
    expect(MAINNET.map((t) => t.symbol)).toEqual(["USDC", "USDT0"]);
  });

  it("formats 7-decimal units exactly", () => {
    expect(formatUnits(1n)).toBe("0.0000001");
    expect(formatUnits(10_000_000n)).toBe("1");
    expect(formatUnits(123_4567890n)).toBe("123.456789");
  });

  it("filters on both token contracts and `to` = payout account", () => {
    const filter = payoutTransferFilter(MAINNET, PAYOUT);
    expect(filter.contractIds).toEqual([USDC_CONTRACT, USDT0_CONTRACT]);
    const topics = filter.topics![0]!;
    expect(topics[1]).toBe("*");
    expect(xdr.ScVal.fromXDR(topics[2]!, "base64").toXDR("base64")).toBe(new Address(PAYOUT).toScVal().toXDR("base64"));
  });
});
