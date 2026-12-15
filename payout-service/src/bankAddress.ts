import { randomBytes } from "node:crypto";
import { Account, MuxedAccount, StrKey } from "@stellar/stellar-sdk";

// A bank account's Stellar address is the payout account plus a muxed ID
// (SEP-23 "M..." address). Wallets, exchanges and the agent's smart account
// can all send to it, and the ID tells us which bank account to pay.
//
// IDs are random 63-bit numbers, not a counter, so one owner's bank
// addresses don't reveal how many accounts exist or let anyone enumerate
// them.

export function newMuxedId(): string {
  const id = randomBytes(8).readBigUInt64BE() & 0x7fff_ffff_ffff_ffffn;
  return (id === 0n ? 1n : id).toString();
}

export function bankAddress(payoutAccount: string, muxedId: string): string {
  return new MuxedAccount(new Account(payoutAccount, "0"), muxedId).accountId();
}

// The payout account and ID behind an M... address, or null if it isn't one.
export function parseBankAddress(address: string): { payoutAccount: string; muxedId: string } | null {
  if (!StrKey.isValidMed25519PublicKey(address)) return null;
  const muxed = MuxedAccount.fromAddress(address, "0");
  return { payoutAccount: muxed.baseAccount().accountId(), muxedId: muxed.id() };
}
