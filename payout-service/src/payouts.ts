import type { Db } from "./db.js";
import { findBankAccount, type BankAccount } from "./bankAccounts.js";
import { findBridgeDestination, type BridgeDestination } from "./bridgeDestinations.js";
import { CowryPayError } from "./rail/cowrypay.js";
import type { PayoutRail } from "./rail/types.js";
import { burnableUnits, maxFee, type Burner, type Iris } from "./stellar/cctp.js";
import type { Forwarder } from "./stellar/forward.js";
import type { IncomingTransfer } from "./stellar/transferEvents.js";
import type { TokenSymbol } from "./tokens.js";

// One stablecoin (USDC or USDT0) transfer into the payout account becomes
// one naira payout, or, sent to a bridge address, one CCTP bridge.
//
//   RECEIVED ─┬─> HELD            (not ours to pay out: see reason)
//             ├─> FORWARDING ─> FORWARDED ─> SENDING ─┬─> SENT
//             │                                       └─> FAILED
//             └─> BRIDGING ─> BRIDGED ─> MINTED     (USDC burned here, minted there)
//
// Two rules keep money safe:
// - A transfer is recorded once, keyed by the network's event id, so seeing
//   it again (a restart, an overlapping poll) never pays twice.
// - A step whose outcome is unclear is never retried automatically. If the
//   service stops mid-way through FORWARDING or SENDING, the row goes to
//   NEEDS_REVIEW on the next start for a person to check.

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

export type HoldReason =
  | "no_bank_id"
  | "unknown_bank"
  | "sender_not_owner"
  | "owner_not_registered"
  | "below_minimum"
  | "bridge_needs_usdc"
  | "bridging_off";

export interface Payout {
  eventId: string;
  txHash: string;
  ledger: number;
  sender: string;
  muxedId: string | null;
  bankAccountId: string | null;
  bridgeDestinationId: string | null;
  token: TokenSymbol;
  amount: string;
  status: PayoutStatus;
  reason: string | null;
  forwardTxHash: string | null;
  cowrypaySendId: string | null;
  nairaAmount: string | null;
  /** The bridge's mint on the destination chain. */
  mintTxHash: string | null;
  detail: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PayoutDeps {
  db: Db;
  rail: PayoutRail;
  forwarder: Forwarder;
  isRegistered: (owner: string) => boolean;
  // Minimum payout in dollars (both tokens are dollar stablecoins).
  minPayoutUsd: number;
  creditTimeoutMs: number;
  /** CCTP bridging; null turns it off (bridge transfers are held). */
  bridge: { burner: Burner; iris: Iris } | null;
}

/** Records a transfer. Returns false if it was already recorded. */
export function recordTransfer(db: Db, t: IncomingTransfer): boolean {
  const result = db
    .prepare(
      `insert into payouts (event_id, tx_hash, ledger, sender, muxed_id, token, amount, status)
       values (?, ?, ?, ?, ?, ?, ?, 'RECEIVED') on conflict(event_id) do nothing`,
    )
    .run(t.eventId, t.txHash, t.ledger, t.from, t.muxedId, t.token, t.amount);
  return result.changes === 1;
}

export function getPayout(db: Db, eventId: string): Payout | null {
  const row = db.prepare("select * from payouts where event_id = ?").get(eventId) as Record<string, unknown> | undefined;
  return row ? toPayout(row) : null;
}

export function listPayoutsForOwner(db: Db, owner: string, limit = 50): Payout[] {
  const rows = db
    .prepare(
      `select p.* from payouts p
       left join bank_accounts b on b.id = p.bank_account_id
       left join bridge_destinations d on d.id = p.bridge_destination_id
       where coalesce(b.owner, d.owner) = ? order by p.created_at desc limit ?`,
    )
    .all(owner, limit) as Record<string, unknown>[];
  return rows.map(toPayout);
}

/** On startup: anything left mid-step needs a person, not a retry. */
export function markInFlightForReview(db: Db): number {
  return Number(
    db
      .prepare(
        `update payouts set status = 'NEEDS_REVIEW',
           detail = coalesce(detail, 'Service stopped during ' || status || '; check before retrying.'),
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         where status in ('FORWARDING', 'SENDING', 'BRIDGING')`,
      )
      .run().changes,
  );
}

/** Advances every payout that has work left, oldest first, one at a time. */
export async function processPending(deps: PayoutDeps): Promise<void> {
  const rows = deps.db
    .prepare("select event_id from payouts where status in ('RECEIVED', 'FORWARDED', 'BRIDGED') order by ledger, event_id")
    .all() as { event_id: string }[];
  for (const { event_id } of rows) await processPayout(deps, event_id);
}

export async function processPayout(deps: PayoutDeps, eventId: string): Promise<Payout> {
  let payout = getPayout(deps.db, eventId);
  if (!payout) throw new Error(`no payout ${eventId}`);

  if (payout.status === "RECEIVED" && payout.muxedId && findBridgeDestination(deps.db, payout.muxedId)) {
    return startBridge(deps, payout, findBridgeDestination(deps.db, payout.muxedId)!);
  }
  if (payout.status === "BRIDGED") return followMint(deps, payout);

  if (payout.status === "RECEIVED") {
    const check = checkPayable(deps, payout);
    if ("hold" in check) return update(deps.db, eventId, { status: "HELD", reason: check.hold });
    update(deps.db, eventId, { bankAccountId: check.bank.id });

    const target = await deps.rail.depositTarget();
    if (!target) {
      // Mock rail: nothing to move.
      payout = update(deps.db, eventId, { status: "FORWARDED" });
    } else {
      update(deps.db, eventId, { status: "FORWARDING" });
      try {
        const hash = await deps.forwarder.forward(payout.token, payout.amount, target);
        payout = update(deps.db, eventId, { status: "FORWARDED", forwardTxHash: hash });
      } catch (err) {
        // A failed submit may still have landed; don't guess.
        return update(deps.db, eventId, { status: "NEEDS_REVIEW", detail: `Forwarding to CowryPay failed: ${message(err)}` });
      }
    }
  }

  if (payout.status === "FORWARDED") {
    const bank = findBankAccount(deps.db, payout.bankAccountId!);
    if (!bank) return update(deps.db, eventId, { status: "NEEDS_REVIEW", detail: "Bank account disappeared after forwarding." });

    try {
      await deps.rail.waitForBalance(payout.token, payout.amount, deps.creditTimeoutMs);
    } catch (err) {
      // Not credited yet: stay FORWARDED and try again on the next pass.
      return update(deps.db, eventId, { detail: message(err) });
    }

    update(deps.db, eventId, { status: "SENDING", detail: null });
    try {
      const result = await deps.rail.payNaira(payout.token, payout.amount, {
        bankCode: bank.bankCode,
        bankName: bank.bankName,
        accountNumber: bank.accountNumber,
        accountName: bank.accountName,
      });
      return update(deps.db, eventId, {
        status: "SENT",
        cowrypaySendId: result.sendId,
        nairaAmount: result.nairaAmount,
        detail: [result.state, result.message].filter(Boolean).join(": "),
      });
    } catch (err) {
      // CowryPay answered with a 4xx: it refused before paying anything, and
      // the stablecoin stays in the NairaRail CowryPay balance. Anything else
      // (network, 5xx) may or may not have paid.
      const refused = err instanceof CowryPayError && err.status >= 400 && err.status < 500;
      return update(deps.db, eventId, {
        status: refused ? "FAILED" : "NEEDS_REVIEW",
        detail: message(err),
      });
    }
  }

  return payout;
}

// USDC at a bridge address: burn it with CCTP to the registered address.
async function startBridge(deps: PayoutDeps, payout: Payout, destination: BridgeDestination): Promise<Payout> {
  const eventId = payout.eventId;
  const hold = (reason: HoldReason) => update(deps.db, eventId, { status: "HELD", reason, bridgeDestinationId: destination.id });
  // A bridge address only bridges for the smart account that registered it.
  if (payout.sender !== destination.owner) return hold("sender_not_owner");
  if (!deps.isRegistered(destination.owner)) return hold("owner_not_registered");
  if (payout.token !== "USDC") return hold("bridge_needs_usdc");
  if (!deps.bridge) return hold("bridging_off");

  const amount = burnableUnits(payout.amount);
  let fee: bigint;
  try {
    fee = maxFee(amount, await deps.bridge.iris.fees(destination.domain));
  } catch (err) {
    // Nothing has moved: stay RECEIVED and try again on the next pass.
    return update(deps.db, eventId, { detail: `Couldn't get Circle's fee: ${message(err)}` });
  }
  // Must cover Circle's fee with something left to arrive.
  if (amount < BigInt(deps.minPayoutUsd) * 10_000_000n || amount <= fee) return hold("below_minimum");

  update(deps.db, eventId, { status: "BRIDGING", bridgeDestinationId: destination.id, detail: null });
  try {
    const hash = await deps.bridge.burner.burn(amount, destination.domain, destination.evmAddress, fee);
    return update(deps.db, eventId, { status: "BRIDGED", forwardTxHash: hash, detail: "Burned; waiting for Circle to mint" });
  } catch (err) {
    // A failed submit may still have landed; don't guess.
    return update(deps.db, eventId, { status: "NEEDS_REVIEW", detail: `CCTP burn failed: ${message(err)}` });
  }
}

// After the burn: ask Circle whether the USDC was minted on the other chain.
async function followMint(deps: PayoutDeps, payout: Payout): Promise<Payout> {
  if (!deps.bridge || !payout.forwardTxHash) return payout;
  let progress;
  try {
    progress = await deps.bridge.iris.message(payout.forwardTxHash);
  } catch {
    return payout;
  }
  if (!progress) return payout;
  if (progress.forwardTxHash) {
    return update(deps.db, payout.eventId, { status: "MINTED", mintTxHash: progress.forwardTxHash, detail: null });
  }
  if (progress.forwardState && /fail/i.test(progress.forwardState)) {
    return update(deps.db, payout.eventId, { status: "NEEDS_REVIEW", detail: `Circle's forwarding ${progress.forwardState}` });
  }
  const detail = `Circle: ${progress.status}${progress.forwardState ? `, forwarding ${progress.forwardState}` : ""}`;
  return detail === payout.detail ? payout : update(deps.db, payout.eventId, { detail });
}

function checkPayable(deps: PayoutDeps, payout: Payout): { bank: BankAccount } | { hold: HoldReason } {
  if (!payout.muxedId) return { hold: "no_bank_id" };
  const bank = findBankAccount(deps.db, payout.muxedId);
  if (!bank) return { hold: "unknown_bank" };
  // A bank address only pays out for the smart account that registered it.
  if (payout.sender !== bank.owner) return { hold: "sender_not_owner" };
  if (!deps.isRegistered(bank.owner)) return { hold: "owner_not_registered" };
  if (Number(payout.amount) < deps.minPayoutUsd) return { hold: "below_minimum" };
  return { bank };
}

type PayoutPatch = Partial<
  Pick<Payout, "status" | "reason" | "bankAccountId" | "bridgeDestinationId" | "forwardTxHash" | "cowrypaySendId" | "nairaAmount" | "mintTxHash" | "detail">
>;

const COLUMNS: Record<keyof PayoutPatch, string> = {
  status: "status",
  reason: "reason",
  bankAccountId: "bank_account_id",
  bridgeDestinationId: "bridge_destination_id",
  mintTxHash: "mint_tx_hash",
  forwardTxHash: "forward_tx_hash",
  cowrypaySendId: "cowrypay_send_id",
  nairaAmount: "naira_amount",
  detail: "detail",
};

function update(db: Db, eventId: string, patch: PayoutPatch): Payout {
  const keys = Object.keys(patch) as (keyof PayoutPatch)[];
  const sets = keys.map((k) => `${COLUMNS[k]} = ?`).join(", ");
  db.prepare(`update payouts set ${sets}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where event_id = ?`).run(
    ...keys.map((k) => patch[k] ?? null),
    eventId,
  );
  return getPayout(db, eventId)!;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toPayout(row: Record<string, unknown>): Payout {
  return {
    eventId: row.event_id as string,
    txHash: row.tx_hash as string,
    ledger: Number(row.ledger),
    sender: row.sender as string,
    muxedId: (row.muxed_id as string | null) ?? null,
    bankAccountId: (row.bank_account_id as string | null) ?? null,
    bridgeDestinationId: (row.bridge_destination_id as string | null) ?? null,
    token: ((row.token as string | null) ?? "USDC") as TokenSymbol,
    amount: row.amount as string,
    status: row.status as PayoutStatus,
    reason: (row.reason as string | null) ?? null,
    forwardTxHash: (row.forward_tx_hash as string | null) ?? null,
    cowrypaySendId: (row.cowrypay_send_id as string | null) ?? null,
    nairaAmount: (row.naira_amount as string | null) ?? null,
    mintTxHash: (row.mint_tx_hash as string | null) ?? null,
    detail: (row.detail as string | null) ?? null,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}
