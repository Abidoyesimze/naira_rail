import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

// SQLite (Node's built-in driver): every payment and bridge the agent signs, and how
// many messages each wallet sent today.

export type Db = DatabaseSync;

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    pragma journal_mode = wal;

    -- One row per payment the agent signed, written BEFORE it is sent, so a
    -- crash mid-send leaves a SUBMITTING row to check rather than nothing.
    create table if not exists agent_payments (
      id text primary key,
      wallet text not null,
      bank_account_id text not null,
      bank_address text not null,
      token text not null,
      amount text not null,          -- token units, 7 decimals
      reason text not null,          -- what the owner asked for, in the agent's words
      status text not null,          -- SUBMITTING | SUBMITTED | CONFIRMED | FAILED
      tx_hash text,
      error text,
      created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    create index if not exists agent_payments_wallet on agent_payments (wallet, created_at);

    -- One row per bridge the agent signed, written before it is sent:
    -- route 'direct' is its own CCTP burn under the bridge guard, 'address'
    -- a USDC transfer to a bridge address the payout service burns.
    create table if not exists agent_bridges (
      id text primary key,
      wallet text not null,
      route text not null,
      destination_id text,           -- route 'address': the bridge address's id at the payout service
      chain text not null,
      address text not null,         -- recipient on the destination chain
      amount text not null,          -- Stellar units (7 decimals)
      reason text not null,
      status text not null,          -- SUBMITTING | SUBMITTED | CONFIRMED | FAILED
      tx_hash text,
      error text,
      created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    create index if not exists agent_bridges_wallet on agent_bridges (wallet, created_at);

    create table if not exists chat_usage (
      wallet text not null,
      day text not null,
      messages integer not null,
      primary key (wallet, day)
    );
  `);
  return db;
}

/** Counts one message; false when the wallet is over its daily allowance. */
export function takeMessage(db: Db, wallet: string, dailyLimit: number, now = new Date()): boolean {
  const day = now.toISOString().slice(0, 10);
  const row = db.prepare("select messages from chat_usage where wallet = ? and day = ?").get(wallet, day) as
    | { messages: number }
    | undefined;
  if ((row?.messages ?? 0) >= dailyLimit) return false;
  db.prepare(
    `insert into chat_usage (wallet, day, messages) values (?, ?, 1)
     on conflict (wallet, day) do update set messages = messages + 1`,
  ).run(wallet, day);
  return true;
}
