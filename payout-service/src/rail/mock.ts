import { randomUUID } from "node:crypto";
import type { Bank, BankDetails, NairaPayoutResult, PayoutRail } from "./types.js";

// MODE=mock: the whole on-chain flow is real (testnet), only the bank side
// is simulated. Every result says "mock" so nobody mistakes it for a real
// payout. When COWRYPAY_API_URL is set, the bank list is Nomba's real list
// from CowryPay's public endpoint.

const FALLBACK_BANKS: Bank[] = [
  { code: "058", name: "Guaranty Trust Bank (mock list)" },
  { code: "044", name: "Access Bank (mock list)" },
  { code: "057", name: "Zenith Bank (mock list)" },
  { code: "50515", name: "Moniepoint MFB (mock list)" },
];

// A naira rate for display only.
const MOCK_RATE_NGN_PER_USD = 1_550;

export function createMockRail(options: { cowrypayApiUrl?: string } = {}): PayoutRail {
  return {
    kind: "mock",

    async listBanks() {
      if (!options.cowrypayApiUrl) return FALLBACK_BANKS;
      const res = await fetch(`${options.cowrypayApiUrl}/offramp/institutions/NGN?provider=nomba`);
      if (!res.ok) return FALLBACK_BANKS;
      const body = (await res.json()) as { institutions: Bank[] };
      return body.institutions.map(({ code, name }) => ({ code, name }));
    },

    async verifyAccount(_bankCode, accountNumber) {
      if (!/^\d{10}$/.test(accountNumber)) throw new Error("Account numbers are 10 digits.");
      return `MOCK ACCOUNT ${accountNumber.slice(-4)}`;
    },

    async depositTarget() {
      return null;
    },

    async waitForBalance() {},

    async nairaRate() {
      return MOCK_RATE_NGN_PER_USD;
    },

    async payNaira(_token, amount: string, _bank: BankDetails): Promise<NairaPayoutResult> {
      return {
        sendId: `mock-${randomUUID()}`,
        state: "MOCK_COMPLETE",
        nairaAmount: (Number(amount) * MOCK_RATE_NGN_PER_USD).toFixed(2),
        message: "Mock payout: no real naira moved.",
      };
    },
  };
}
