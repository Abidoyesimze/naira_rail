import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { runTurn, type ModelClient } from "../src/agent.js";
import { trimHistory } from "../src/conversations.js";
import { BANK, bridgerWith, fakeApi, fakeChain, fakeIris, payerWith, WALLET } from "./helpers.js";

type Message = Anthropic.Beta.BetaMessage;
type Params = Anthropic.Beta.MessageCreateParamsNonStreaming;

function message(content: unknown[], stop_reason: string): Message {
  return { id: "msg", type: "message", role: "assistant", model: "claude-opus-5-5", content, stop_reason, stop_sequence: null, usage: {} } as unknown as Message;
}
const text = (t: string, stop = "end_turn") => message([{ type: "text", text: t }], stop);
const toolUse = (name: string, input: unknown, stop = "tool_use") => message([{ type: "tool_use", id: `tu_${name}`, name, input }], stop);

/** A model that replies with `script` in order and records each request. */
function scripted(script: Message[]) {
  const requests: Params[] = [];
  const client: ModelClient = {
    async create(params) {
      requests.push(structuredClone(params));
      const next = script.shift();
      if (!next) throw new Error("script ran out");
      return next;
    },
  };
  return { client, requests };
}

function tools() {
  const { payer, relayed } = payerWith();
  const { bridger } = bridgerWith();
  return { ctx: { wallet: WALLET, chain: fakeChain().chain, api: fakeApi().api, payer, bridger, iris: fakeIris() }, relayed };
}

const turn = (client: ModelClient, ctx: ReturnType<typeof tools>["ctx"], userText: string, history: Anthropic.Beta.BetaMessageParam[] = []) =>
  runTurn({ client, model: "claude-opus-5-5", effort: "medium", tools: ctx, history, userText });

describe("runTurn", () => {
  it("runs tools, feeds results back and returns the final answer and payments", async () => {
    const { ctx, relayed } = tools();
    const { client, requests } = scripted([
      toolUse("pay_bank_account", { bank_account_id: BANK.id, token: "USDC", amount: "25", reason: "rent", confirm_repeat: false }),
      text("Sent 25 USDC to GTBank ******1234."),
    ]);
    const result = await turn(client, ctx, "Pay 25 USDC to my GTBank");
    expect(result.reply).toBe("Sent 25 USDC to GTBank ******1234.");
    expect(result.payments).toEqual([expect.objectContaining({ status: "CONFIRMED", amount: "25" })]);
    expect(relayed).toHaveLength(1);

    const second = requests[1]!.messages.at(-1)!;
    expect(second.role).toBe("user");
    expect(second.content).toEqual([expect.objectContaining({ type: "tool_result", tool_use_id: "tu_pay_bank_account", is_error: false })]);
    expect(result.messages).toHaveLength(4);
  });

  it("asks with the settings this model needs", async () => {
    const { ctx } = tools();
    const { client, requests } = scripted([text("Hi")]);
    await turn(client, ctx, "hello");
    const req = requests[0]!;
    expect(req).toMatchObject({
      model: "claude-opus-5-5",
      fallbacks: "default",
      betas: ["server-side-fallback-2026-07-01"],
      thinking: { type: "adaptive" },
      output_config: { effort: "medium" },
    });
    expect(req.tool_choice).toBeUndefined();
    expect(req.system).toContain(WALLET);
    expect(req.tools!.every((t) => "strict" in t && t.strict)).toBe(true);
  });

  it("passes a refusal reason back to the model as an error", async () => {
    const { ctx, relayed } = tools();
    const { client, requests } = scripted([
      toolUse("pay_bank_account", { bank_account_id: "999", token: "USDC", amount: "25", reason: "x", confirm_repeat: false }),
      text("That account isn't registered."),
    ]);
    await turn(client, ctx, "pay account 999");
    expect(requests[1]!.messages.at(-1)!.content).toEqual([
      expect.objectContaining({ is_error: true, content: expect.stringMatching(/^Not paid: .*isn't registered/) }),
    ]);
    expect(relayed).toHaveLength(0);
  });

  it("drops a refused turn and keeps the earlier history", async () => {
    const { ctx } = tools();
    const history: Anthropic.Beta.BetaMessageParam[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "Hello" },
    ];
    const { client } = scripted([message([], "refusal")]);
    const result = await turn(client, ctx, "something off-limits", history);
    expect(result.messages).toEqual(history);
    expect(result.reply).toMatch(/can't help/);
  });

  it("never runs a tool call cut off by max_tokens", async () => {
    const { ctx, relayed } = tools();
    const { client } = scripted([
      toolUse("pay_bank_account", { bank_account_id: BANK.id, token: "USDC", amount: "2", reason: "r", confirm_repeat: false }, "max_tokens"),
    ]);
    const result = await turn(client, ctx, "pay");
    expect(relayed).toHaveLength(0);
    expect(result.messages).toEqual([]);
  });

  it("stops after too many steps with a valid history", async () => {
    const { ctx } = tools();
    const { client } = scripted(Array.from({ length: 8 }, () => toolUse("get_wallet_overview", {})));
    const result = await turn(client, ctx, "loop");
    expect(result.messages.at(-1)).toMatchObject({ role: "assistant" });
    expect(result.reply).toMatch(/couldn't finish/);
  });
});

describe("trimHistory", () => {
  it("cuts only at messages the owner typed", () => {
    const turnOf = (n: number): Anthropic.Beta.BetaMessageParam[] => [
      { role: "user", content: `q${n}` },
      { role: "assistant", content: [{ type: "tool_use", id: `t${n}`, name: "list_payments", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: `t${n}`, content: "[]" }] },
      { role: "assistant", content: `a${n}` },
    ];
    const messages = [1, 2, 3].flatMap(turnOf);
    const trimmed = trimHistory(messages, 6);
    expect(trimmed[0]).toEqual({ role: "user", content: "q3" });
    expect(trimmed).toHaveLength(4);
  });
});
