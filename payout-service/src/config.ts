import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import { TOKENS, type StellarToken } from "./tokens.js";

// Everything the service reads from the environment, validated once at
// startup so a missing or malformed value fails loudly instead of at the
// first payout.
//
// MODE=mock (the default) runs the whole flow on Stellar testnet, but the
// bank-name check and the naira payout are simulated: no CowryPay account
// or keys needed, which is how judges run it. MODE=live pays real naira
// through CowryPay's off-ramp and requires the CowryPay credentials below.

const NETWORKS = {
  testnet: {
    passphrase: "Test SDF Network ; September 2015",
    rpcUrl: "https://soroban-testnet.stellar.org",
    horizonUrl: "https://horizon-testnet.stellar.org",
    indexerUrl: "https://testnet.mercurydata.app/rest/smart-account-indexer",
  },
  mainnet: {
    passphrase: "Public Global Stellar Network ; September 2015",
    rpcUrl: "", // no public default: set STELLAR_RPC_URL to your provider
    horizonUrl: "https://horizon.stellar.org",
    indexerUrl: "https://mainnet.mercurydata.app/rest/smart-account-indexer",
  },
} as const;

const contractAddress = z.string().refine((s) => StrKey.isValidContract(s), "must be a C... contract address");

const Env = z
  .object({
    MODE: z.enum(["mock", "live"]).default("mock"),
    PORT: z.coerce.number().int().positive().default(8787),
    // Default: one file per network (./data/payout-service-mainnet.db).
    DB_PATH: z.string().optional(),

    STELLAR_NETWORK: z.enum(["testnet", "mainnet"]).default("testnet"),
    STELLAR_RPC_URL: z.string().url().optional(),
    STELLAR_HORIZON_URL: z.string().url().optional(),
    // Public smart-account indexer that /indexer forwards to for anything it
    // doesn't answer itself (default: the kit's own default for the network).
    INDEXER_UPSTREAM_URL: z.string().url().optional(),
    // The payout account: bank addresses are muxed IDs on it. Needs a
    // trustline for every token (USDC, and USDT0 on mainnet). Its secret
    // signs the hop that moves received stablecoins into CowryPay.
    PAYOUT_ACCOUNT_SECRET: z.string().refine((s) => StrKey.isValidEd25519SecretSeed(s), "must be an S... secret"),
    // Ledger to start watching from on first run; later runs resume from
    // the saved cursor. Defaults to the network's latest ledger.
    START_LEDGER: z.coerce.number().int().positive().optional(),
    POLL_INTERVAL_MS: z.coerce.number().int().positive().default(5_000),

    // Pays transaction fees for the app (POST /relay). A funded G account,
    // separate from the payout account. Unset: the relayer is off.
    RELAYER_SECRET: z
      .string()
      .refine((s) => StrKey.isValidEd25519SecretSeed(s), "must be an S... secret")
      .optional(),
    // Open sign-up limits: wallets the relayer will create per IP address,
    // and new wallets per rolling day across everyone.
    WALLETS_PER_IP: z.coerce.number().int().positive().default(1),
    MAX_NEW_WALLETS_PER_DAY: z.coerce.number().int().positive().default(50),
    // Reverse proxies in front of the service (Railway: 1). Used to read the
    // caller's IP from X-Forwarded-For; 0 trusts no forwarded header.
    TRUST_PROXY: z.coerce.number().int().min(0).default(0),

    // The agent's Ed25519 public key (G...), shown in the app so the owner
    // can give it a rule. Set by whoever runs the agent.
    AGENT_PUBLIC_KEY: z
      .string()
      .refine((s) => StrKey.isValidEd25519PublicKey(s), "must be a G... public key")
      .optional(),

    // Smart accounts allowed to use the rail (comma-separated C...
    // addresses), on top of wallets created through the relayer. In mock
    // mode an empty list means open.
    OWNER_ALLOWLIST: z
      .string()
      .default("")
      .transform((s) => s.split(",").map((a) => a.trim()).filter(Boolean))
      .pipe(z.array(contractAddress)),

    // Public CowryPay API. In mock mode it's only used, when set, to show
    // Nomba's real bank list.
    COWRYPAY_API_URL: z.string().url().optional(),
    // Live mode only: the dedicated, fully verified NairaRail CowryPay
    // account that performs the off-ramp sends.
    COWRYPAY_SUPABASE_URL: z.string().url().optional(),
    COWRYPAY_SUPABASE_ANON_KEY: z.string().optional(),
    COWRYPAY_EMAIL: z.string().email().optional(),
    COWRYPAY_PASSWORD: z.string().optional(),
    COWRYPAY_PIN: z.string().regex(/^\d{4,6}$/).optional(),
  })
  .superRefine((env, ctx) => {
    // Mock mode fakes the naira side. On mainnet that would mark real
    // stablecoins as paid out without paying anyone, so it's refused.
    if (env.MODE === "mock" && env.STELLAR_NETWORK === "mainnet") {
      ctx.addIssue({ code: "custom", path: ["MODE"], message: "mainnet needs MODE=live (mock mode is testnet only)" });
    }
    if (env.MODE !== "live") return;
    const required = [
      "COWRYPAY_API_URL",
      "COWRYPAY_SUPABASE_URL",
      "COWRYPAY_SUPABASE_ANON_KEY",
      "COWRYPAY_EMAIL",
      "COWRYPAY_PASSWORD",
      "COWRYPAY_PIN",
    ] as const;
    for (const key of required) {
      if (!env[key]) ctx.addIssue({ code: "custom", path: [key], message: "required when MODE=live" });
    }
  });

export type Config = ReturnType<typeof loadConfig>;

export function loadConfig(source: NodeJS.ProcessEnv = process.env) {
  const env = Env.parse(source);
  const network = NETWORKS[env.STELLAR_NETWORK];
  const rpcUrl = env.STELLAR_RPC_URL ?? network.rpcUrl;
  if (!rpcUrl) throw new Error("STELLAR_RPC_URL is required on mainnet");
  const payout = Keypair.fromSecret(env.PAYOUT_ACCOUNT_SECRET);

  return {
    mode: env.MODE,
    port: env.PORT,
    dbPath: env.DB_PATH ?? `./data/payout-service-${env.STELLAR_NETWORK}.db`,
    stellar: {
      network: env.STELLAR_NETWORK,
      passphrase: network.passphrase,
      rpcUrl,
      horizonUrl: env.STELLAR_HORIZON_URL ?? network.horizonUrl,
      indexerUrl: (env.INDEXER_UPSTREAM_URL ?? network.indexerUrl).replace(/\/$/, ""),
      tokens: TOKENS[env.STELLAR_NETWORK] as readonly StellarToken[],
      startLedger: env.START_LEDGER,
      pollIntervalMs: env.POLL_INTERVAL_MS,
    },
    payout,
    ownerAllowlist: env.OWNER_ALLOWLIST,
    relayer: env.RELAYER_SECRET ? Keypair.fromSecret(env.RELAYER_SECRET) : null,
    walletsPerIp: env.WALLETS_PER_IP,
    maxNewWalletsPerDay: env.MAX_NEW_WALLETS_PER_DAY,
    trustProxy: env.TRUST_PROXY,
    agentPublicKey: env.AGENT_PUBLIC_KEY ?? null,
    cowrypay: {
      apiUrl: env.COWRYPAY_API_URL,
      supabaseUrl: env.COWRYPAY_SUPABASE_URL,
      supabaseAnonKey: env.COWRYPAY_SUPABASE_ANON_KEY,
      email: env.COWRYPAY_EMAIL,
      password: env.COWRYPAY_PASSWORD,
      pin: env.COWRYPAY_PIN,
    },
  };
}

/**
 * Registered = created through the NairaRail relayer, or on OWNER_ALLOWLIST
 * (wallets made some other way). In mock mode with no allowlist the rail is
 * open to any wallet.
 */
export function isRegistered(
  config: Pick<Config, "ownerAllowlist" | "mode">,
  createdHere: (owner: string) => boolean,
  owner: string,
): boolean {
  if (config.mode === "mock" && config.ownerAllowlist.length === 0) return true;
  return config.ownerAllowlist.includes(owner) || createdHere(owner);
}
