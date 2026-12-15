import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { createServer, type ServerDeps } from "../src/server.js";
import { fakeRail, PAYOUT } from "./helpers.js";

let close: (() => void) | null = null;
afterEach(() => close?.());

async function start(overrides: Partial<ServerDeps> = {}) {
  const deps: ServerDeps = {
    db: openDb(":memory:"),
    rail: fakeRail().rail,
    payoutAccount: PAYOUT,
    isRegistered: () => true,
    mode: "live",
    network: "mainnet",
    tokens: [],
    rpcUrl: "https://rpc.example",
    relay: null,
    agentPublicKey: null,
    ipKey: (ip) => (ip ? `key:${ip}` : null),
    ...overrides,
  };
  const server = createServer(deps).listen(0);
  await new Promise((r) => server.once("listening", r));
  close = () => server.close();
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { deps, base };
}

const rpcCall = (base: string, method: string) =>
  fetch(`${base}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
  }).then((r) => r.json() as Promise<{ result?: unknown; error?: { message: string } }>);

describe("server", () => {
  it("proxies read-only RPC methods to the configured RPC", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push(`${url} ${JSON.parse(String(init.body)).method}`);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { sequence: 5 } }));
    }) as typeof fetch;
    const { base } = await start({ fetchImpl });
    expect(await rpcCall(base, "getLatestLedger")).toMatchObject({ result: { sequence: 5 } });
    expect(seen).toEqual(["https://rpc.example getLatestLedger"]);
  });

  it("never forwards sendTransaction (sending goes through /relay)", async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return new Response("{}");
    }) as typeof fetch;
    const { base } = await start({ fetchImpl });
    expect(await rpcCall(base, "sendTransaction")).toMatchObject({ error: { message: "Method not available here" } });
    expect(called).toBe(false);
  });

  it("says when fee sponsoring is off", async () => {
    const { base } = await start();
    const res = await fetch(`${base}/relay`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(503);
  });

  it("passes the caller's IP, as a key, to the relayer", async () => {
    let got: string | null = "unset";
    const { base } = await start({
      relay: async (_body, key) => {
        got = key;
        return { success: true, data: { hash: "a".repeat(64), status: "PENDING" } };
      },
    });
    const post = (headers: Record<string, string> = {}) =>
      fetch(`${base}/relay`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" });
    await post({ "x-forwarded-for": "203.0.113.7" });
    // No proxy configured: a forwarded header can't fake the IP.
    expect(got).toBe("key:::ffff:127.0.0.1");
  });

  it("reads the IP from the proxy's header when told there is one", async () => {
    let got: string | null = "unset";
    const { base } = await start({
      trustProxy: 1,
      relay: async (_body, key) => {
        got = key;
        return { success: true, data: { hash: "a".repeat(64), status: "PENDING" } };
      },
    });
    await fetch(`${base}/relay`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.9, 203.0.113.7" },
      body: "{}",
    });
    // Only the last hop (added by our proxy) is trusted.
    expect(got).toBe("key:203.0.113.7");
  });

  it("shows the agent key", async () => {
    const { base } = await start({ agentPublicKey: "GAGENT" });
    expect(await (await fetch(`${base}/agent`)).json()).toEqual({ publicKey: "GAGENT" });
  });

  it("previews the naira rate for a known token only", async () => {
    const tokens = [{ symbol: "USDC" as const, issuer: "GISSUER", contract: "CUSDC" }];
    const { base } = await start({ tokens });
    expect(await (await fetch(`${base}/rate?token=USDC`)).json()).toEqual({ token: "USDC", ngnPerUnit: 1550, mock: false });
    expect((await fetch(`${base}/rate?token=DOGE`)).status).toBe(400);
  });
});
