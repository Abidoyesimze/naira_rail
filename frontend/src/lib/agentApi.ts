import { AGENT_URL } from "../config";

// The agent service's chat API (agent/src/server.ts).

/** A payment the agent made during a turn (agent/src/payments.ts PaymentResult). */
export interface AgentPayment {
  id: string;
  status: "CONFIRMED" | "SUBMITTED" | "FAILED" | "UNKNOWN";
  txHash: string | null;
  amount: string;
  token: string;
  bank: string;
  error?: string;
}

/** A bridge the agent started during a turn (agent/src/bridge.ts BridgeResult). */
export interface AgentBridge {
  id: string;
  status: "CONFIRMED" | "SUBMITTED" | "FAILED" | "UNKNOWN";
  txHash: string | null;
  route: "direct" | "address";
  amount: string;
  chain: string;
  address: string;
  expectedFee: string;
  expectedReceive: string;
  error?: string;
}

export type AgentAction = AgentPayment | AgentBridge;

export function isBridge(action: AgentAction): action is AgentBridge {
  return "chain" in action;
}

export interface ChatReply {
  conversationId: string;
  reply: string;
  payments: AgentAction[];
}

export class ChatError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function sendChat(wallet: string, message: string, conversationId?: string): Promise<ChatReply> {
  let res: Response;
  try {
    res = await fetch(`${AGENT_URL}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet, message, conversationId }),
    });
  } catch {
    throw new ChatError("Can't reach the agent right now. Check your connection and try again.", 0);
  }
  const body = (await res.json().catch(() => null)) as (Partial<ChatReply> & { error?: string }) | null;
  if (!res.ok || !body || typeof body.reply !== "string") {
    throw new ChatError(body?.error ?? `The agent had a problem (${res.status}). Try again.`, res.status);
  }
  return { conversationId: body.conversationId ?? "", reply: body.reply, payments: body.payments ?? [] };
}
