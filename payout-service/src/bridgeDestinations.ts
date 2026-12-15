import { StrKey } from "@stellar/stellar-sdk";
import { bankAddress, newMuxedId } from "./bankAddress.js";
import type { Db } from "./db.js";
import { RegistrationError } from "./bankAccounts.js";

// A bridge address works like a bank address: the payout account plus a
// muxed ID. USDC that arrives at it is burned through Circle's CCTP and
// minted to one EVM address on one chain, registered here by the wallet.
//
// The owner approves the bridge address for the agent on-chain, the same
// way as a bank account (recipient guard + daily spending limit), so the
// agent can only bridge to addresses its owner approved.

export const BRIDGE_CHAINS = [
  { name: "Ethereum", domain: 0 },
  { name: "Arbitrum", domain: 3 },
  { name: "Base", domain: 6 },
] as const;
export type BridgeChain = (typeof BRIDGE_CHAINS)[number]["name"];

export interface BridgeDestination {
  id: string;
  owner: string;
  chain: BridgeChain;
  domain: number;
  /** 0x… on the destination chain, lowercase. */
  evmAddress: string;
  createdAt: string;
}

export function registerBridgeDestination(
  deps: { db: Db; isRegistered: (owner: string) => boolean },
  input: { owner: string; chain: string; evmAddress: string },
): BridgeDestination {
  if (!StrKey.isValidContract(input.owner)) throw new RegistrationError("owner must be the wallet's C... address");
  if (!deps.isRegistered(input.owner)) throw new RegistrationError("This wallet wasn't created through NairaRail.");
  const chain = BRIDGE_CHAINS.find((c) => c.name === input.chain);
  if (!chain) throw new RegistrationError(`chain must be one of ${BRIDGE_CHAINS.map((c) => c.name).join(", ")}`);
  if (!/^0x[0-9a-fA-F]{40}$/.test(input.evmAddress)) throw new RegistrationError("Enter an EVM address: 0x followed by 40 hex digits.");
  if (/^0x0{40}$/.test(input.evmAddress)) throw new RegistrationError("That's the zero address; USDC sent there is lost.");
  const evmAddress = input.evmAddress.toLowerCase();

  const existing = deps.db
    .prepare("select * from bridge_destinations where owner = ? and domain = ? and evm_address = ?")
    .get(input.owner, chain.domain, evmAddress) as Record<string, unknown> | undefined;
  if (existing) return toDestination(existing);

  const count = deps.db.prepare("select count(*) as n from bridge_destinations where owner = ?").get(input.owner) as { n: number };
  if (Number(count.n) >= 20) throw new RegistrationError("A wallet can register up to 20 bridge addresses.");

  const id = newMuxedId();
  deps.db
    .prepare("insert into bridge_destinations (id, owner, domain, evm_address) values (?, ?, ?, ?)")
    .run(id, input.owner, chain.domain, evmAddress);
  return findBridgeDestination(deps.db, id)!;
}

export function findBridgeDestination(db: Db, id: string): BridgeDestination | null {
  const row = db.prepare("select * from bridge_destinations where id = ?").get(id) as Record<string, unknown> | undefined;
  return row ? toDestination(row) : null;
}

export function listBridgeDestinations(db: Db, owner: string): BridgeDestination[] {
  const rows = db.prepare("select * from bridge_destinations where owner = ? order by created_at").all(owner) as Record<string, unknown>[];
  return rows.map(toDestination);
}

export function publicBridgeDestination(payoutAccount: string, d: BridgeDestination) {
  return {
    id: d.id,
    address: bankAddress(payoutAccount, d.id),
    chain: d.chain,
    evmAddress: d.evmAddress,
    createdAt: d.createdAt,
  };
}

function toDestination(row: Record<string, unknown>): BridgeDestination {
  const domain = Number(row.domain);
  return {
    id: row.id as string,
    owner: row.owner as string,
    chain: BRIDGE_CHAINS.find((c) => c.domain === domain)!.name,
    domain,
    evmAddress: row.evm_address as string,
    createdAt: row.created_at as string,
  };
}
