import { BRIDGE_CHAINS, type BridgeChain } from "./constants.js";

// Circle CCTP V2 from Stellar (domain 27): fees, the burn's encoding, and
// Circle's attestation API (Iris). Every burn, the agent's own or the payout
// service's, asks Circle's Forwarding Service to mint on the destination
// chain, taking its fee from the minted USDC.
//
// Stellar USDC has 7 decimals and CCTP 6, so the agent sends whole
// micro-dollars (multiples of 10 Stellar units); nothing is left behind.

const CCTP_STELLAR_DOMAIN = 27;
export const FINALITY_STANDARD = 2000;

/** Circle's Forwarding Service request: "cctp-forward" padded to 32 bytes. */
export const FORWARD_HOOK = Buffer.concat([Buffer.from("cctp-forward"), Buffer.alloc(20)]);

/** An EVM address as CCTP's 32 bytes (left-padded with zeros). */
export function evmToBytes32(address: string): Buffer {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("Not an EVM address (0x followed by 40 hex digits)");
  return Buffer.concat([Buffer.alloc(12), Buffer.from(address.slice(2), "hex")]);
}

export function chainByName(name: BridgeChain) {
  return BRIDGE_CHAINS.find((c) => c.name === name)!;
}

/** Round a Stellar amount (7 decimals) down to what CCTP can carry (6). */
export function bridgeable(amount: bigint): bigint {
  return amount - (amount % 10n);
}

export interface BridgeFees {
  /** Circle's protocol fee, basis points (may be fractional). */
  minimumFeeBps: number;
  /** Forwarding fee estimates, in Stellar units (7 decimals). */
  forwardMed: bigint;
  forwardHigh: bigint;
}

export interface BridgeQuote {
  /** What leaves the wallet. */
  amount: bigint;
  /** Likely fee. */
  expectedFee: bigint;
  /** Most Circle may take (the service's burn sets this as max_fee). */
  maxFee: bigint;
}

/** Fee terms for bridging `amount` (already bridgeable). Pure. */
export function quote(amount: bigint, fees: BridgeFees): BridgeQuote {
  // Circle: protocolFee = amount * ceil(minimumFee * 100) / 1_000_000, rounded up here.
  const protocol = (amount * BigInt(Math.ceil(fees.minimumFeeBps * 100)) + 999_999n) / 1_000_000n;
  return { amount, expectedFee: protocol + fees.forwardMed, maxFee: protocol + fees.forwardHigh };
}

export interface MintProgress {
  status: string;
  forwardState: string | null;
  forwardTxHash: string | null;
}

export interface Iris {
  fees(destinationDomain: number): Promise<BridgeFees>;
  /** Circle's view of a Stellar burn, or null if it hasn't seen it yet. */
  message(txHash: string): Promise<MintProgress | null>;
}

export function createIris(baseUrl = "https://iris-api.circle.com", fetchImpl: typeof fetch = fetch): Iris {
  return {
    async fees(destinationDomain) {
      const res = await fetchImpl(`${baseUrl}/v2/burn/USDC/fees/${CCTP_STELLAR_DOMAIN}/${destinationDomain}?forward=true`, {
        signal: AbortSignal.timeout(15_000),
      });
      const body = (await res.json().catch(() => null)) as unknown;
      if (res.status !== 200 || !Array.isArray(body)) throw new Error(`Circle's fee API answered ${res.status}`);
      const entry = (body as { finalityThreshold: number; minimumFee: number; forwardFee?: Record<string, number> }[]).find(
        (f) => f.finalityThreshold === FINALITY_STANDARD,
      );
      const fwd = entry?.forwardFee;
      if (!entry || !fwd || fwd.med == null) throw new Error("Circle's fee API has no forwarding fee for that chain");
      // Forwarding fees come in USDC's 6 decimals.
      const toStellar = (v: number) => BigInt(Math.ceil(v)) * 10n;
      return { minimumFeeBps: entry.minimumFee, forwardMed: toStellar(fwd.med), forwardHigh: toStellar(Math.max(fwd.high ?? 0, fwd.med)) };
    },

    async message(txHash) {
      const res = await fetchImpl(`${baseUrl}/v2/messages/${CCTP_STELLAR_DOMAIN}?transactionHash=${encodeURIComponent(txHash)}`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status === 404) return null;
      if (res.status !== 200) throw new Error(`Circle's message API answered ${res.status}`);
      const body = (await res.json().catch(() => null)) as { messages?: { status?: string; forwardState?: string; forwardTxHash?: string }[] } | null;
      const m = body?.messages?.[0];
      return m ? { status: m.status ?? "unknown", forwardState: m.forwardState ?? null, forwardTxHash: m.forwardTxHash ?? null } : null;
    },
  };
}
