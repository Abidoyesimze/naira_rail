import { rpc } from "@stellar/stellar-sdk";
import { isRegistered, loadConfig } from "./config.js";
import { ipKey, isRegisteredWallet } from "./wallets.js";
import { createRelayer } from "./relay.js";
import { lookupCredential, recordNewBirths } from "./indexer.js";
import { claimNetwork, openDb } from "./db.js";
import { markInFlightForReview, processPending, type PayoutDeps } from "./payouts.js";
import { createCowryPayRail } from "./rail/cowrypay.js";
import { createMockRail } from "./rail/mock.js";
import type { PayoutRail } from "./rail/types.js";
import { createServer } from "./server.js";
import { createBurner, createIris, TOKEN_MESSENGER_MINTER } from "./stellar/cctp.js";
import { createForwarder } from "./stellar/forward.js";
import { pollTransfers } from "./stellar/watcher.js";

const config = loadConfig();
const db = openDb(config.dbPath);
claimNetwork(db, config.stellar.network);
const payoutAccount = config.payout.publicKey();

const rail: PayoutRail =
  config.mode === "live"
    ? createCowryPayRail({
        apiUrl: config.cowrypay.apiUrl!,
        supabaseUrl: config.cowrypay.supabaseUrl!,
        supabaseAnonKey: config.cowrypay.supabaseAnonKey!,
        email: config.cowrypay.email!,
        password: config.cowrypay.password!,
        pin: config.cowrypay.pin!,
      })
    : createMockRail({ cowrypayApiUrl: config.cowrypay.apiUrl });

const registered = (owner: string) => isRegistered(config, (w) => isRegisteredWallet(db, w), owner);

// Wallet code and contracts the relayer will pay fees for (see
// deployments/mainnet.json).
const ACCOUNT_WASM_HASH = "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";
const RECIPIENT_GUARD = "CA4EOFYFKIHPTPZ6QTLVC2DI4KVEPZFJS4C6WVYWEHALE5QZK4DLHXSV";
const SPENDING_LIMIT = "CDB2CVES2QMAL73US4EEAM43B4V3MBEP4K6I2UM7XZ25O4GGQE5CY3UG";
const BRIDGE_GUARD = "CDQJ5V5DVKSU62XUGEO2C6W4XIZ5D72RWBKBIB5WSXMJUH7MCNBGGNDO";

const stellarRpc = new rpc.Server(config.stellar.rpcUrl);

const relayer = config.relayer
  ? createRelayer({
      db,
      server: stellarRpc,
      passphrase: config.stellar.passphrase,
      sponsor: config.relayer,
      accountWasmHash: ACCOUNT_WASM_HASH,
      // The agent's direct bridge burns call Circle's TokenMessengerMinter;
      // the wallet's bridge-guard policy decides whether a burn is allowed.
      allowedTargets: [
        ...config.stellar.tokens.map((t) => t.contract),
        RECIPIENT_GUARD,
        SPENDING_LIMIT,
        BRIDGE_GUARD,
        TOKEN_MESSENGER_MINTER[config.stellar.network],
      ],
      isRegistered: registered,
      walletsPerIp: config.walletsPerIp,
      maxNewWalletsPerDay: config.maxNewWalletsPerDay,
    })
  : null;

const deps: PayoutDeps = {
  db,
  rail,
  forwarder: createForwarder({
    horizonUrl: config.stellar.horizonUrl,
    passphrase: config.stellar.passphrase,
    payout: config.payout,
    tokens: config.stellar.tokens,
  }),
  isRegistered: registered,
  minPayoutUsd: 1,
  creditTimeoutMs: 120_000,
  // USDC sent to a bridge address is burned from the payout account with
  // Circle's CCTP and minted on the destination chain.
  bridge: {
    burner: createBurner({
      rpcUrl: config.stellar.rpcUrl,
      passphrase: config.stellar.passphrase,
      payout: config.payout,
      usdc: config.stellar.tokens.find((t) => t.symbol === "USDC")!.contract,
      tokenMessengerMinter: TOKEN_MESSENGER_MINTER[config.stellar.network],
    }),
    iris: createIris(config.stellar.network === "mainnet" ? "https://iris-api.circle.com" : "https://iris-api-sandbox.circle.com"),
  },
};

const reviewed = markInFlightForReview(db);
if (reviewed > 0) console.warn(`[payouts] ${reviewed} payout(s) were mid-step at shutdown and need review`);

createServer({
  db,
  rail,
  payoutAccount,
  isRegistered: registered,
  mode: config.mode,
  network: config.stellar.network,
  tokens: config.stellar.tokens,
  rpcUrl: config.stellar.rpcUrl,
  relay: relayer ? relayer.handle : null,
  agentPublicKey: config.agentPublicKey,
  indexer: {
    lookupCredential: (credentialHex) => lookupCredential(db, stellarRpc, config.stellar.passphrase, credentialHex),
    upstreamUrl: config.stellar.indexerUrl,
  },
  // IPs are counted as an HMAC keyed by the relayer's secret, so the
  // database never holds a readable address.
  ipKey: (ip) => (config.relayer ? ipKey(Buffer.from(config.relayer.rawSecretKey()), ip) : null),
  trustProxy: config.trustProxy,
}).listen(
  config.port,
  () => {
    console.log(`[nairarail] payout service on :${config.port} (${config.mode}, ${config.stellar.network})`);
    console.log(`[nairarail] payout account ${payoutAccount}`);
  },
);

// One loop: pick up new transfers, then advance payouts. Sequential on
// purpose, so a payout is never worked on twice at the same time.
async function tick(): Promise<void> {
  try {
    const found = await pollTransfers({
      db,
      rpcUrl: config.stellar.rpcUrl,
      tokens: config.stellar.tokens,
      payoutAccount,
      startLedger: config.stellar.startLedger,
    });
    if (found > 0) console.log(`[watcher] ${found} new transfer(s)`);
    await processPending(deps);
  } catch (err) {
    console.error("[nairarail] tick failed:", err);
  } finally {
    setTimeout(tick, config.stellar.pollIntervalMs);
  }
}
void tick();

// Save each new wallet's birth (creation ledger and code) while RPC still has
// its transaction, so /indexer can answer for it from any device later.
async function birthTick(): Promise<void> {
  try {
    const saved = await recordNewBirths(db, stellarRpc, config.stellar.passphrase);
    if (saved > 0) console.log(`[indexer] saved ${saved} wallet birth(s)`);
  } catch (err) {
    console.warn("[indexer] couldn't save wallet births:", err instanceof Error ? err.message : err);
  } finally {
    setTimeout(birthTick, 30_000);
  }
}
void birthTick();
