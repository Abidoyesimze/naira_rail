import { Address, hash, Keypair, rpc, StrKey, xdr } from "@stellar/stellar-sdk";
import type { Db } from "./db.js";

// Wallet birth records for the smart-account kit, for wallets this relayer
// created.
//
// When a browser has no local record of a wallet (another device, another
// browser, cleared storage), the kit asks an indexer for the wallet's "birth":
// the transaction that created it, its ledger and the code it was created
// with. It then checks every one of those against the chain itself, so the
// indexer is only a pointer and can't vouch for a wallet that isn't real.
//
// The public indexer (Mercury) sometimes has a wallet but not its birth, and
// then the kit refuses to connect. We already log the creation transaction of
// every wallet we pay for, so we answer that lookup ourselves. Everything else
// (unknown passkeys, contract details used to list rules) goes to the public
// indexer unchanged.

/** The kit's fixed default deployer (smart-account-kit DEFAULT_DEPLOYER_SEED). */
export const KIT_DEPLOYER = Keypair.fromRawEd25519Seed(hash(Buffer.from("openzeppelin-smart-account-kit"))).publicKey();

/** RPC keeps about 7 days of transactions; stop looking for births after that. */
const BIRTH_LOOKBACK = "-6 days";

export type IndexerRpc = Pick<rpc.Server, "getTransaction" | "getLatestLedger" | "getContractData">;

export interface Birth {
  wallet: string;
  txHash: string;
  ledger: number;
  wasmHash: string;
}

export function ensureBirthTable(db: Db): void {
  db.exec(`
    create table if not exists wallet_births (
      wallet text primary key,
      tx_hash text not null,
      ledger integer not null,
      wasm_hash text not null
    );
  `);
}

/** The wallet address the kit gives a passkey: deployer + sha256(credential id) as salt. */
export function walletForCredential(credentialId: Buffer, passphrase: string, deployer = KIT_DEPLOYER): string {
  return contractIdFrom(
    new xdr.ContractIdPreimageFromAddress({ address: Address.fromString(deployer).toScAddress(), salt: hash(credentialId) }),
    passphrase,
  );
}

function contractIdFrom(preimage: xdr.ContractIdPreimageFromAddress, passphrase: string): string {
  const full = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(passphrase)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(preimage),
    }),
  );
  return StrKey.encodeContract(hash(full.toXDR()));
}

/** The WASM hash a transaction created `wallet` with, or null if it didn't create it. */
export function creationWasmHash(envelope: xdr.TransactionEnvelope, wallet: string, passphrase: string): string | null {
  const tx =
    envelope.type === "envelopeTypeTxFeeBump"
      ? envelope.feeBump.tx.innerTx.v1.tx
      : envelope.type === "envelopeTypeTx"
        ? envelope.v1.tx
        : null;
  for (const op of tx?.operations ?? []) {
    if (op.body.type !== "invokeHostFunction") continue;
    const func = op.body.invokeHostFunctionOp.hostFunction;
    if (func.type !== "hostFunctionTypeCreateContractV2") continue;
    const { contractIdPreimage, executable } = func.createContractV2;
    if (contractIdPreimage.type !== "contractIdPreimageFromAddress") continue;
    if (contractIdFrom(contractIdPreimage.fromAddress, passphrase) !== wallet) continue;
    if (executable.type !== "contractExecutableWasm") continue;
    return hex(executable.wasmHash.value);
  }
  return null;
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

export function savedBirth(db: Db, wallet: string): Birth | null {
  const row = db.prepare("select wallet, tx_hash, ledger, wasm_hash from wallet_births where wallet = ?").get(wallet) as
    | { wallet: string; tx_hash: string; ledger: number; wasm_hash: string }
    | undefined;
  return row ? { wallet: row.wallet, txHash: row.tx_hash, ledger: Number(row.ledger), wasmHash: row.wasm_hash } : null;
}

/** Creation transactions we logged for `wallet` (normally one). */
function creationHashes(db: Db, wallet: string): string[] {
  const rows = db
    .prepare(`select hash from relay_log where kind = 'create' and wallet = ? and hash is not null order by id`)
    .all(wallet) as { hash: string }[];
  return rows.map((r) => r.hash);
}

/**
 * Finds and saves the birth of a wallet we created, from its logged creation
 * transaction(s). Null while the transaction isn't confirmed (or if none of
 * them created this wallet).
 */
export async function recordBirth(db: Db, server: IndexerRpc, passphrase: string, wallet: string): Promise<Birth | null> {
  const saved = savedBirth(db, wallet);
  if (saved) return saved;
  for (const txHash of creationHashes(db, wallet)) {
    const tx = await server.getTransaction(txHash);
    if (tx.status !== rpc.Api.GetTransactionStatus.SUCCESS) continue;
    const wasmHash = creationWasmHash(tx.envelopeXdr, wallet, passphrase);
    if (!wasmHash) continue;
    db.prepare("insert or ignore into wallet_births (wallet, tx_hash, ledger, wasm_hash) values (?, ?, ?, ?)").run(
      wallet,
      txHash,
      tx.ledger,
      wasmHash,
    );
    return savedBirth(db, wallet);
  }
  return null;
}

/** Saves births for recently created wallets while RPC still has their transactions. */
export async function recordNewBirths(db: Db, server: IndexerRpc, passphrase: string): Promise<number> {
  const wallets = db
    .prepare(
      `select distinct r.wallet as wallet from relay_log r
       left join wallet_births b on b.wallet = r.wallet
       where r.kind = 'create' and r.wallet is not null and b.wallet is null
         and r.created_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '${BIRTH_LOOKBACK}')`,
    )
    .all() as { wallet: string }[];
  let saved = 0;
  for (const { wallet } of wallets) {
    if (await recordBirth(db, server, passphrase, wallet)) saved += 1;
  }
  return saved;
}

/** The code a wallet runs now (its instance's WASM hash), or null if it has none. */
async function currentWasmHash(server: IndexerRpc, wallet: string): Promise<string | null> {
  try {
    const entry = await server.getContractData(wallet, xdr.ScVal.scvLedgerKeyContractInstance(), rpc.Durability.Persistent);
    if (entry.val.type !== "contractData" || entry.val.contractData.val.type !== "scvContractInstance") return null;
    const executable = entry.val.contractData.val.instance.executable;
    return executable.type === "contractExecutableWasm" ? hex(executable.wasmHash.value) : null;
  } catch {
    return null;
  }
}

/**
 * The kit's schema-2 credential lookup (GET /api/lookup/:credentialId) for a
 * wallet we created, or null when the passkey's wallet isn't one of ours or
 * its birth isn't known yet: the caller then asks the public indexer.
 */
export async function lookupCredential(
  db: Db,
  server: IndexerRpc,
  passphrase: string,
  credentialHex: string,
): Promise<Record<string, unknown> | null> {
  const id = credentialHex.toLowerCase();
  if (!/^(?:[0-9a-f]{2})+$/.test(id)) return null;
  const wallet = walletForCredential(Buffer.from(id, "hex"), passphrase);
  const birth = await recordBirth(db, server, passphrase, wallet);
  if (!birth) return null;
  const current = await currentWasmHash(server, wallet);
  if (!current) return null;
  // Our records are written when we relay the creation, so they're complete
  // up to now; the kit requires this to be at least the ledger it saw first.
  const { sequence } = await server.getLatestLedger();
  return {
    credentialId: id,
    contracts: [
      {
        contract_id: wallet,
        birth_wasm_hash: birth.wasmHash,
        creation_transaction_hash: birth.txHash,
        creation_ledger: birth.ledger,
        current_wasm_hash: current,
        first_seen_ledger: birth.ledger,
        derived_address: true,
        collision: false,
        incomplete: false,
      },
    ],
    count: 1,
    schema: 2,
    complete: true,
    indexed_through_ledger: Math.max(sequence, birth.ledger),
  };
}
