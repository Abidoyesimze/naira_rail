import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { isRegistered, loadConfig } from "../src/config.js";

const base = { PAYOUT_ACCOUNT_SECRET: Keypair.random().secret() };

describe("config", () => {
  it("runs mock mode on testnet", () => {
    expect(loadConfig({ ...base }).stellar.tokens.map((t) => t.symbol)).toEqual(["USDC"]);
  });

  it("refuses mock mode on mainnet, where it would fake payouts of real money", () => {
    expect(() =>
      loadConfig({ ...base, MODE: "mock", STELLAR_NETWORK: "mainnet", STELLAR_RPC_URL: "https://rpc.example" }),
    ).toThrow(/mainnet needs MODE=live/);
  });

  it("enables USDC and USDT0 on mainnet in live mode", () => {
    const config = loadConfig({
      ...base,
      MODE: "live",
      STELLAR_NETWORK: "mainnet",
      STELLAR_RPC_URL: "https://rpc.example",
      OWNER_ALLOWLIST: "CA4EOFYFKIHPTPZ6QTLVC2DI4KVEPZFJS4C6WVYWEHALE5QZK4DLHXSV",
      COWRYPAY_API_URL: "https://api.example",
      COWRYPAY_SUPABASE_URL: "https://auth.example",
      COWRYPAY_SUPABASE_ANON_KEY: "anon",
      COWRYPAY_EMAIL: "rail@example.com",
      COWRYPAY_PASSWORD: "x",
      COWRYPAY_PIN: "1234",
    });
    expect(config.stellar.tokens.map((t) => t.symbol)).toEqual(["USDC", "USDT0"]);
  });

  it("live mode is never open: allowlist or created through the relayer", () => {
    const live = { mode: "live" as const, ownerAllowlist: [] as string[] };
    expect(isRegistered(live, () => false, "CWALLET")).toBe(false);
    expect(isRegistered(live, (w) => w === "CWALLET", "CWALLET")).toBe(true);
    expect(isRegistered({ mode: "mock", ownerAllowlist: [] }, () => false, "CANY")).toBe(true);
  });
});

describe("database network", () => {
  it("refuses to open another network's database", async () => {
    const { claimNetwork, openDb } = await import("../src/db.js");
    const db = openDb(":memory:");
    claimNetwork(db, "testnet");
    expect(() => claimNetwork(db, "testnet")).not.toThrow();
    expect(() => claimNetwork(db, "mainnet")).toThrow(/belongs to testnet/);
  });

  it("defaults to one file per network", () => {
    expect(loadConfig({ ...base, STELLAR_NETWORK: "testnet" }).dbPath).toBe("./data/payout-service-testnet.db");
  });
});
