import { Account, Address, Keypair, Operation, rpc, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { inclusionFee } from "./stellar/fees.js";
import type { Db } from "./db.js";
import { recordWallet, walletsCreatedToday, walletsFromIp } from "./wallets.js";

// Fee relayer for the NairaRail app, speaking the smart-account kit's relayer
// protocol: the browser posts { func, auth } (base64 XDR), we wrap it in a
// transaction whose source is our sponsor account, simulate, sign and send.
//
// The sponsor pays fees, so it only pays for NairaRail's own traffic:
// - creating a wallet from the NairaRail account WASM, up to a set number
//   per IP address and a cap per day across everyone;
// - calls authorized only by wallets created here, to the wallet itself or
//   to the NairaRail token and policy contracts.
// Anything else is refused before it costs anything.

export interface RelayRequest {
  func?: unknown;
  auth?: unknown;
}

export type RelayResponse =
  | { success: true; data: { hash: string; status: string } }
  | { success: false; error: string; message: string };

export interface RelayerOptions {
  db: Db;
  server: Pick<rpc.Server, "getAccount" | "simulateTransaction" | "sendTransaction"> & Partial<Pick<rpc.Server, "getFeeStats">>;
  passphrase: string;
  sponsor: Keypair;
  /** Hex WASM hash new wallets must use. */
  accountWasmHash: string;
  /** Contracts registered wallets may call besides themselves. */
  allowedTargets: string[];
  isRegistered: (wallet: string) => boolean;
  /** Wallets one IP address may create. */
  walletsPerIp?: number;
  /** New wallets per rolling day, across everyone. */
  maxNewWalletsPerDay?: number;
  /** Calls per wallet per day. */
  dailyCallLimit?: number;
}

type Decision =
  | { kind: "create"; ipKey: string }
  | { kind: "invoke"; wallets: string[] }
  | { kind: "refuse"; reason: string };

/**
 * The address an authorization is signed by. Simulation now returns V2
 * address credentials (same fields, newer signature format) as well as the
 * original kind; both are accepted. Source-account credentials (signed by
 * the fee payer, i.e. us) and delegated ones are not: null.
 */
export function authorizer(credentials: xdr.SorobanCredentials): string | null {
  if (credentials.type === "sorobanCredentialsAddress") return Address.fromScAddress(credentials.address.address).toString();
  if (credentials.type === "sorobanCredentialsAddressV2") return Address.fromScAddress(credentials.addressV2.address).toString();
  return null;
}

/** Decides whether a request is ours to pay for. Pure apart from DB reads. */
export function decide(
  options: Pick<RelayerOptions, "db" | "accountWasmHash" | "allowedTargets" | "isRegistered" | "walletsPerIp" | "maxNewWalletsPerDay">,
  func: xdr.HostFunction,
  auth: xdr.SorobanAuthorizationEntry[],
  /** Keyed hash of the caller's IP (see wallets.ts), or null if unknown. */
  ipKey: string | null,
): Decision {
  if (func.type === "hostFunctionTypeCreateContractV2") {
    // XDR of ContractExecutable::Wasm(hash): a 4-byte zero tag, then the hash.
    if (func.createContractV2.executable.toXDR("hex") !== `00000000${options.accountWasmHash}`) {
      return { kind: "refuse", reason: "Only NairaRail wallets can be created here." };
    }
    const createRefusal = canCreate(options, ipKey);
    if (createRefusal) return { kind: "refuse", reason: createRefusal };
    return { kind: "create", ipKey: ipKey! };
  }

  if (func.type !== "hostFunctionTypeInvokeContract") {
    return { kind: "refuse", reason: "Unsupported operation." };
  }
  const target = Address.fromScAddress(func.invokeContract.contractAddress).toString();
  const wallets = auth.map((entry) => authorizer(entry.credentials));
  if (wallets.length === 0 || wallets.some((w) => w === null)) {
    return { kind: "refuse", reason: "Every authorization must come from a NairaRail wallet." };
  }
  const unique = [...new Set(wallets as string[])];
  const unknown = unique.find((w) => !options.isRegistered(w));
  if (unknown) return { kind: "refuse", reason: `${unknown} wasn't created through NairaRail.` };
  if (!unique.includes(target) && !options.allowedTargets.includes(target)) {
    return { kind: "refuse", reason: "That contract isn't part of NairaRail." };
  }
  return { kind: "invoke", wallets: unique };
}

/** Why this IP can't get a new wallet right now, or null if it can. */
function canCreate(
  options: Pick<RelayerOptions, "db" | "walletsPerIp" | "maxNewWalletsPerDay">,
  ipKey: string | null,
): string | null {
  if (!ipKey) return "Couldn't tell where this request came from.";
  const perIp = options.walletsPerIp ?? 1;
  if (walletsFromIp(options.db, ipKey) >= perIp) {
    return perIp === 1
      ? "A NairaRail wallet was already created from this network. Sign in to it with your passkey instead."
      : `This network has already created ${perIp} NairaRail wallets.`;
  }
  if (walletsCreatedToday(options.db) >= (options.maxNewWalletsPerDay ?? 50)) {
    return "NairaRail has reached today's limit for new wallets. Please try again tomorrow.";
  }
  return null;
}

export function ensureRelayTable(db: Db): void {
  db.exec(`
    create table if not exists relay_log (
      id integer primary key autoincrement,
      wallet text,
      kind text not null,
      hash text,
      created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    create index if not exists idx_relay_log_wallet on relay_log(wallet, created_at);
  `);
}

function callsToday(db: Db, wallet: string): number {
  const row = db
    .prepare("select count(*) as n from relay_log where wallet = ? and created_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')")
    .get(wallet) as { n: number };
  return Number(row.n);
}

function refuse(error: string, message: string): RelayResponse {
  return { success: false, error, message };
}

export function createRelayer(options: RelayerOptions) {
  const limit = options.dailyCallLimit ?? 200;
  // One transaction at a time: they all share the sponsor's sequence number.
  let queue: Promise<unknown> = Promise.resolve();

  async function submit(func: xdr.HostFunction, auth: xdr.SorobanAuthorizationEntry[]) {
    const source = await options.server.getAccount(options.sponsor.publicKey());
    const tx = new TransactionBuilder(new Account(source.accountId(), source.sequenceNumber()), {
      fee: await inclusionFee(options.server),
      networkPassphrase: options.passphrase,
    })
      .addOperation(Operation.invokeHostFunction({ func, auth }))
      .setTimeout(60)
      .build();
    const sim = await options.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) return { error: sim.error } as const;
    const prepared = rpc.assembleTransaction(tx, sim).build();
    prepared.sign(options.sponsor);
    const sent = await options.server.sendTransaction(prepared);
    if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
      return { error: `Network refused the transaction (${sent.status})` } as const;
    }
    const retval = rpc.Api.isSimulationSuccess(sim) && sim.result ? sim.result.retval : null;
    return { hash: sent.hash, status: sent.status, retval } as const;
  }

  async function handle(body: RelayRequest, ipKey: string | null): Promise<RelayResponse> {
    if (typeof body.func !== "string" || !Array.isArray(body.auth) || body.auth.some((a) => typeof a !== "string")) {
      return refuse("INVALID_PARAMS", "Expected { func, auth } as base64 XDR.");
    }
    let func: xdr.HostFunction;
    let auth: xdr.SorobanAuthorizationEntry[];
    try {
      func = xdr.HostFunction.fromXDR(body.func, "base64");
      auth = (body.auth as string[]).map((a) => xdr.SorobanAuthorizationEntry.fromXDR(a, "base64"));
    } catch {
      return refuse("INVALID_XDR", "Couldn't decode the transaction.");
    }

    const decision = decide(options, func, auth, ipKey);
    if (decision.kind === "refuse") return refuse("UNAUTHORIZED", decision.reason);
    if (decision.kind === "invoke" && decision.wallets.some((w) => callsToday(options.db, w) >= limit)) {
      return refuse("POOL_CAPACITY", "Daily transaction limit reached for this wallet. Try again tomorrow.");
    }

    // Check, submit and record all inside the queue, so two requests from
    // one IP can't both get past the limit.
    const run = queue.then(async () => {
      if (decision.kind === "create") {
        const refusal = canCreate(options, decision.ipKey);
        if (refusal) return { error: refusal } as const;
      }
      const sent = await submit(func, auth);
      if (decision.kind === "create" && !("error" in sent)) {
        // The constructor's return value is the new wallet's address.
        const wallet = sent.retval ? (scValToNative(sent.retval) as string) : null;
        if (wallet) recordWallet(options.db, wallet, decision.ipKey);
        options.db.prepare("insert into relay_log (wallet, kind, hash) values (?, 'create', ?)").run(wallet, sent.hash);
      }
      return sent;
    });
    queue = run.catch(() => undefined);
    let result: Awaited<ReturnType<typeof submit>>;
    try {
      result = await run;
    } catch (err) {
      return refuse("ONCHAIN_FAILED", err instanceof Error ? err.message : "Submission failed");
    }
    if ("error" in result) return refuse("SIMULATION_FAILED", result.error ?? "Simulation failed");

    if (decision.kind === "invoke") {
      for (const w of decision.wallets) {
        options.db.prepare("insert into relay_log (wallet, kind, hash) values (?, 'invoke', ?)").run(w, result.hash);
      }
    }
    return { success: true, data: { hash: result.hash, status: result.status } };
  }

  return { handle };
}
