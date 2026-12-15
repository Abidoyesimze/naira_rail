import Anthropic from "@anthropic-ai/sdk";
import { anthropicModelClient } from "./agent.js";
import { createBridger } from "./bridge.js";
import { createIris } from "./cctp.js";
import { createChain } from "./chain.js";
import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { createPayer } from "./payments.js";
import { createPayoutApi } from "./payoutApi.js";
import { createServer } from "./server.js";

const config = loadConfig();
const db = openDb(config.dbPath);
const api = createPayoutApi(config.payoutApiUrl);
const health = await api.health();
if (health.network !== "mainnet") {
  throw new Error(`The agent runs on mainnet only; the payout service at ${config.payoutApiUrl} is on ${health.network}.`);
}

const agentPublicKey = config.agent.publicKey();
const chain = createChain({
  rpcUrl: `${config.payoutApiUrl}/rpc`,
  simulationSource: health.payoutAccount,
  agentPublicKey,
});
const payer = createPayer({ db, chain, api, agentSecret: config.agent.secret() });
const iris = createIris();
const bridger = createBridger({ db, chain, api, iris, agentSecret: config.agent.secret() });

createServer({
  db,
  client: anthropicModelClient(new Anthropic()),
  model: config.model,
  effort: config.effort,
  chain,
  api,
  payer,
  bridger,
  iris,
  agentPublicKey,
  dailyMessagesPerWallet: config.dailyMessagesPerWallet,
  allowedOrigins: config.allowedOrigins,
}).listen(config.port, () => {
  console.log(`[agent] on :${config.port}, key ${agentPublicKey}, model ${config.model}`);
  console.log(`[agent] payout service ${config.payoutApiUrl} (${health.mode})`);
});
