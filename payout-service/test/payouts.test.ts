import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { registerBankAccount } from "../src/bankAccounts.js";
import {
  getPayout,
  listPayoutsForOwner,
  markInFlightForReview,
  processPayout,
  recordTransfer,
  type PayoutDeps,
} from "../src/payouts.js";
import { openDb } from "../src/db.js";
import { CowryPayError } from "../src/rail/cowrypay.js";
import type { IncomingTransfer } from "../src/stellar/transferEvents.js";
import { fakeForwarder, fakeRail, GTBANK, makeDeps, OWNER, PAYOUT, STRANGER } from "./helpers.js";

async function withBank(deps: PayoutDeps) {
  return registerBankAccount(
    { ...deps, payoutAccount: PAYOUT },
    { owner: OWNER, bankCode: GTBANK.code, accountNumber: "0123456789" },
  );
}

function transfer(muxedId: string | null, overrides: Partial<IncomingTransfer> = {}): IncomingTransfer {
  return { eventId: "evt-1", txHash: "tx-1", ledger: 10, from: OWNER, to: PAYOUT, token: "USDC", amount: "10", muxedId, ...overrides };
}

describe("payout flow", () => {
  it("forwards to CowryPay, then pays naira to the registered account", async () => {
    const { rail, calls } = fakeRail();
    const forwarder = fakeForwarder();
    const deps = makeDeps({ rail, forwarder });
    const bank = await withBank(deps);

    recordTransfer(deps.db, transfer(bank.id));
    const payout = await processPayout(deps, "evt-1");

    expect(forwarder.calls).toEqual(["10 USDC->GCOWRYPAYDEPOSIT#4242"]);
    expect(calls.paid).toEqual([
      {
        token: "USDC",
        amount: "10",
        bank: { bankCode: "058", bankName: "Guaranty Trust Bank", accountNumber: "0123456789", accountName: "TOLU ADEYEMI" },
      },
    ]);
    expect(payout).toMatchObject({
      status: "SENT",
      bankAccountId: bank.id,
      forwardTxHash: "forward-tx-hash",
      cowrypaySendId: "send-1",
      nairaAmount: "15500.00",
    });
    expect(listPayoutsForOwner(deps.db, OWNER)).toHaveLength(1);
  });

  it("records a transfer only once, so it can't be paid twice", async () => {
    const { rail, calls } = fakeRail();
    const deps = makeDeps({ rail });
    const bank = await withBank(deps);

    expect(recordTransfer(deps.db, transfer(bank.id))).toBe(true);
    await processPayout(deps, "evt-1");
    expect(recordTransfer(deps.db, transfer(bank.id))).toBe(false);
    await processPayout(deps, "evt-1");

    expect(calls.paid).toHaveLength(1);
  });

  it.each([
    ["no_bank_id", () => transfer(null)],
    ["unknown_bank", () => transfer("999")],
  ])("holds a transfer with %s", async (reason, make) => {
    const { rail, calls } = fakeRail();
    const deps = makeDeps({ rail });
    await withBank(deps);
    recordTransfer(deps.db, make());
    expect(await processPayout(deps, "evt-1")).toMatchObject({ status: "HELD", reason });
    expect(calls.paid).toHaveLength(0);
  });

  it("holds USDC sent to a bank address by anyone but the wallet that registered it", async () => {
    const { rail, calls } = fakeRail();
    const forwarder = fakeForwarder();
    const deps = makeDeps({ rail, forwarder });
    const bank = await withBank(deps);

    recordTransfer(deps.db, transfer(bank.id, { from: STRANGER }));
    expect(await processPayout(deps, "evt-1")).toMatchObject({ status: "HELD", reason: "sender_not_owner" });
    expect(forwarder.calls).toHaveLength(0);
    expect(calls.paid).toHaveLength(0);
  });

  it("holds payouts for a wallet that's not registered", async () => {
    const deps = makeDeps();
    const bank = await withBank(deps);
    deps.isRegistered = () => false;
    recordTransfer(deps.db, transfer(bank.id));
    expect(await processPayout(deps, "evt-1")).toMatchObject({ status: "HELD", reason: "owner_not_registered" });
  });

  it("holds amounts below the minimum", async () => {
    const deps = makeDeps();
    const bank = await withBank(deps);
    recordTransfer(deps.db, transfer(bank.id, { amount: "0.5" }));
    expect(await processPayout(deps, "evt-1")).toMatchObject({ status: "HELD", reason: "below_minimum" });
  });

  it("a failed forward goes to review, never retried blindly", async () => {
    const forwarder = fakeForwarder(async () => {
      throw new Error("tx_bad_seq");
    });
    const deps = makeDeps({ forwarder });
    const bank = await withBank(deps);
    recordTransfer(deps.db, transfer(bank.id));
    expect(await processPayout(deps, "evt-1")).toMatchObject({ status: "NEEDS_REVIEW" });
  });

  it("waits (stays FORWARDED) until CowryPay credits the USDC, then pays", async () => {
    let credited = false;
    const { rail, calls } = fakeRail({
      waitForBalance: async () => {
        if (!credited) throw new Error("not credited yet");
      },
    });
    const forwarder = fakeForwarder();
    const deps = makeDeps({ rail, forwarder });
    const bank = await withBank(deps);
    recordTransfer(deps.db, transfer(bank.id));

    expect(await processPayout(deps, "evt-1")).toMatchObject({ status: "FORWARDED", detail: "not credited yet" });
    credited = true;
    expect(await processPayout(deps, "evt-1")).toMatchObject({ status: "SENT" });
    expect(forwarder.calls).toHaveLength(1);
    expect(calls.paid).toHaveLength(1);
  });

  it("CowryPay refusing the send (4xx) is FAILED: nothing was paid", async () => {
    const { rail } = fakeRail({
      payNaira: async () => {
        throw new CowryPayError(400, "Insufficient balance");
      },
    });
    const deps = makeDeps({ rail });
    const bank = await withBank(deps);
    recordTransfer(deps.db, transfer(bank.id));
    expect(await processPayout(deps, "evt-1")).toMatchObject({ status: "FAILED", detail: "Insufficient balance" });
  });

  it("an unclear send outcome (network error) needs review", async () => {
    const { rail } = fakeRail({
      payNaira: async () => {
        throw new Error("socket hang up");
      },
    });
    const deps = makeDeps({ rail });
    const bank = await withBank(deps);
    recordTransfer(deps.db, transfer(bank.id));
    expect(await processPayout(deps, "evt-1")).toMatchObject({ status: "NEEDS_REVIEW" });
  });

  it("mock rail: nothing is forwarded, the payout is simulated", async () => {
    const { rail } = fakeRail({ depositTarget: async () => null });
    const forwarder = fakeForwarder();
    const deps = makeDeps({ rail, forwarder });
    const bank = await withBank(deps);
    recordTransfer(deps.db, transfer(bank.id));
    expect(await processPayout(deps, "evt-1")).toMatchObject({ status: "SENT", forwardTxHash: null });
    expect(forwarder.calls).toHaveLength(0);
  });

  it("pays out USDT0 the same way, forwarding and selling USDT0", async () => {
    const { rail, calls } = fakeRail();
    const forwarder = fakeForwarder();
    const deps = makeDeps({ rail, forwarder });
    const bank = await withBank(deps);

    recordTransfer(deps.db, transfer(bank.id, { token: "USDT0", amount: "25.5" }));
    const payout = await processPayout(deps, "evt-1");

    expect(forwarder.calls).toEqual(["25.5 USDT0->GCOWRYPAYDEPOSIT#4242"]);
    expect(calls.paid).toMatchObject([{ token: "USDT0", amount: "25.5" }]);
    expect(payout).toMatchObject({ status: "SENT", token: "USDT0" });
  });

  it("adds the token column to a database created before USDT0 support", () => {
    const path = join(mkdtempSync(join(tmpdir(), "nairarail-")), "old.db");
    // The old schema: a payouts table without `token`.
    const legacy = new DatabaseSync(path);
    legacy.exec(`create table payouts (event_id text primary key, tx_hash text not null, ledger integer not null,
      sender text not null, muxed_id text, bank_account_id text, amount text not null, status text not null,
      reason text, forward_tx_hash text, cowrypay_send_id text, naira_amount text, detail text,
      created_at text not null default 'x', updated_at text not null default 'x');
      insert into payouts (event_id, tx_hash, ledger, sender, amount, status) values ('old', 't', 1, 's', '5', 'SENT');`);
    legacy.close();

    const db = openDb(path);
    expect(getPayout(db, "old")).toMatchObject({ token: "USDC", amount: "5" });
  });

  it("on restart, anything mid-step goes to review instead of being redone", async () => {
    const deps = makeDeps();
    const bank = await withBank(deps);
    recordTransfer(deps.db, transfer(bank.id));
    deps.db.prepare("update payouts set status = 'SENDING' where event_id = 'evt-1'").run();

    expect(markInFlightForReview(deps.db)).toBe(1);
    expect(getPayout(deps.db, "evt-1")).toMatchObject({ status: "NEEDS_REVIEW" });
  });
});
