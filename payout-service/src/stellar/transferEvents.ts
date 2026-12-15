import { Address, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { tokenByContract, type StellarToken, type TokenSymbol } from "../tokens.js";

// Stablecoin (USDC, USDT0) transfer events into the payout account, read
// from Stellar RPC.
//
// Since Protocol 23 (CAP-67) every token movement emits the same SEP-41
// event, whether it came from a classic payment or a contract call such as
// a smart account's `transfer`:
//
//   topics: ["transfer", from: Address, to: Address, asset: String]
//   data:   amount: i128                                   (plain recipient)
//           { amount: i128, to_muxed_id: u64 | ... }       (muxed recipient)
//
// The muxed ID tells us which bank account to pay.

export interface IncomingTransfer {
  eventId: string;
  txHash: string;
  ledger: number;
  from: string;
  to: string;
  token: TokenSymbol;
  amount: string;
  // null when the payment carried no muxed ID (or a non-numeric one).
  muxedId: string | null;
}

// Every Stellar classic asset (and so its SAC) has 7 decimals.
const DECIMALS = 7;

export function formatUnits(units: bigint): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const scale = 10n ** BigInt(DECIMALS);
  const whole = abs / scale;
  const frac = (abs % scale).toString().padStart(DECIMALS, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

export function parseTransferEvent(
  event: {
    id: string;
    txHash: string;
    ledger: number;
    contractId: string;
    topic: xdr.ScVal[];
    value: xdr.ScVal;
  },
  tokens: readonly StellarToken[],
): IncomingTransfer | null {
  // Only the token contracts we pay out from; anything else is ignored.
  const token = tokenByContract(tokens, event.contractId);
  if (!token) return null;
  if (event.topic.length < 3) return null;
  const [name, fromVal, toVal] = event.topic;
  if (scValToNative(name!) !== "transfer") return null;

  const data = scValToNative(event.value) as bigint | { amount?: bigint; to_muxed_id?: unknown };
  let amount: bigint;
  let muxedId: string | null = null;
  if (typeof data === "bigint") {
    amount = data;
  } else if (data && typeof data === "object" && typeof data.amount === "bigint") {
    amount = data.amount;
    // Only numeric (u64) muxed IDs address a bank account; text/hash memos
    // carried by other wallets are ignored.
    if (typeof data.to_muxed_id === "bigint") muxedId = data.to_muxed_id.toString();
  } else {
    return null;
  }

  return {
    eventId: event.id,
    txHash: event.txHash,
    ledger: event.ledger,
    from: Address.fromScVal(fromVal!).toString(),
    to: Address.fromScVal(toVal!).toString(),
    token: token.symbol,
    amount: formatUnits(amount),
    muxedId,
  };
}

// Topic filter: transfer events on the token contracts whose `to` is the
// payout account (any sender, any asset string).
export function payoutTransferFilter(tokens: readonly StellarToken[], payoutAccount: string): rpc.Api.EventFilter {
  return {
    type: "contract",
    contractIds: tokens.map((t) => t.contract),
    topics: [[
      xdr.ScVal.scvSymbol("transfer").toXDR("base64"),
      "*",
      new Address(payoutAccount).toScVal().toXDR("base64"),
      "*",
    ]],
  };
}
