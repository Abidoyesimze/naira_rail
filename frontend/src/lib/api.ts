import { API_URL } from "../config";

// The payout service's HTTP API.

export interface Bank {
  code: string;
  name: string;
}

export interface BankAccount {
  id: string;
  /** M… address: the payout account plus this account's muxed ID. */
  address: string;
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
  createdAt: string;
}

export type BridgeChain = "Base" | "Arbitrum" | "Ethereum";

/** A bridge address: USDC sent to `address` is minted to `evmAddress` on `chain`. */
export interface BridgeDestination {
  id: string;
  /** M… address: the payout account plus this destination's muxed ID. */
  address: string;
  chain: BridgeChain;
  evmAddress: string;
  createdAt: string;
}

export type PayoutStatus =
  | "RECEIVED"
  | "HELD"
  | "FORWARDING"
  | "FORWARDED"
  | "SENDING"
  | "SENT"
  | "FAILED"
  | "BRIDGING"
  | "BRIDGED"
  | "MINTED"
  | "NEEDS_REVIEW";

export interface Payout {
  eventId: string;
  txHash: string;
  sender: string;
  bankAccountId: string | null;
  bridgeDestinationId: string | null;
  token: "USDC" | "USDT0";
  amount: string;
  status: PayoutStatus;
  reason: string | null;
  nairaAmount: string | null;
  /** A bridge's burn on Stellar. */
  forwardTxHash: string | null;
  /** A bridge's mint on the destination chain. */
  mintTxHash: string | null;
  detail: string | null;
  createdAt: string;
}

export interface Health {
  mode: "mock" | "live";
  network: string;
  payoutAccount: string;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return body;
}

export const api = {
  health: () => request<Health>("/health"),
  banks: () => request<{ banks: Bank[] }>("/banks").then((r) => r.banks),
  bankAccounts: (owner: string) =>
    request<{ bankAccounts: BankAccount[] }>(`/bank-accounts?owner=${owner}`).then((r) => r.bankAccounts),
  registerBankAccount: (owner: string, bankCode: string, accountNumber: string) =>
    request<{ bankAccount: BankAccount }>("/bank-accounts", {
      method: "POST",
      body: JSON.stringify({ owner, bankCode, accountNumber }),
    }).then((r) => r.bankAccount),
  bridgeDestinations: (owner: string) =>
    request<{ bridgeDestinations: BridgeDestination[] }>(`/bridge-destinations?owner=${owner}`).then((r) => r.bridgeDestinations),
  registerBridgeDestination: (owner: string, chain: BridgeChain, evmAddress: string) =>
    request<{ bridgeDestination: BridgeDestination }>("/bridge-destinations", {
      method: "POST",
      body: JSON.stringify({ owner, chain, evmAddress }),
    }).then((r) => r.bridgeDestination),
  payouts: (owner: string) => request<{ payouts: Payout[] }>(`/payouts?owner=${owner}`).then((r) => r.payouts),
  agent: () => request<{ publicKey: string | null }>("/agent"),
};
