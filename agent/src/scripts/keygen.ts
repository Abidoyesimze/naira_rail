// Makes the agent's key: writes AGENT_SECRET into agent/.env (created from
// .env.example if missing) and prints the public key. Refuses to replace an
// existing key, since wallets' rules point at it.
import { chmodSync, copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";

const ENV = new URL("../../.env", import.meta.url);
const EXAMPLE = new URL("../../.env.example", import.meta.url);

if (!existsSync(ENV)) copyFileSync(EXAMPLE, ENV);
const text = readFileSync(ENV, "utf8");
const existing = text.match(/^AGENT_SECRET=(.+)$/m)?.[1]?.trim();
if (existing) {
  console.log(`Agent key: ${Keypair.fromSecret(existing).publicKey()} (already in agent/.env)`);
  process.exit(0);
}

const agent = Keypair.random();
const next = /^AGENT_SECRET=.*$/m.test(text)
  ? text.replace(/^AGENT_SECRET=.*$/m, `AGENT_SECRET=${agent.secret()}`)
  : `${text.trimEnd()}\nAGENT_SECRET=${agent.secret()}\n`;
writeFileSync(ENV, next);
// Only you can read it (writeFileSync's mode only applies to new files).
chmodSync(ENV, 0o600);
console.log(`Agent key: ${agent.publicKey()} (secret saved in agent/.env)`);
console.log("Set AGENT_PUBLIC_KEY to this in payout-service/.env so the app shows it.");
