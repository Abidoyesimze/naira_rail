import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { bankAddress } from "./bankAddress.js";
import { listBankAccounts, registerBankAccount, RegistrationError, type BankAccount } from "./bankAccounts.js";
import { listBridgeDestinations, publicBridgeDestination, registerBridgeDestination } from "./bridgeDestinations.js";
import type { Db } from "./db.js";
import { listPayoutsForOwner } from "./payouts.js";
import type { RelayRequest, RelayResponse } from "./relay.js";
import type { PayoutRail } from "./rail/types.js";
import type { StellarToken } from "./tokens.js";

// The HTTP API the app and the agent use. No endpoint moves money by itself:
// payouts only happen when USDC or USDT0 arrives on-chain at a bank address,
// and /relay only pays the fee for transactions a wallet already signed.

export interface ServerDeps {
  db: Db;
  rail: PayoutRail;
  payoutAccount: string;
  isRegistered: (owner: string) => boolean;
  mode: "mock" | "live";
  network: string;
  tokens: readonly StellarToken[];
  /** Stellar RPC the /rpc proxy forwards to (keeps the provider key server-side). */
  rpcUrl: string;
  relay: ((body: RelayRequest, ipKey: string | null) => Promise<RelayResponse>) | null;
  /** Keyed hash of a caller IP (wallets.ts ipKey with the server's secret). */
  ipKey: (ip: string | undefined) => string | null;
  /** Reverse proxies in front of the service, for reading the caller's IP. */
  trustProxy?: number;
  agentPublicKey: string | null;
  /**
   * Wallet lookups for the smart-account kit (see indexer.ts): births of
   * wallets we created are answered here, everything else goes to upstreamUrl.
   */
  indexer?: {
    lookupCredential: (credentialHex: string) => Promise<Record<string, unknown> | null>;
    upstreamUrl: string | null;
  };
  fetchImpl?: typeof fetch;
}

// Read-only RPC methods the app needs. Sending goes through /relay.
const RPC_METHODS = new Set([
  "getHealth",
  "getNetwork",
  "getLatestLedger",
  "getLedgerEntries",
  "getTransaction",
  "getEvents",
  "getFeeStats",
  "getVersionInfo",
  "simulateTransaction",
]);

const RegisterSchema = z.object({
  owner: z.string(),
  bankCode: z.string().min(1),
  accountNumber: z.string(),
});

const BridgeDestinationSchema = z.object({
  owner: z.string(),
  chain: z.string(),
  evmAddress: z.string(),
});

const OwnerQuery = z.object({ owner: z.string().min(1) });

// Account numbers are shown masked: the owner already knows them, and the
// dashboard may be on screen during a demo.
function publicBankAccount(payoutAccount: string, account: BankAccount) {
  return {
    id: account.id,
    address: bankAddress(payoutAccount, account.id),
    bankCode: account.bankCode,
    bankName: account.bankName,
    accountNumber: `******${account.accountNumber.slice(-4)}`,
    accountName: account.accountName,
    createdAt: account.createdAt,
  };
}

export function createServer(deps: ServerDeps) {
  const app = express();
  // Behind a proxy (Railway), req.ip comes from X-Forwarded-For, trusting
  // only as many hops as there are proxies so callers can't fake it.
  app.set("trust proxy", deps.trustProxy ?? 0);
  app.use(express.json({ limit: "256kb" }));
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader("access-control-allow-origin", "*");
    // The Stellar SDK (/rpc) and smart-account-kit's relayer client (/relay) send
    // X-Client-Name and X-Client-Version; without them here the browser's preflight fails.
    res.setHeader("access-control-allow-headers", "content-type, x-client-name, x-client-version");
    res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
    if (req.method === "OPTIONS") {
      res.sendStatus(204);
      return;
    }
    next();
  });

  app.get("/health", (_req, res) => {
    res.json({ ok: true, mode: deps.mode, network: deps.network, payoutAccount: deps.payoutAccount, rail: deps.rail.kind, tokens: deps.tokens });
  });

  app.post("/rpc", async (req, res) => {
    const body = req.body as { jsonrpc?: string; id?: unknown; method?: unknown };
    if (typeof body?.method !== "string" || !RPC_METHODS.has(body.method)) {
      res.json({ jsonrpc: "2.0", id: body?.id ?? null, error: { code: -32601, message: "Method not available here" } });
      return;
    }
    try {
      const upstream = await (deps.fetchImpl ?? fetch)(deps.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      res.status(upstream.status).type("application/json").send(await upstream.text());
    } catch {
      res.status(502).json({ jsonrpc: "2.0", id: body.id ?? null, error: { code: -32603, message: "RPC unavailable" } });
    }
  });

  app.post("/relay", async (req, res) => {
    if (!deps.relay) {
      res.status(503).json({ success: false, error: "UNAVAILABLE", message: "Fee sponsoring is off on this server." });
      return;
    }
    const result = await deps.relay(req.body as RelayRequest, deps.ipKey(req.ip));
    res.status(result.success ? 200 : 400).json(result);
  });

  // The kit's indexer API, read-only. Its requests carry no custom headers,
  // so the CORS headers above cover them.
  app.use("/indexer", async (req, res, next) => {
    if (req.method !== "GET" || !deps.indexer) {
      next();
      return;
    }
    const path = req.path;
    if (!/^\/api\/[A-Za-z0-9/_-]+$/.test(path)) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const credential = /^\/api\/lookup\/([0-9a-fA-F]+)$/.exec(path)?.[1];
    if (credential) {
      try {
        const own = await deps.indexer.lookupCredential(credential);
        if (own) {
          res.json(own);
          return;
        }
      } catch (err) {
        console.warn("[indexer] own lookup failed, asking upstream:", err instanceof Error ? err.message : err);
      }
    }
    if (!deps.indexer.upstreamUrl) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    try {
      const upstream = await (deps.fetchImpl ?? fetch)(`${deps.indexer.upstreamUrl}${path}`, {
        headers: { accept: "application/json" },
      });
      res.status(upstream.status).type("application/json").send(await upstream.text());
    } catch {
      res.status(502).json({ error: "Indexer unavailable" });
    }
  });

  app.get("/agent", (_req, res) => {
    res.json({ publicKey: deps.agentPublicKey });
  });

  // Every bank Nomba can pay out to.
  app.get("/banks", async (_req, res) => {
    try {
      res.json({ banks: await deps.rail.listBanks() });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : "Couldn't load banks" });
    }
  });

  // Naira per dollar for one token: a preview for showing amounts, not a
  // locked quote.
  app.get("/rate", async (req, res) => {
    const token = deps.tokens.find((t) => t.symbol === req.query.token);
    if (!token) {
      res.status(400).json({ error: `token must be one of ${deps.tokens.map((t) => t.symbol).join(", ")}` });
      return;
    }
    try {
      res.json({ token: token.symbol, ngnPerUnit: await deps.rail.nairaRate(token.symbol), mock: deps.rail.kind === "mock" });
    } catch {
      res.json({ token: token.symbol, ngnPerUnit: null, mock: deps.rail.kind === "mock" });
    }
  });

  app.post("/bank-accounts", async (req, res) => {
    const parsed = RegisterSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "invalid request" });
      return;
    }
    try {
      const account = await registerBankAccount(deps, parsed.data);
      res.status(201).json({ bankAccount: publicBankAccount(deps.payoutAccount, account) });
    } catch (err) {
      if (err instanceof RegistrationError) {
        res.status(400).json({ error: err.message });
        return;
      }
      res.status(502).json({ error: "Couldn't register the bank account right now." });
    }
  });

  app.get("/bank-accounts", (req, res) => {
    const parsed = OwnerQuery.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "owner is required" });
      return;
    }
    const accounts = listBankAccounts(deps.db, parsed.data.owner);
    res.json({ bankAccounts: accounts.map((a) => publicBankAccount(deps.payoutAccount, a)) });
  });

  // Bridge addresses: send USDC to one and it is minted to evmAddress on chain.
  app.post("/bridge-destinations", (req, res) => {
    const parsed = BridgeDestinationSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "invalid request" });
      return;
    }
    try {
      const destination = registerBridgeDestination(deps, parsed.data);
      res.status(201).json({ bridgeDestination: publicBridgeDestination(deps.payoutAccount, destination) });
    } catch (err) {
      if (err instanceof RegistrationError) {
        res.status(400).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: "Couldn't register the address right now." });
    }
  });

  app.get("/bridge-destinations", (req, res) => {
    const parsed = OwnerQuery.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "owner is required" });
      return;
    }
    const destinations = listBridgeDestinations(deps.db, parsed.data.owner);
    res.json({ bridgeDestinations: destinations.map((d) => publicBridgeDestination(deps.payoutAccount, d)) });
  });

  app.get("/payouts", (req, res) => {
    const parsed = OwnerQuery.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "owner is required" });
      return;
    }
    res.json({ payouts: listPayoutsForOwner(deps.db, parsed.data.owner) });
  });

  return app;
}
