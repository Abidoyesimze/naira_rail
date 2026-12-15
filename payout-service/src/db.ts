import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensureWalletTable } from "./wallets.js";
import { ensureRelayTable } from "./relay.js";
import { ensureBirthTable } from "./indexer.js";

// SQLite (Node's built-in driver) so the service runs with no database to
// set up. One file holds the bank accounts, the payouts and the watcher's
// cursor.

export type Db = DatabaseSync;

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    pragma journal_mode = wal;

    -- A verified Nigerian bank account, registered by one smart account.
    -- id is the muxed ID: its Stellar address is M(payout account, id).
    create table if not exists bank_accounts (
      id text primary key,
      owner text not null,
      bank_code text not null,
      bank_name text not null,
      account_number text not null,
      account_name text not null,
      created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      unique (owner, bank_code, account_number)
    );
    create index if not exists idx_bank_accounts_owner on bank_accounts(owner);

    -- One row per stablecoin transfer into the payout account, keyed by the
    -- network's event id, so a transfer seen twice is only paid out once.
    create table if not exists payouts (
      event_id text primary key,
      tx_hash text not null,
      ledger integer not null,
      sender text not null,
      muxed_id text,
      bank_account_id text references bank_accounts(id),
      token text not null default 'USDC',
      amount text not null,
      status text not null,
      reason text,
      forward_tx_hash text,
      cowrypay_send_id text,
      naira_amount text,
      detail text,
      created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    create index if not exists idx_payouts_status on payouts(status);

    -- An EVM address on one chain, registered by one smart account. Like a
    -- bank account, id is the muxed ID of its Stellar address; USDC sent
    -- there is burned with CCTP and minted to evm_address.
    create table if not exists bridge_destinations (
      id text primary key,
      owner text not null,
      domain integer not null,
      evm_address text not null,
      created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      unique (owner, domain, evm_address)
    );
    create index if not exists idx_bridge_destinations_owner on bridge_destinations(owner);

    create table if not exists kv (key text primary key, value text not null);
  `);
  // Databases created before USDT0 support have no token column.
  const columns = db.prepare("pragma table_info(payouts)").all() as { name: string }[];
  if (!columns.some((c) => c.name === "token")) {
    db.exec("alter table payouts add column token text not null default 'USDC'");
  }
  if (!columns.some((c) => c.name === "bridge_destination_id")) {
    db.exec("alter table payouts add column bridge_destination_id text references bridge_destinations(id)");
    db.exec("alter table payouts add column mint_tx_hash text");
  }
  ensureWalletTable(db);
  ensureRelayTable(db);
  ensureBirthTable(db);
  return db;
}

export function getKv(db: Db, key: string): string | null {
  const row = db.prepare("select value from kv where key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setKv(db: Db, key: string, value: string): void {
  db.prepare("insert into kv (key, value) values (?, ?) on conflict(key) do update set value = excluded.value").run(key, value);
}

/**
 * Ties the database to one network. Testnet and mainnet data must never mix
 * (a testnet cursor breaks the mainnet watcher; a testnet wallet must not
 * look registered on mainnet), so opening another network's file throws.
 */
export function claimNetwork(db: Db, network: string): void {
  const stored = getKv(db, "network");
  if (stored && stored !== network) {
    throw new Error(`This database belongs to ${stored}, not ${network}. Use a different DB_PATH for each network.`);
  }
  if (!stored) setKv(db, "network", network);
}
