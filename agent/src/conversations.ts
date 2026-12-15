import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";

// Chat history, in memory: a restart starts conversations afresh, which is
// fine because every payment is recorded in the database, not here.

type MessageParam = Anthropic.Beta.BetaMessageParam;

interface Conversation {
  wallet: string;
  messages: MessageParam[];
  busy: boolean;
  updatedAt: number;
}

const IDLE_MS = 2 * 60 * 60 * 1000;
const MAX_MESSAGES = 40;

/**
 * Drops the oldest turns once history gets long. Cuts only where the owner
 * typed a message, so a tool call is never separated from its result.
 */
export function trimHistory(messages: MessageParam[], max = MAX_MESSAGES): MessageParam[] {
  let start = 0;
  while (messages.length - start > max) {
    const next = messages.findIndex((m, i) => i > start && m.role === "user" && typeof m.content === "string");
    if (next === -1) break;
    start = next;
  }
  return messages.slice(start);
}

export class Conversations {
  private readonly items = new Map<string, Conversation>();

  /** The conversation for `id` if it belongs to `wallet`, else a new one. */
  open(id: string | undefined, wallet: string): { id: string; conversation: Conversation } {
    this.sweep();
    const existing = id ? this.items.get(id) : undefined;
    if (id && existing && existing.wallet === wallet) return { id, conversation: existing };
    const fresh: Conversation = { wallet, messages: [], busy: false, updatedAt: Date.now() };
    const newId = randomUUID();
    this.items.set(newId, fresh);
    return { id: newId, conversation: fresh };
  }

  save(conversation: Conversation, messages: MessageParam[]): void {
    conversation.messages = trimHistory(messages);
    conversation.updatedAt = Date.now();
  }

  private sweep(): void {
    const cutoff = Date.now() - IDLE_MS;
    for (const [id, c] of this.items) if (!c.busy && c.updatedAt < cutoff) this.items.delete(id);
  }
}
