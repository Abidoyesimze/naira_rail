import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";

// The agent's settings. Claude credentials are not here: the Anthropic SDK
// reads ANTHROPIC_API_KEY (or an `ant auth login` profile) itself.

const Env = z.object({
  AGENT_SECRET: z
    .string()
    .refine((s) => StrKey.isValidEd25519SecretSeed(s), "AGENT_SECRET must be a Stellar secret key (S...). Run `pnpm keygen`."),
  PAYOUT_API_URL: z.string().url().default("http://localhost:8787"),
  PORT: z.coerce.number().int().positive().default(8788),
  DB_PATH: z.string().default("./data/agent.db"),
  AGENT_MODEL: z.string().default("claude-opus-5-5"),
  AGENT_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
  // Chat messages one wallet may send per day (each one is a model call).
  DAILY_MESSAGES_PER_WALLET: z.coerce.number().int().positive().default(60),
  // Comma-separated origins allowed to call /chat from a browser. Empty = any.
  ALLOWED_ORIGINS: z.string().default(""),
});

export type Config = ReturnType<typeof loadConfig>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Agent config is invalid:\n${lines.join("\n")}`);
  }
  const e = parsed.data;
  return {
    agent: Keypair.fromSecret(e.AGENT_SECRET),
    payoutApiUrl: e.PAYOUT_API_URL.replace(/\/$/, ""),
    port: e.PORT,
    dbPath: e.DB_PATH,
    model: e.AGENT_MODEL,
    effort: e.AGENT_EFFORT,
    dailyMessagesPerWallet: e.DAILY_MESSAGES_PER_WALLET,
    allowedOrigins: e.ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean),
  };
}
