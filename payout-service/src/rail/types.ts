// How naira actually reaches a bank account. Live mode is CowryPay's
// off-ramp (Nomba); mock mode simulates it.

import type { TokenSymbol } from "../tokens.js";

export interface Bank {
  code: string;
  name: string;
}

export interface NairaPayoutResult {
  // CowryPay's send id (or a mock id).
  sendId: string;
  // The provider's state right after the request: the payout may still be
  // settling, which is not a failure.
  state: string;
  nairaAmount: string | null;
  message: string | null;
}

export interface BankDetails {
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
}

export interface PayoutRail {
  readonly kind: "cowrypay" | "mock";
  listBanks(): Promise<Bank[]>;
  // The account holder's name from the bank, or throws if the account
  // doesn't exist.
  verifyAccount(bankCode: string, accountNumber: string): Promise<string>;
  // Where to send stablecoins so it lands in the rail's balance (null in mock
  // mode: nothing is forwarded).
  depositTarget(): Promise<{ address: string; memo: string } | null>;
  // Waits until at least `amount` of `token` is available to pay out.
  waitForBalance(token: TokenSymbol, amount: string, timeoutMs: number): Promise<void>;
  // Naira per one unit of `token` before the rail's fee, or null when no
  // live preview is available. A preview only: the rate is locked when a
  // payout is actually sent.
  nairaRate(token: TokenSymbol): Promise<number | null>;
  // Pays `amount` of `token` worth of naira (after the rail's fee) to the account.
  payNaira(token: TokenSymbol, amount: string, bank: BankDetails): Promise<NairaPayoutResult>;
}
