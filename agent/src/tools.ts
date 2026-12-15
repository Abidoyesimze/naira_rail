import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { formatUnits, parseUnits } from "./amounts.js";
import type { Bridger } from "./bridge.js";
import type { Iris } from "./cctp.js";
import type { Chain } from "./chain.js";
import { BRIDGE_CHAINS, TOKENS, type BridgeChain, type TokenSymbol } from "./constants.js";
import type { Payer } from "./payments.js";
import type { PayoutApi } from "./payoutApi.js";

// The tools the model can call, each bound to one wallet. The model never
// sees the signing key or builds a transaction: pay_bank_account hands a
// bank account id, token and amount to payments.ts, which checks them
// against the chain before anything is signed.

const TOKEN_ENUM = TOKENS.map((t) => t.symbol) as [TokenSymbol, ...TokenSymbol[]];
const CHAIN_ENUM = BRIDGE_CHAINS.map((c) => c.name) as [BridgeChain, ...BridgeChain[]];
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

const bridgeTarget = {
  chain: { type: "string", enum: CHAIN_ENUM },
  address: { type: "string", description: "The owner's 0x address on that chain, from get_bridge_options" },
  amount: { type: "string", description: "USDC amount as a plain decimal, e.g. \"50\"" },
} as const;

export const TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: "get_wallet_overview",
    description:
      "The wallet's USDC and USDT0 balances, and for each token the agent is turned on for: today's limit, how much of it is spent, and how much is left. Limits are a rolling 24 hours, set by the owner on-chain.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
  {
    name: "list_bank_accounts",
    description:
      "The owner's registered Nigerian bank accounts: id, bank, masked account number, account holder name, and which tokens the agent is approved to pay it with. The agent can only pay an account with a token listed in agent_can_pay_with.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
  {
    name: "get_naira_rate",
    description:
      "Naira per 1 USDC or USDT0 for a payout right now. A preview: the rate is fixed when the payout is sent, and the payout rail's fee comes out of it. Use it to turn a naira amount into a token amount, or to tell the owner roughly how much naira a payment will be.",
    input_schema: {
      type: "object",
      properties: { token: { type: "string", enum: TOKEN_ENUM } },
      required: ["token"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "pay_bank_account",
    description:
      "Sends a token amount from the wallet to one of the owner's approved bank accounts; it arrives as naira. This moves real money and can't be undone. Code checks the approval, today's limit, the balance and repeats before signing, and returns a refusal reason if any check fails. Returns the payment status and transaction hash.",
    input_schema: {
      type: "object",
      properties: {
        bank_account_id: { type: "string", description: "id from list_bank_accounts" },
        token: { type: "string", enum: TOKEN_ENUM },
        amount: { type: "string", description: "Token amount as a plain decimal, e.g. \"25\" or \"12.50\". 1 token is about 1 US dollar." },
        reason: { type: "string", description: "A few words on what the owner asked for, e.g. \"rent for March\"" },
        confirm_repeat: {
          type: "boolean",
          description: "true only when the owner has explicitly confirmed sending the same payment again after being told it was already sent",
        },
      },
      required: ["bank_account_id", "token", "amount", "reason", "confirm_repeat"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "get_bridge_options",
    description:
      "Where the agent may bridge USDC with Circle's CCTP: the owner's addresses on Ethereum, Arbitrum or Base, and for each whether the agent may bridge there and by which route. direct: the agent burns from the wallet itself and NairaRail's bridge-guard contract checks it (its own daily limit, fee cap, and the CCTP allowance the owner gave). bridge_address: USDC goes to a NairaRail bridge address and counts against the daily USDC payment limit. Also the USDC balance.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
  {
    name: "quote_bridge",
    description:
      "Circle's fee right now for bridging an amount of USDC to an approved destination, roughly what arrives, and whether the bridge would be allowed (refused gives the reason). Signs nothing.",
    input_schema: {
      type: "object",
      properties: bridgeTarget,
      required: ["chain", "address", "amount"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "bridge_usdc",
    description:
      "Moves USDC from the wallet to an approved address on Ethereum, Arbitrum or Base over Circle's CCTP: burned on Stellar, minted on the other chain minus Circle's fee, usually within minutes. Uses the direct route when the owner's bridge rule lists the address, else the address's NairaRail bridge address. This moves real money and can't be undone. Code checks the approval, limits, the balance, the fee and repeats before signing. Returns the route, status and Stellar transaction hash.",
    input_schema: {
      type: "object",
      properties: {
        ...bridgeTarget,
        reason: { type: "string", description: "A few words on what the owner asked for" },
        confirm_repeat: {
          type: "boolean",
          description: "true only when the owner has explicitly confirmed sending the same bridge again after being told it was already sent",
        },
      },
      required: ["chain", "address", "amount", "reason", "confirm_repeat"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "list_bridges",
    description:
      "Recent bridges the agent made from this wallet, with progress for each: whether NairaRail has burned the USDC, and whether Circle has minted it on the destination chain (with that chain's transaction hash).",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
  {
    name: "list_payments",
    description:
      "Recent payments the agent made from this wallet, with the naira payout status for each (whether the naira has reached the bank).",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
];

const Inputs = {
  get_wallet_overview: z.object({}).strict(),
  list_bank_accounts: z.object({}).strict(),
  get_naira_rate: z.object({ token: z.enum(TOKEN_ENUM) }).strict(),
  pay_bank_account: z
    .object({
      bank_account_id: z.string().min(1),
      token: z.enum(TOKEN_ENUM),
      amount: z.string(),
      reason: z.string().max(200),
      confirm_repeat: z.boolean(),
    })
    .strict(),
  list_payments: z.object({}).strict(),
  get_bridge_options: z.object({}).strict(),
  quote_bridge: z
    .object({ chain: z.enum(CHAIN_ENUM), address: z.string().regex(EVM_ADDRESS, "address must be 0x + 40 hex digits"), amount: z.string() })
    .strict(),
  bridge_usdc: z
    .object({
      chain: z.enum(CHAIN_ENUM),
      address: z.string().regex(EVM_ADDRESS, "address must be 0x + 40 hex digits"),
      amount: z.string(),
      reason: z.string().max(200),
      confirm_repeat: z.boolean(),
    })
    .strict(),
  list_bridges: z.object({}).strict(),
};

export interface ToolContext {
  wallet: string;
  chain: Pick<Chain, "balances" | "agentRules" | "bridgeRule">;
  api: Pick<PayoutApi, "bankAccounts" | "payouts" | "rate" | "bridgeDestinations">;
  payer: Payer;
  bridger: Bridger;
  iris: Pick<Iris, "message">;
}

export interface ToolOutcome {
  content: string;
  isError: boolean;
  /** Set when pay_bank_account or bridge_usdc produced a payment (sent or failed). */
  payment?: unknown;
}

export async function runTool(ctx: ToolContext, name: string, input: unknown): Promise<ToolOutcome> {
  const ok = (value: unknown, payment?: unknown): ToolOutcome => ({ content: JSON.stringify(value), isError: false, payment });
  const fail = (message: string): ToolOutcome => ({ content: message, isError: true });

  if (!(name in Inputs)) return fail(`Unknown tool ${name}`);
  const parsed = Inputs[name as keyof typeof Inputs].safeParse(input);
  if (!parsed.success) return fail(`Invalid input: ${parsed.error.issues[0]?.message ?? "bad shape"}`);

  try {
    switch (name) {
      case "get_wallet_overview": {
        const [balances, rules] = await Promise.all([ctx.chain.balances(ctx.wallet), ctx.chain.agentRules(ctx.wallet)]);
        return ok({
          balances: Object.fromEntries(Object.entries(balances).map(([t, v]) => [t, formatUnits(v)])),
          agent: rules.map((r) => ({
            token: r.token,
            daily_limit: formatUnits(r.limit),
            spent_today: formatUnits(r.spent),
            left_today: formatUnits(r.limit > r.spent ? r.limit - r.spent : 0n),
            approved_bank_accounts: r.recipients.length,
          })),
        });
      }

      case "list_bank_accounts": {
        const [banks, rules] = await Promise.all([ctx.api.bankAccounts(ctx.wallet), ctx.chain.agentRules(ctx.wallet)]);
        return ok(
          banks.map((b) => ({
            id: b.id,
            bank: b.bankName,
            account_number: b.accountNumber,
            account_name: b.accountName,
            agent_can_pay_with: rules.filter((r) => r.recipients.includes(b.address)).map((r) => r.token),
          })),
        );
      }

      case "get_naira_rate": {
        const { token } = parsed.data as z.infer<typeof Inputs.get_naira_rate>;
        const rate = await ctx.api.rate(token);
        if (rate.ngnPerUnit == null) return ok({ token, ngn_per_token: null, note: "No live rate right now." });
        return ok({
          token,
          ngn_per_token: rate.ngnPerUnit,
          note: rate.mock ? "Test mode: no real naira is paid." : "Preview; the payout fixes the rate.",
        });
      }

      case "pay_bank_account": {
        const p = parsed.data as z.infer<typeof Inputs.pay_bank_account>;
        let amount: bigint;
        try {
          amount = parseUnits(p.amount);
        } catch (err) {
          return fail(err instanceof Error ? err.message : "Bad amount");
        }
        const result = await ctx.payer.pay({
          wallet: ctx.wallet,
          bankAccountId: p.bank_account_id,
          token: p.token,
          amount,
          reason: p.reason,
          confirmRepeat: p.confirm_repeat,
        });
        if ("refused" in result) return fail(`Not paid: ${result.refused}`);
        return { ...ok(result, result), isError: result.status === "FAILED" };
      }

      case "get_bridge_options": {
        const [destinations, rules, balances, bridgeRule] = await Promise.all([
          ctx.api.bridgeDestinations(ctx.wallet),
          ctx.chain.agentRules(ctx.wallet),
          ctx.chain.balances(ctx.wallet),
          ctx.chain.bridgeRule(ctx.wallet),
        ]);
        const usdc = rules.find((r) => r.token === "USDC");
        const left = (limit: bigint, spent: bigint) => formatUnits(limit > spent ? limit - spent : 0n);
        // Every address the owner has, by either route; direct wins.
        const seen = new Map<string, { chain: string; address: string; route: string }>();
        for (const d of bridgeRule?.destinations ?? []) seen.set(`${d.chain}:${d.address}`, { chain: d.chain, address: d.address, route: "direct" });
        for (const d of destinations) {
          const key = `${d.chain}:${d.evmAddress.toLowerCase()}`;
          if (seen.has(key)) continue;
          seen.set(key, { chain: d.chain, address: d.evmAddress, route: usdc?.recipients.includes(d.address) ? "bridge_address" : "not_approved" });
        }
        return ok({
          destinations: [...seen.values()],
          usdc_balance: formatUnits(balances.USDC),
          direct: bridgeRule
            ? {
                left_today: left(bridgeRule.dailyLimit, bridgeRule.spent),
                daily_limit: formatUnits(bridgeRule.dailyLimit),
                fee_cap_percent: bridgeRule.maxFeeBps / 100,
                cctp_allowance_left: formatUnits(bridgeRule.allowance),
              }
            : null,
          bridge_address_usdc_left_today: usdc ? left(usdc.limit, usdc.spent) : "0",
          note: seen.size === 0 ? "The owner hasn't added any addresses on other chains. They can in the Banks tab." : undefined,
        });
      }

      case "quote_bridge":
      case "bridge_usdc": {
        const p = parsed.data as z.infer<typeof Inputs.bridge_usdc>;
        let amount: bigint;
        try {
          amount = parseUnits(p.amount);
        } catch (err) {
          return fail(err instanceof Error ? err.message : "Bad amount");
        }
        const req = {
          wallet: ctx.wallet,
          chain: p.chain,
          address: p.address,
          amount,
          reason: p.reason ?? "",
          confirmRepeat: p.confirm_repeat ?? false,
        };
        if (name === "quote_bridge") {
          const { quote, refused, route } = await ctx.bridger.quote(req);
          return ok({
            route,
            amount: formatUnits(quote.amount),
            expected_fee: formatUnits(quote.expectedFee),
            max_fee: formatUnits(quote.maxFee),
            expected_receive: formatUnits(quote.amount > quote.expectedFee ? quote.amount - quote.expectedFee : 0n),
            allowed: refused === null,
            refused,
          });
        }
        const result = await ctx.bridger.bridge(req);
        if ("refused" in result) return fail(`Not bridged: ${result.refused}`);
        return { ...ok(result, result), isError: result.status === "FAILED" };
      }

      case "list_bridges": {
        const records = ctx.bridger.history(ctx.wallet);
        const payouts = records.some((r) => r.route === "address") ? await ctx.api.payouts(ctx.wallet) : [];
        const byHash = new Map(payouts.map((p) => [p.txHash, p]));
        const progress = await Promise.all(
          records.map(async (r) => {
            if (!r.txHash || r.status !== "CONFIRMED") return null;
            if (r.route === "address") {
              const p = byHash.get(r.txHash);
              // BRIDGED: burned on Stellar, Circle is minting. MINTED: arrived.
              return p ? { status: p.status, detail: p.detail ?? p.reason, destination_tx: p.mintTxHash ?? null } : { status: "waiting for NairaRail" };
            }
            const m = await ctx.iris.message(r.txHash).catch(() => null);
            if (!m) return { status: "waiting for Circle" };
            return { status: m.forwardTxHash ? "MINTED" : `Circle: ${m.status}`, forward: m.forwardState, destination_tx: m.forwardTxHash };
          }),
        );
        return ok(
          records.map((r, i) => ({
            at: r.createdAt,
            to: `${r.address} on ${r.chain}`,
            route: r.route,
            amount: `${r.amount} USDC`,
            reason: r.reason,
            status: r.status,
            mint: progress[i],
            stellar_tx: r.txHash,
            error: r.error,
          })),
        );
      }

      case "list_payments": {
        const payouts = await ctx.api.payouts(ctx.wallet);
        const byHash = new Map(payouts.map((p) => [p.txHash, p]));
        return ok(
          ctx.payer.history(ctx.wallet).map((p) => {
            const payout = p.txHash ? byHash.get(p.txHash) : undefined;
            return {
              at: p.createdAt,
              bank_account_id: p.bankAccountId,
              amount: `${p.amount} ${p.token}`,
              reason: p.reason,
              status: p.status,
              naira: payout ? { status: payout.status, amount: payout.nairaAmount, detail: payout.detail ?? payout.reason } : null,
              tx_hash: p.txHash,
            };
          }),
        );
      }
    }
  } catch (err) {
    return fail(`Couldn't complete ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return fail(`Unknown tool ${name}`);
}
