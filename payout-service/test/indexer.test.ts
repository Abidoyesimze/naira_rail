import type { AddressInfo } from "node:net";
import { Account, Address, hash, Keypair, Networks, Operation, rpc, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { creationWasmHash, KIT_DEPLOYER, lookupCredential, recordNewBirths, savedBirth, walletForCredential, type IndexerRpc } from "../src/indexer.js";
import { createServer, type ServerDeps } from "../src/server.js";
import { fakeRail, PAYOUT } from "./helpers.js";

const PASSPHRASE = Networks.PUBLIC;
const WASM = "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";
const CREDENTIAL = "bf70f28cf8ffbd93e17cb38266b22fa7";
const TX_HASH = "1dc86cd7fc8f3c694d6a21ad232621b2af3719f06653fb4d51a37c5d3a3f257a";

/** The transaction the kit sends to create a wallet for `credential`. */
function creationEnvelope(credential: string, wasm = WASM): xdr.TransactionEnvelope {
  const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), "1"), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(
      Operation.createCustomContract({
        address: Address.fromString(KIT_DEPLOYER),
        wasmHash: Buffer.from(wasm, "hex"),
        salt: hash(Buffer.from(credential, "hex")),
      }),
    )
    .setTimeout(30)
    .build();
  return tx.toEnvelope();
}

function fakeRpc(opts: { found?: boolean; ledger?: number; envelope?: xdr.TransactionEnvelope } = {}) {
  const calls = { getTransaction: 0 };
  const instance = xdr.ScVal.scvContractInstance(
    new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(WASM, "hex") as never), storage: null }),
  );
  const server = {
    getTransaction: async () => {
      calls.getTransaction += 1;
      if (opts.found === false) return { status: rpc.Api.GetTransactionStatus.NOT_FOUND } as never;
      return { status: rpc.Api.GetTransactionStatus.SUCCESS, ledger: opts.ledger ?? 65945439, envelopeXdr: opts.envelope ?? creationEnvelope(CREDENTIAL) } as never;
    },
    getLatestLedger: async () => ({ sequence: 65945500 }) as never,
    getContractData: async () => ({ val: xdr.LedgerEntryData.contractData({ val: instance } as never) }) as never,
  } as IndexerRpc;
  return { server, calls };
}

function dbWithCreation(wallet: string, txHash = TX_HASH) {
  const db = openDb(":memory:");
  db.prepare("insert into relay_log (wallet, kind, hash) values (?, 'create', ?)").run(wallet, txHash);
  return db;
}

const WALLET = "CBJG54WSM26JLHFBWJBEXTPG2VTLNZ7PK7LKY6JUOMWXCUV52DNP2XM5";

describe("wallet births", () => {
  it("derives the same wallet address as the kit (mainnet vector)", () => {
    expect(walletForCredential(Buffer.from(CREDENTIAL, "hex"), PASSPHRASE)).toBe(WALLET);
  });

  it("reads the WASM hash only from the transaction that created that wallet", () => {
    expect(creationWasmHash(creationEnvelope(CREDENTIAL), WALLET, PASSPHRASE)).toBe(WASM);
    expect(creationWasmHash(creationEnvelope("00ff"), WALLET, PASSPHRASE)).toBeNull();
  });

  it("answers the kit's lookup for a wallet we created, and remembers its birth", async () => {
    const db = dbWithCreation(WALLET);
    const { server, calls } = fakeRpc();
    const answer = await lookupCredential(db, server, PASSPHRASE, CREDENTIAL.toUpperCase());
    expect(answer).toEqual({
      credentialId: CREDENTIAL,
      contracts: [
        {
          contract_id: WALLET,
          birth_wasm_hash: WASM,
          creation_transaction_hash: TX_HASH,
          creation_ledger: 65945439,
          current_wasm_hash: WASM,
          first_seen_ledger: 65945439,
          derived_address: true,
          collision: false,
          incomplete: false,
        },
      ],
      count: 1,
      schema: 2,
      complete: true,
      indexed_through_ledger: 65945500,
    });
    await lookupCredential(db, server, PASSPHRASE, CREDENTIAL);
    expect(calls.getTransaction).toBe(1);
  });

  it("leaves other passkeys to the public indexer", async () => {
    const db = dbWithCreation(WALLET);
    expect(await lookupCredential(db, fakeRpc().server, PASSPHRASE, "0b5c67b176e2933b4d0d805922138e8c")).toBeNull();
    expect(await lookupCredential(db, fakeRpc().server, PASSPHRASE, "not-hex")).toBeNull();
  });

  it("says nothing until the creation transaction is confirmed", async () => {
    const db = dbWithCreation(WALLET);
    expect(await lookupCredential(db, fakeRpc({ found: false }).server, PASSPHRASE, CREDENTIAL)).toBeNull();
    expect(savedBirth(db, WALLET)).toBeNull();
  });

  it("saves births of new wallets in the background", async () => {
    const db = dbWithCreation(WALLET);
    expect(await recordNewBirths(db, fakeRpc().server, PASSPHRASE)).toBe(1);
    expect(savedBirth(db, WALLET)).toMatchObject({ txHash: TX_HASH, ledger: 65945439, wasmHash: WASM });
    expect(await recordNewBirths(db, fakeRpc().server, PASSPHRASE)).toBe(0);
  });
});

describe("/indexer", () => {
  let close: (() => void) | null = null;
  afterEach(() => close?.());

  async function start(own: Record<string, unknown> | null) {
    const upstream: string[] = [];
    const deps: ServerDeps = {
      db: openDb(":memory:"),
      rail: fakeRail().rail,
      payoutAccount: PAYOUT,
      isRegistered: () => true,
      mode: "live",
      network: "mainnet",
      tokens: [],
      rpcUrl: "https://rpc.example",
      relay: null,
      agentPublicKey: null,
      ipKey: () => null,
      indexer: { lookupCredential: async () => own, upstreamUrl: "https://indexer.example/rest" },
      fetchImpl: (async (url: string) => {
        upstream.push(url);
        return new Response(JSON.stringify({ from: "upstream" }), { status: 200 });
      }) as typeof fetch,
    };
    const server = createServer(deps).listen(0);
    await new Promise((r) => server.once("listening", r));
    close = () => server.close();
    return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/indexer`, upstream };
  }

  it("answers lookups for our own wallets itself", async () => {
    const { base, upstream } = await start({ schema: 2, complete: true });
    expect(await (await fetch(`${base}/api/lookup/${CREDENTIAL}`)).json()).toEqual({ schema: 2, complete: true });
    expect(upstream).toEqual([]);
  });

  it("forwards everything else to the public indexer", async () => {
    const { base, upstream } = await start(null);
    expect(await (await fetch(`${base}/api/lookup/${CREDENTIAL}`)).json()).toEqual({ from: "upstream" });
    await fetch(`${base}/api/contract/${WALLET}`);
    expect(upstream).toEqual([`https://indexer.example/rest/api/lookup/${CREDENTIAL}`, `https://indexer.example/rest/api/contract/${WALLET}`]);
  });

  it("forwards only the indexer API", async () => {
    const { base, upstream } = await start(null);
    expect((await fetch(`${base}/other`)).status).toBe(404);
    expect(upstream).toEqual([]);
  });
});
