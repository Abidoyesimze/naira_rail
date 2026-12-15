import { randomUUID } from "node:crypto";
import { Account, Address, BASE_FEE, nativeToScVal, Operation, rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import { Ed25519Signer } from "smart-account-kit";
import { formatUnits } from "./amounts.js";
import type { AgentRule, Chain } from "./chain.js";
import { ACCOUNT_WASM_HASH, ED25519_VERIFIER, NETWORK_PASSPHRASE, tokenContract, type TokenSymbol } from "./constants.js";
import type { Db } from "./db.js";
import type { BankAccount, PayoutApi } from "./payoutApi.js";
import { perKeyQueue, relayAndWait, signForRule } from "./submit.js";

export { assertAuthorizesOnly } from "./submit.js";

// How the agent pays a bank account.
//
// The wallet's on-chain policies are the real limit: the recipient guard only
// lets the agent's key send to bank addresses the owner approved, and the
// spending limit caps it per rolling day. Everything here runs BEFORE the key
// signs, so a payment the chain would refuse is refused here first, with a
// reason the owner can read, and a model mistake (wrong token, wrong bank,
// a repeat) is caught in code rather than trusted to the prompt.
//
// The signed authorization covers exactly one call, token.transfer(wallet,
// bank address, amount), and nothing else. The payout service's relayer pays
// the fee and sends it; the payout service then sees the transfer arrive at
// the bank address and pays the naira out.

/** The payout service holds anything under $1 instead of paying it out. */
export const MIN_PAYMENT = 10_000_000n;

/** The same payment again within this window needs the owner to confirm it. */
export const REPEAT_WINDOW_MS = 10 * 60 * 1000;

export interface PaymentRequest {
  wallet: string;
  bankAccountId: string;
  token: TokenSymbol;
  amount: bigint;
  /** Short note of what the owner asked for, kept with the record. */
  reason: string;
  /** The owner has explicitly confirmed paying the same thing again. */
  confirmRepeat: boolean;
}

export interface PaymentState {
  bank: BankAccount | undefined;
  rule: AgentRule | undefined;
  balance: bigint;
  /** A matching payment sent inside REPEAT_WINDOW_MS, if any. */
  recentRepeat: { createdAt: string } | null;
}

/** Why the payment must not be signed, or null if it may be. Pure. */
export function checkPayment(req: PaymentRequest, state: PaymentState): string | null {
  if (!state.bank) return "That bank account isn't registered to this wallet.";
  if (!state.rule) return `The agent isn't turned on for ${req.token} on this wallet. The owner can turn it on in the Limits tab.`;
  if (!state.rule.recipients.includes(state.bank.address)) {
    return `${state.bank.bankName} ${state.bank.accountNumber} isn't approved for the agent to pay with ${req.token}. The owner can approve it in the Banks tab.`;
  }
  if (req.amount < MIN_PAYMENT) return `Payments under ${formatUnits(MIN_PAYMENT)} ${req.token} aren't paid out.`;
  const left = state.rule.limit - state.rule.spent;
  if (req.amount > left) {
    return `That's over today's ${req.token} limit: ${formatUnits(left > 0n ? left : 0n)} of ${formatUnits(state.rule.limit)} left. The owner can raise the limit in the Limits tab.`;
  }
  if (req.amount > state.balance) return `The wallet only has ${formatUnits(state.balance)} ${req.token}.`;
  if (state.recentRepeat && !req.confirmRepeat) {
    return `The same payment (${formatUnits(req.amount)} ${req.token} to this account) was sent at ${state.recentRepeat.createdAt}. Ask the owner whether they really want to send it again.`;
  }
  return null;
}

export interface PaymentResult {
  id: string;
  /** UNKNOWN: the relayer didn't answer, so it may or may not have been sent. */
  status: "CONFIRMED" | "SUBMITTED" | "FAILED" | "UNKNOWN";
  txHash: string | null;
  amount: string;
  token: TokenSymbol;
  bank: string;
  error?: string;
}

export interface Payer {
  pay(req: PaymentRequest): Promise<PaymentResult | { refused: string }>;
  /** Payments the agent made from this wallet, newest first. */
  history(wallet: string, limit?: number): PaymentRecord[];
}

export interface PaymentRecord {
  id: string;
  bankAccountId: string;
  token: TokenSymbol;
  amount: string;
  reason: string;
  status: string;
  txHash: string | null;
  error: string | null;
  createdAt: string;
}

export interface PayerDeps {
  db: Db;
  chain: Chain;
  api: Pick<PayoutApi, "bankAccounts" | "relay">;
  agentSecret: string;
  /** Wait between status checks after sending. */
  pollMs?: number;
  /** Status checks before reporting SUBMITTED instead of CONFIRMED. */
  maxPolls?: number;
  now?: () => Date;
}

export function createPayer(deps: PayerDeps): Payer {
  const signer = Ed25519Signer.fromSecret(deps.agentSecret, ED25519_VERIFIER);
  const now = deps.now ?? (() => new Date());
  const queue = perKeyQueue();

  function update(id: string, fields: { status: string; txHash?: string | null; error?: string | null }): void {
    deps.db
      .prepare(
        `update agent_payments set status = ?, tx_hash = coalesce(?, tx_hash), error = ?,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where id = ?`,
      )
      .run(fields.status, fields.txHash ?? null, fields.error ?? null, id);
  }

  function recentRepeat(req: PaymentRequest): { createdAt: string } | null {
    const since = new Date(now().getTime() - REPEAT_WINDOW_MS).toISOString();
    const row = deps.db
      .prepare(
        `select created_at from agent_payments
         where wallet = ? and bank_account_id = ? and token = ? and amount = ?
           and status != 'FAILED' and created_at >= ?
         order by created_at desc limit 1`,
      )
      .get(req.wallet, req.bankAccountId, req.token, req.amount.toString(), since) as { created_at: string } | undefined;
    return row ? { createdAt: row.created_at } : null;
  }

  async function payNow(req: PaymentRequest): Promise<PaymentResult | { refused: string }> {
    const [banks, rules, balances] = await Promise.all([
      deps.api.bankAccounts(req.wallet),
      deps.chain.agentRules(req.wallet),
      deps.chain.balances(req.wallet),
    ]);
    const bank = banks.find((b) => b.id === req.bankAccountId);
    const rule = rules.find((r) => r.token === req.token);
    const refused = checkPayment(req, { bank, rule, balance: balances[req.token], recentRepeat: recentRepeat(req) });
    if (refused) return { refused };

    // The digest scheme depends on the code the wallet runs. Only sign for
    // the NairaRail wallet code; an upgraded wallet needs a new agent build.
    const wasm = await deps.chain.wasmHash(req.wallet);
    if (wasm !== ACCOUNT_WASM_HASH) return { refused: "This wallet runs code the agent doesn't know how to sign for." };

    const token = tokenContract(req.token);
    const tx = new TransactionBuilder(new Account(deps.chain.simulationSource, "0"), {
      fee: BASE_FEE,
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(
        Operation.invokeContractFunction({
          contract: token,
          function: "transfer",
          args: [new Address(req.wallet).toScVal(), new Address(bank!.address).toScVal(), nativeToScVal(req.amount, { type: "i128" })],
        }),
      )
      .setTimeout(60)
      .build();
    const func = (tx.operations[0] as Operation.InvokeHostFunction).func;

    const sim = await deps.chain.simulate(tx);
    if (rpc.Api.isSimulationError(sim)) return { refused: `The network rejected the payment: ${sim.error.split("\n")[0]}` };
    const signed = await signForRule(deps.chain, signer, req.wallet, func, sim.result?.auth ?? [], rule!.id);

    const id = randomUUID();
    deps.db
      .prepare(
        `insert into agent_payments (id, wallet, bank_account_id, bank_address, token, amount, reason, status)
         values (?, ?, ?, ?, ?, ?, ?, 'SUBMITTING')`,
      )
      .run(id, req.wallet, bank!.id, bank!.address, req.token, req.amount.toString(), req.reason);
    const base = { id, amount: formatUnits(req.amount), token: req.token, bank: `${bank!.bankName} ${bank!.accountNumber}` };

    const sent = await relayAndWait(deps, func, signed, (fields) => update(id, fields));
    return { ...base, ...sent };
  }

  return {
    pay: (req) => queue(req.wallet, () => payNow(req)),

    history(wallet, limit = 20) {
      const rows = deps.db
        .prepare("select * from agent_payments where wallet = ? order by created_at desc limit ?")
        .all(wallet, limit) as Record<string, string | null>[];
      return rows.map((r) => ({
        id: r.id!,
        bankAccountId: r.bank_account_id!,
        token: r.token as TokenSymbol,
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
