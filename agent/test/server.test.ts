import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelClient } from "../src/agent.js";
import { openDb } from "../src/db.js";
import { createServer, type ServerDeps } from "../src/server.js";
import { AGENT, bridgeRuleFixture, bridgerWith, fakeApi, fakeChain, fakeIris, payerWith, WALLET } from "./helpers.js";

let close: (() => void) | null = null;
afterEach(() => close?.());

async function start(overrides: Partial<ServerDeps> = {}) {
  let modelCalls = 0;
  const client: ModelClient = {
    async create() {
      modelCalls++;
      return { content: [{ type: "text", text: "Hello!" }], stop_reason: "end_turn" } as never;
    },
  };
  const deps: ServerDeps = {
    db: openDb(":memory:"),
    client,
    model: "claude-opus-5-5",
    effort: "medium",
    chain: fakeChain().chain,
    api: fakeApi().api,
    payer: payerWith().payer,
    bridger: bridgerWith().bridger,
    iris: fakeIris(),
    agentPublicKey: AGENT.publicKey(),
    dailyMessagesPerWallet: 2,
    allowedOrigins: [],
    ...overrides,
  };
  const server = createServer(deps).listen(0);
  await new Promise((r) => server.once("listening", r));
  close = () => server.close();
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const chat = (body: unknown) =>
    fetch(`${base}/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { chat, modelCalls: () => modelCalls };
}

describe("server", () => {
  it("chats and keeps the conversation going", async () => {
    const { chat } = await start();
    const first = await (await chat({ wallet: WALLET, message: "hi" })).json();
    expect(first).toMatchObject({ reply: "Hello!", payments: [] });
    const second = await (await chat({ wallet: WALLET, message: "again", conversationId: first.conversationId })).json();
    expect(second.conversationId).toBe(first.conversationId);
  });

  it("won't continue another wallet's conversation", async () => {
    const { chat } = await start();
    const first = await (await chat({ wallet: WALLET, message: "hi" })).json();
    const other = "CA4EOFYFKIHPTPZ6QTLVC2DI4KVEPZFJS4C6WVYWEHALE5QZK4DLHXSV";
    const second = await (await chat({ wallet: other, message: "hi", conversationId: first.conversationId })).json();
    expect(second.conversationId).not.toBe(first.conversationId);
  });

  it("answers without a model call when the agent isn't turned on", async () => {
    const { chat, modelCalls } = await start({ chain: fakeChain({ agentRules: async () => [] }).chain });
    const body = await (await chat({ wallet: WALLET, message: "pay my rent" })).json();
    expect(body.reply).toMatch(/not turned on/);
    expect(modelCalls()).toBe(0);
  });

  it("talks to a wallet that only turned on direct bridging", async () => {
    const chain = fakeChain({ agentRules: async () => [], bridgeRule: async () => bridgeRuleFixture() }).chain;
    const { chat, modelCalls } = await start({ chain });
    const body = await (await chat({ wallet: WALLET, message: "move 20 USDC to Arbitrum" })).json();
    expect(body.reply).toBe("Hello!");
    expect(modelCalls()).toBe(1);
  });

  it("caps messages per wallet per day", async () => {
    const { chat } = await start();
    expect((await chat({ wallet: WALLET, message: "1" })).status).toBe(200);
    expect((await chat({ wallet: WALLET, message: "2" })).status).toBe(200);
    expect((await chat({ wallet: WALLET, message: "3" })).status).toBe(429);
  });

  it("rejects a bad wallet or empty message", async () => {
    const { chat } = await start();
    expect((await chat({ wallet: "GABC", message: "hi" })).status).toBe(400);
    expect((await chat({ wallet: WALLET, message: "  " })).status).toBe(400);
  });
});
