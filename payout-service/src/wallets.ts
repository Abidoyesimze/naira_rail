import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import type { Db } from "./db.js";

// Wallets created through the NairaRail relayer. A wallet in this table may
// register bank accounts, get payouts and have its fees paid.
//
// Sign-up is open, so to keep one person from draining the relayer:
// - each IP address may create a limited number of wallets (default 1);
// - a cap on new wallets per day across everyone, since IPs are easy to
//   change (VPNs, mobile data).
// IPs are stored as a keyed hash, never in the clear.

export function ensureWalletTable(db: Db): void {
  db.exec(`
    create table if not exists wallets (
      address text primary key,
      ip_key text,                -- HMAC of the creating IP (null for wallets from before)
      created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    create index if not exists idx_wallets_ip on wallets(ip_key);
  `);
  // Wallets created with the old invite codes stay registered.
  const hasInvites = db.prepare("select 1 from sqlite_master where type = 'table' and name = 'invites'").get();
  if (hasInvites) {
    db.exec(`
      insert or ignore into wallets (address, created_at)
        select wallet, coalesce(redeemed_at, created_at) from invites where wallet is not null;
    `);
  }
}

/**
 * The key an IP is counted under: IPv4 as is, IPv6 by its /64 (one home or
 * phone usually gets a whole /64), hashed with `secret` so the database
 * doesn't hold addresses. Null if `ip` isn't an IP address.
 */
export function ipKey(secret: Buffer | string, ip: string | undefined): string | null {
  if (!ip) return null;
  let value = ip.trim();
  if (value.startsWith("::ffff:") && isIP(value.slice(7)) === 4) value = value.slice(7);
  const version = isIP(value);
  if (version === 0) return null;
  if (version === 6) value = ipv6Prefix64(value);
  return createHmac("sha256", secret).update(value).digest("hex");
}

function ipv6Prefix64(ip: string): string {
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] : left;
  return groups
    .slice(0, 4)
    .map((g) => g.padStart(4, "0"))
    .join(":");
}

export function walletsFromIp(db: Db, key: string): number {
  const row = db.prepare("select count(*) as n from wallets where ip_key = ?").get(key) as { n: number };
  return Number(row.n);
}

export function walletsCreatedToday(db: Db): number {
  const row = db
    .prepare("select count(*) as n from wallets where created_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')")
    .get() as { n: number };
  return Number(row.n);
}

export function recordWallet(db: Db, address: string, key: string | null): void {
  db.prepare("insert or ignore into wallets (address, ip_key) values (?, ?)").run(address, key);
}

export function isRegisteredWallet(db: Db, wallet: string): boolean {
  return db.prepare("select 1 from wallets where address = ?").get(wallet) !== undefined;
}
