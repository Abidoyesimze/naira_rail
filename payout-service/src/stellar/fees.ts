import { BASE_FEE, type rpc } from "@stellar/stellar-sdk";

// The inclusion fee to bid for a Soroban transaction (stroops; the resource
// fee comes from simulation on top). When ledgers are full, validators take
// the highest bids, and a transaction bidding the 100-stroop minimum just
// waits until it expires. So bid a bit over what recent transactions paid.

/** Never bid more than this: 0.01 XLM. */
export const MAX_INCLUSION_FEE = 100_000;

/** `server` without getFeeStats (a test double) gets the minimum. */
export async function inclusionFee(server: Partial<Pick<rpc.Server, "getFeeStats">>): Promise<string> {
  if (!server.getFeeStats) return BASE_FEE;
  try {
    const stats = await server.getFeeStats();
    const p90 = Number(stats.sorobanInclusionFee.p90);
    if (!Number.isFinite(p90)) return BASE_FEE;
    // 50% over the 90th percentile, at least the minimum, at most the cap.
    const bid = Math.min(MAX_INCLUSION_FEE, Math.max(Number(BASE_FEE), Math.ceil(p90 * 1.5)));
    return String(bid);
  } catch {
    // Fee stats are a nicety; fall back to the minimum rather than fail.
    return BASE_FEE;
  }
}
