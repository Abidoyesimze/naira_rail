import { randomUUID } from "node:crypto";
import { Account, Address, BASE_FEE, nativeToScVal, Operation, rpc, TransactionBuilder, type xdr } from "@stellar/stellar-sdk";
import { Ed25519Signer } from "smart-account-kit";
import { formatUnits } from "./amounts.js";
import { bridgeable, chainByName, evmToBytes32, FINALITY_STANDARD, FORWARD_HOOK, quote, type BridgeQuote, type Iris } from "./cctp.js";
import type { AgentRule, BridgeRule, Chain, DirectDestination } from "./chain.js";
import {
  ACCOUNT_WASM_HASH,
  CCTP_TOKEN_MESSENGER_MINTER,
  ED25519_VERIFIER,
  NETWORK_PASSPHRASE,
  tokenContract,
  type BridgeChain,
} from "./constants.js";
import type { Db } from "./db.js";
import type { BridgeDestination, PayoutApi } from "./payoutApi.js";
import { perKeyQueue, relayAndWait, signForRule, type SendOutcome } from "./submit.js";

// How the agent moves USDC to Ethereum, Arbitrum or Base with Circle's CCTP.
// Two routes, both bounded on-chain by rules only the owner's passkey sets:
//
// direct   The owner's `agent:bridge` rule lists the destination. The agent
//          burns from the wallet itself (deposit_for_burn_with_hook), and
//          NairaRail's bridge-guard policy checks every burn on-chain: listed
//          destination, USDC, Circle's forwarding, fee cap, daily limit. CCTP
//          can only take what the owner approved it to. Nobody else handles
//          the USDC.
// address  The destination is one of the owner's bridge addresses, approved
//          for the agent's USDC rule. The agent sends USDC there (recipient
//          guard + daily spending limit), and the payout service burns it.
//
// Direct is used whenever the rule lists the destination. Everything here
// runs before the key signs, so a bridge the chain would refuse is refused
// here first, with a reason the owner can read.

/** Smallest bridge: below this Circle's fees eat most of it. */
export const MIN_BRIDGE = 10_000_000n;

/** The same bridge again within this window needs the owner to confirm it. */
export const REPEAT_WINDOW_MS = 10 * 60 * 1000;

export type BridgeRoute = "direct" | "address";

export interface BridgeRequest {
  wallet: string;
  chain: BridgeChain;
  /** 0x... on the destination chain. */
  address: string;
  amount: bigint;
  reason: string;
  confirmRepeat: boolean;
}

export interface BridgeState {
  /** The owner's direct bridge rule, if any. */
  bridgeRule: BridgeRule | null;
  /** The owner's bridge addresses at the payout service. */
  destinations: BridgeDestination[];
  /** The agent's USDC payment rule (bounds the address route). */
  usdcRule: AgentRule | undefined;
  balance: bigint;
  quote: BridgeQuote;
  recentRepeat: { createdAt: string } | null;
}

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function findDirect(rule: BridgeRule | null, chain: BridgeChain, address: string): DirectDestination | undefined {
  return rule?.destinations.find((d) => d.chain === chain && sameAddress(d.address, address));
}

export function findBridgeAddress(destinations: BridgeDestination[], chain: BridgeChain, address: string): BridgeDestination | undefined {
  return destinations.find((d) => d.chain === chain && sameAddress(d.evmAddress, address));
}

/** Which route a bridge takes: direct whenever the owner's bridge rule lists it. */
export function routeFor(req: BridgeRequest, state: Pick<BridgeState, "bridgeRule">): BridgeRoute {
  return findDirect(state.bridgeRule, req.chain, req.address) ? "direct" : "address";
}

/** Why the bridge must not be signed, or null if it may be. Pure. */
export function checkBridge(req: BridgeRequest, state: BridgeState): string | null {
  const amount = state.quote.amount;
  const where = `${req.address} on ${req.chain}`;

  if (routeFor(req, state) === "direct") {
    const rule = state.bridgeRule!;
    if (rule.burnToken !== tokenContract("USDC")) return "The bridge rule on this wallet isn't for USDC, so the agent won't use it.";
    if (amount < MIN_BRIDGE) return `Bridges under ${formatUnits(MIN_BRIDGE)} USDC aren't worth Circle's fees.`;
    const left = rule.dailyLimit - rule.spent;
    if (amount > left) {
      return `That's over today's bridge limit: ${formatUnits(left > 0n ? left : 0n)} of ${formatUnits(rule.dailyLimit)} USDC left. The owner can raise it in the Limits tab.`;
    }
    if (amount > state.balance) return `The wallet only has ${formatUnits(state.balance)} USDC.`;
    if (amount > rule.allowance) {
      return rule.allowance === 0n
        ? "The owner's permission for CCTP to take USDC from the wallet has run out. The owner can renew it in the Limits tab."
        : `The owner has let CCTP take only ${formatUnits(rule.allowance)} more USDC. The owner can raise that in the Limits tab.`;
    }
    const feeCap = (amount * BigInt(rule.maxFeeBps)) / 10_000n;
    if (state.quote.maxFee > feeCap) {
      const fits = (state.quote.maxFee * 10_000n + BigInt(rule.maxFeeBps) - 1n) / BigInt(Math.max(rule.maxFeeBps, 1));
      return `Circle's fee to ${req.chain} right now (up to ${formatUnits(state.quote.maxFee)} USDC) is over the owner's ${rule.maxFeeBps / 100}% fee cap for this amount. The smallest amount that fits is about ${formatUnits(fits)} USDC.`;
    }
  } else {
    const destination = findBridgeAddress(state.destinations, req.chain, req.address);
    if (!destination) return `${where} isn't one of the owner's bridge destinations. The owner can add it in the Banks tab.`;
    const rule = state.usdcRule;
    if (!rule) return "The agent isn't turned on for USDC on this wallet. The owner can turn it on in the Limits tab.";
    if (!rule.recipients.includes(destination.address)) return `${where} isn't approved for the agent. The owner can approve it in the Banks tab.`;
    if (amount < MIN_BRIDGE) return `Bridges under ${formatUnits(MIN_BRIDGE)} USDC aren't worth Circle's fees.`;
    if (state.quote.maxFee >= amount) {
      return `Circle's fee to ${req.chain} right now (up to ${formatUnits(state.quote.maxFee)} USDC) would take all of it. Bridge more at once.`;
    }
    const left = rule.limit - rule.spent;
    if (amount > left) {
      return `That's over today's USDC limit: ${formatUnits(left > 0n ? left : 0n)} of ${formatUnits(rule.limit)} left. The owner can raise it in the Limits tab.`;
    }
    if (amount > state.balance) return `The wallet only has ${formatUnits(state.balance)} USDC.`;
  }

  if (state.recentRepeat && !req.confirmRepeat) {
    return `The same bridge (${formatUnits(amount)} USDC to this address) was sent at ${state.recentRepeat.createdAt}. Ask the owner whether they really want to send it again.`;
  }
  return null;
}

export interface BridgeResult extends SendOutcome {
  id: string;
  route: BridgeRoute;
  amount: string;
  chain: BridgeChain;
  address: string;
  expectedFee: string;
  /** Roughly what arrives on the destination chain. */
  expectedReceive: string;
}

export interface BridgeRecord {
  id: string;
  route: BridgeRoute;
  chain: string;
  address: string;
  amount: string;
  reason: string;
  status: string;
  txHash: string | null;
  error: string | null;
  createdAt: string;
}

export interface BridgeQuoteResult {
  route: BridgeRoute;
  quote: BridgeQuote;
  /** Why the bridge would be refused, or null. */
  refused: string | null;
}

export interface Bridger {
  /** Fee terms, route, and whether the bridge would go through, without signing. */
  quote(req: BridgeRequest): Promise<BridgeQuoteResult>;
  bridge(req: BridgeRequest): Promise<BridgeResult | { refused: string }>;
  /** Bridges the agent made from this wallet, newest first. */
  history(wallet: string, limit?: number): BridgeRecord[];
}

export interface BridgerDeps {
  db: Db;
  chain: Chain;
  api: Pick<PayoutApi, "bridgeDestinations" | "relay">;
  iris: Pick<Iris, "fees">;
  agentSecret: string;
  pollMs?: number;
  maxPolls?: number;
  now?: () => Date;
}

export function createBridger(deps: BridgerDeps): Bridger {
  const signer = Ed25519Signer.fromSecret(deps.agentSecret, ED25519_VERIFIER);
  const now = deps.now ?? (() => new Date());
  const queue = perKeyQueue();

  function update(id: string, fields: { status: string; txHash?: string | null; error?: string | null }): void {
    deps.db
      .prepare(
        `update agent_bridges set status = ?, tx_hash = coalesce(?, tx_hash), error = ?,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where id = ?`,
      )
      .run(fields.status, fields.txHash ?? null, fields.error ?? null, id);
  }

  function recentRepeat(req: BridgeRequest, amount: bigint): { createdAt: string } | null {
    const since = new Date(now().getTime() - REPEAT_WINDOW_MS).toISOString();
    const row = deps.db
      .prepare(
        `select created_at from agent_bridges
         where wallet = ? and chain = ? and lower(address) = lower(?) and amount = ?
           and status != 'FAILED' and created_at >= ?
         order by created_at desc limit 1`,
      )
      .get(req.wallet, req.chain, req.address, amount.toString(), since) as { created_at: string } | undefined;
    return row ? { createdAt: row.created_at } : null;
  }

  async function assess(req: BridgeRequest): Promise<BridgeState> {
    const amount = bridgeable(req.amount);
    const [bridgeRule, destinations, rules, balances, fees] = await Promise.all([
      deps.chain.bridgeRule(req.wallet),
      deps.api.bridgeDestinations(req.wallet),
      deps.chain.agentRules(req.wallet),
      deps.chain.balances(req.wallet),
      deps.iris.fees(chainByName(req.chain).domain),
    ]);
    return {
      bridgeRule,
      destinations,
      usdcRule: rules.find((r) => r.token === "USDC"),
      balance: balances.USDC,
      quote: quote(amount, fees),
      recentRepeat: recentRepeat(req, amount),
    };
  }

  /** The one call the agent signs for this bridge, and the rule it signs under. */
  function callFor(req: BridgeRequest, state: BridgeState): { op: xdr.Operation; ruleId: number; destinationId: string | null } {
    const { amount, maxFee } = state.quote;
    if (routeFor(req, state) === "direct") {
      const rule = state.bridgeRule!;
      const d = findDirect(rule, req.chain, req.address)!;
      return {
        ruleId: rule.id,
        destinationId: null,
        op: Operation.invokeContractFunction({
          contract: CCTP_TOKEN_MESSENGER_MINTER,
          function: "deposit_for_burn_with_hook",
          args: [
            new Address(req.wallet).toScVal(),
            nativeToScVal(amount, { type: "i128" }),
            nativeToScVal(d.domain, { type: "u32" }),
            nativeToScVal(evmToBytes32(d.address)),
            new Address(rule.burnToken).toScVal(),
            nativeToScVal(Buffer.alloc(32)),
            nativeToScVal(maxFee, { type: "i128" }),
            nativeToScVal(FINALITY_STANDARD, { type: "u32" }),
            nativeToScVal(FORWARD_HOOK),
          ],
        }),
      };
    }
    const destination = findBridgeAddress(state.destinations, req.chain, req.address)!;
    return {
      ruleId: state.usdcRule!.id,
      destinationId: destination.id,
      op: Operation.invokeContractFunction({
        contract: tokenContract("USDC"),
        function: "transfer",
        args: [new Address(req.wallet).toScVal(), new Address(destination.address).toScVal(), nativeToScVal(amount, { type: "i128" })],
      }),
    };
  }

  async function bridgeNow(req: BridgeRequest): Promise<BridgeResult | { refused: string }> {
    const state = await assess(req);
    const refused = checkBridge(req, state);
    if (refused) return { refused };
    const route = routeFor(req, state);
    const { amount, expectedFee } = state.quote;

    const wasm = await deps.chain.wasmHash(req.wallet);
    if (wasm !== ACCOUNT_WASM_HASH) return { refused: "This wallet runs code the agent doesn't know how to sign for." };

    const { op, ruleId, destinationId } = callFor(req, state);
    const tx = new TransactionBuilder(new Account(deps.chain.simulationSource, "0"), {
      fee: BASE_FEE,
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(op)
      .setTimeout(60)
      .build();
    const func = (tx.operations[0] as Operation.InvokeHostFunction).func;

    const sim = await deps.chain.simulate(tx);
    if (rpc.Api.isSimulationError(sim)) return { refused: `The network rejected the bridge: ${sim.error.split("\n")[0]}` };
    const signed = await signForRule(deps.chain, signer, req.wallet, func, sim.result?.auth ?? [], ruleId);

    const id = randomUUID();
    const address = req.address.toLowerCase();
    deps.db
      .prepare(
        `insert into agent_bridges (id, wallet, route, destination_id, chain, address, amount, reason, status)
         values (?, ?, ?, ?, ?, ?, ?, ?, 'SUBMITTING')`,
      )
      .run(id, req.wallet, route, destinationId, req.chain, address, amount.toString(), req.reason);

    const sent = await relayAndWait(deps, func, signed, (fields) => update(id, fields));
    return {
      id,
      route,
      amount: formatUnits(amount),
      chain: req.chain,
      address,
      expectedFee: formatUnits(expectedFee),
      expectedReceive: formatUnits(amount - expectedFee),
      ...sent,
    };
  }

  return {
    async quote(req) {
      const state = await assess(req);
      // A quote isn't a send, so a recent identical bridge doesn't block it.
      return { route: routeFor(req, state), quote: state.quote, refused: checkBridge(req, { ...state, recentRepeat: null }) };
    },

    bridge: (req) => queue(req.wallet, () => bridgeNow(req)),

    history(wallet, limit = 10) {
      const rows = deps.db
        .prepare("select * from agent_bridges where wallet = ? order by created_at desc limit ?")
        .all(wallet, limit) as Record<string, string | null>[];
      return rows.map((r) => ({
        id: r.id!,
        route: r.route as BridgeRoute,
        chain: r.chain!,
        address: r.address!,
        amount: formatUnits(BigInt(r.amount!)),
        reason: r.reason!,
        status: r.status!,
        txHash: r.tx_hash ?? null,
        error: r.error ?? null,
        createdAt: r.created_at!,
      }));
    },
  };
}
