// One-time testnet setup: creates a payout account, funds it with
// friendbot, adds the testnet USDC trustline, and writes its secret into
// payout-service/.env (created from .env.example if missing). Testnet only.
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";

const ENV = new URL("../../.env", import.meta.url);
const EXAMPLE = new URL("../../.env.example", import.meta.url);
const TESTNET_USDC = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");

if (!existsSync(ENV)) copyFileSync(EXAMPLE, ENV);
const env = readFileSync(ENV, "utf8");
if (/^PAYOUT_ACCOUNT_SECRET=S\w+/m.test(env)) {
  console.log("PAYOUT_ACCOUNT_SECRET is already set in payout-service/.env; nothing to do.");
  process.exit(0);
}
if (/^STELLAR_NETWORK=mainnet/m.test(env)) throw new Error("setup:testnet refuses to run with STELLAR_NETWORK=mainnet");

const payout = Keypair.random();
const funded = await fetch(`https://friendbot.stellar.org?addr=${payout.publicKey()}`);
if (!funded.ok) throw new Error(`friendbot failed (${funded.status})`);

const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");
const account = await horizon.loadAccount(payout.publicKey());
const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
  .addOperation(Operation.changeTrust({ asset: TESTNET_USDC }))
  .setTimeout(60)
  .build();
tx.sign(payout);
await horizon.submitTransaction(tx);

writeFileSync(ENV, env.replace(/^PAYOUT_ACCOUNT_SECRET=.*$/m, `PAYOUT_ACCOUNT_SECRET=${payout.secret()}`));
console.log(`Payout account ${payout.publicKey()} created on testnet with a USDC trustline.`);
console.log("Its secret is in payout-service/.env.");
