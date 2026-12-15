import type { TokenSymbol } from "./constants.js";

// The payout service's HTTP API: bank accounts, bridge addresses, payouts, the naira rate, a
// read-only Stellar RPC proxy (/rpc) and the fee relayer (/relay).

export interface BankAccount {
  id: string;
  /** M... address: the payout account plus this account's muxed ID. */
  address: string;
  bankCode: string;
  bankName: string;
  /** Masked, e.g. ******1234 */
  accountNumber: string;
  accountName: string;
  createdAt: string;
}

/** A bridge address: USDC sent to `address` is minted to `evmAddress` on `chain`. */
export interface BridgeDestination {
  id: string;
  /** M... address: the payout account plus this destination's muxed ID. */
  address: string;
  chain: string;
  evmAddress: string;
  createdAt: string;
}

export interface Payout {
  eventId: string;
  txHash: string;
  bankAccountId: string | null;
  token: TokenSymbol;
  amount: string;
  status: string;
  reason: string | null;
  nairaAmount: string | null;
  bridgeDestinationId?: string | null;
  /** The bridge's burn on Stellar. */
  forwardTxHash?: string | null;
  /** The bridge's mint on the destination chain. */
  mintTxHash?: string | null;
  detail: string | null;
  createdAt: string;
}

export interface PayoutApi {
  health(): Promise<{ network: string; payoutAccount: string; mode: string }>;
  bankAccounts(owner: string): Promise<BankAccount[]>;
  payouts(owner: string): Promise<Payout[]>;
  bridgeDestinations(owner: string): Promise<BridgeDestination[]>;
  rate(token: TokenSymbol): Promise<{ ngnPerUnit: number | null; mock: boolean }>;
  relay(func: string, auth: string[]): Promise<{ hash: string }>;
}

export class PayoutApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayoutApiError";
  }
}

export function createPayoutApi(baseUrl: string, fetchImpl: typeof fetch = fetch): PayoutApi {
  async function call<T>(path: string, init?: { method: "POST"; body: unknown }): Promise<T> {
    const res = await fetchImpl(`${baseUrl}${path}`, {
      method: init?.method ?? "GET",
      headers: init ? { "content-type": "application/json" } : undefined,
      body: init ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const json = (await res.json().catch(() => ({}))) as T & { error?: string; message?: string };
    if (!res.ok) throw new PayoutApiError(json.message ?? json.error ?? `${path} failed (${res.status})`);
    return json;
  }

  return {
    health: () => call("/health"),
    bankAccounts: async (owner) =>
      (await call<{ bankAccounts: BankAccount[] }>(`/bank-accounts?owner=${encodeURIComponent(owner)}`)).bankAccounts,
    payouts: async (owner) => (await call<{ payouts: Payout[] }>(`/payouts?owner=${encodeURIComponent(owner)}`)).payouts,
    bridgeDestinations: async (owner) =>
      (await call<{ bridgeDestinations: BridgeDestination[] }>(`/bridge-destinations?owner=${encodeURIComponent(owner)}`))
        .bridgeDestinations,
    rate: (token) => call(`/rate?token=${token}`),
    async relay(func, auth) {
      const body = await call<{ success: boolean; data?: { hash: string }; message?: string }>("/relay", {
        method: "POST",
        body: { func, auth },
      });
      if (!body.success || !body.data) throw new PayoutApiError(body.message ?? "The relayer refused the transaction");
      return { hash: body.data.hash };
    },
  };
}
