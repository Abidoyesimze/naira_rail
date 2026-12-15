import Anthropic from "@anthropic-ai/sdk";
import { StrKey } from "@stellar/stellar-sdk";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { runTurn, type ModelClient } from "./agent.js";
import type { Bridger } from "./bridge.js";
import type { Iris } from "./cctp.js";
import type { Chain } from "./chain.js";
import { Conversations } from "./conversations.js";
import { takeMessage, type Db } from "./db.js";
import type { Payer } from "./payments.js";
import type { PayoutApi } from "./payoutApi.js";

// HTTP API for the app: POST /chat sends the owner's message to the agent.
//
// Who may chat for a wallet: anyone who knows its address can reach the
// agent, but the agent can only ever send that wallet's money to bank
// accounts its owner registered and approved on-chain, within the owner's
// daily limit. That is the same bound the design puts on a stolen agent
// key. Chats are also capped per wallet per day.

export interface ServerDeps {
  db: Db;
  client: ModelClient;
  model: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max";
  chain: Chain;
  api: PayoutApi;
  payer: Payer;
  bridger: Bridger;
  iris: Pick<Iris, "message">;
  agentPublicKey: string;
  dailyMessagesPerWallet: number;
  allowedOrigins: string[];
}

const ChatBody = z.object({
  wallet: z.string().refine((w) => StrKey.isValidContract(w), "wallet must be a C... address"),
  message: z.string().trim().min(1).max(2000),
  conversationId: z.string().max(100).optional(),
});

export function createServer(deps: ServerDeps) {
  const app = express();
  const conversations = new Conversations();
  app.use(express.json({ limit: "32kb" }));
  app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (deps.allowedOrigins.length === 0) res.setHeader("access-control-allow-origin", "*");
    else if (origin && deps.allowedOrigins.includes(origin)) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("vary", "origin");
    }
    res.setHeader("access-control-allow-headers", "content-type");
    res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
    if (req.method === "OPTIONS") {
      res.sendStatus(204);
      return;
    }
    next();
  });

  app.get("/health", (_req, res) => {
    res.json({ ok: true, agent: deps.agentPublicKey, model: deps.model });
  });

  app.post("/chat", async (req, res) => {
    const parsed = ChatBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "invalid request" });
      return;
    }
    const { wallet, message } = parsed.data;
    const { id, conversation } = conversations.open(parsed.data.conversationId, wallet);
    if (conversation.busy) {
      res.status(409).json({ error: "Still working on your last message." });
      return;
    }
    conversation.busy = true;
    try {
      // No agent rule: nothing the agent could do, so don't spend a model call.
      const [rules, bridgeRule] = await Promise.all([deps.chain.agentRules(wallet), deps.chain.bridgeRule(wallet)]);
      if (rules.length === 0 && !bridgeRule) {
        res.json({
          conversationId: id,
          reply: "I'm not turned on for this wallet yet. Open the Limits tab to give me a daily limit, then approve the bank accounts I may pay or the addresses I may bridge to.",
          payments: [],
        });
        return;
      }
      if (!takeMessage(deps.db, wallet, deps.dailyMessagesPerWallet)) {
        res.status(429).json({ error: "That's the most messages for today. Try again tomorrow." });
        return;
      }
      const turn = await runTurn({
        client: deps.client,
        model: deps.model,
        effort: deps.effort,
        tools: { wallet, chain: deps.chain, api: deps.api, payer: deps.payer, bridger: deps.bridger, iris: deps.iris },
        history: conversation.messages,
        userText: message,
      });
      conversations.save(conversation, turn.messages);
      res.json({ conversationId: id, reply: turn.reply, payments: turn.payments });
    } catch (err) {
      console.error("[agent] chat failed:", err);
      const status = err instanceof Anthropic.APIError ? 502 : 500;
      res.status(status).json({ error: "The agent couldn't answer right now. Try again in a moment." });
    } finally {
      conversation.busy = false;
    }
  });

  return app;
}
