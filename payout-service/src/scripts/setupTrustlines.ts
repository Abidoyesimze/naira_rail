// Payout-account setup for any network (the one to use on mainnet, where
// there's no friendbot):
//
//   1st run, no PAYOUT_ACCOUNT_SECRET in .env: makes a new keypair, writes
//     its secret into payout-service/.env and prints the address to fund.
//   After you send it XLM (3 XLM covers the account, both trustlines and
//     fees): run again to add every missing trustline (USDC, plus USDT0 on
//     mainnet). Safe to re-run; existing trustlines are left alone.
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { Asset, BASE_FEE, Horizon, Keypair, Networks, NotFoundError, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { TOKENS } from "../tokens.js";

const ENV = new URL("../../.env", import.meta.url);
const EXAMPLE = new URL("../../.env.example", import.meta.url);

if (!existsSync(ENV)) copyFileSync(EXAMPLE, ENV);
const envText = readFileSync(ENV, "utf8");
const read = (key: string) => envText.match(new RegExp(`^${key}=(.*)$`, "m"))?.[1]?.trim() || undefined;

const network = read("STELLAR_NETWORK") === "mainnet" ? "mainnet" : "testnet";
const horizonUrl =
  read("STELLAR_HORIZON_URL") ?? (network === "mainnet" ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org");
const passphrase = network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET;

const secret = read("PAYOUT_ACCOUNT_SECRET");
if (!secret) {
  const payout = Keypair.random();
  writeFileSync(ENV, envText.replace(/^PAYOUT_ACCOUNT_SECRET=.*$/m, `PAYOUT_ACCOUNT_SECRET=${payout.secret()}`));
  console.log(`New ${network} payout account: ${payout.publicKey()} (secret saved in payout-service/.env).`);
  console.log("Send it 3 XLM, then run this again to add the trustlines.");
  process.exit(0);
}

const payout = Keypair.fromSecret(secret);
const horizon = new Horizon.Server(horizonUrl);
let account: Horizon.AccountResponse;
try {
  account = await horizon.loadAccount(payout.publicKey());
} catch (err) {
  if (err instanceof NotFoundError) {
    console.log(`${payout.publicKey()} doesn't exist on ${network} yet. Send it 3 XLM, then run this again.`);
    process.exit(1);
  }
  throw err;
}

const missing = TOKENS[network].filter(
  (t) => !account.balances.some((b) => "asset_code" in b && b.asset_code === t.symbol && b.asset_issuer === t.issuer),
);
if (missing.length === 0) {
  console.log(`${payout.publicKey()} already trusts ${TOKENS[network].map((t) => t.symbol).join(" and ")} on ${network}.`);
  process.exit(0);
}

const builder = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: passphrase });
for (const t of missing) builder.addOperation(Operation.changeTrust({ asset: new Asset(t.symbol, t.issuer) }));
const tx = builder.setTimeout(60).build();
tx.sign(payout);
const result = await horizon.submitTransaction(tx);
console.log(`Added ${missing.map((t) => t.symbol).join(" and ")} trustline(s) to ${payout.publicKey()} on ${network}: ${result.hash}`);
