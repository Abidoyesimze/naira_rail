import { useEffect, useRef, useState, type ReactNode } from "react";
import { Badge } from "../components/ui";
import { BRIDGE_CHAINS, EXPLORER } from "../config";
import { isBridge, sendChat, type AgentAction } from "../lib/agentApi";
import { shortAddress } from "../lib/format";
import type { WalletData } from "../lib/useWallet";

// The main way the owner uses NairaRail: talk to the agent. The agent can
// only do what the on-chain rules allow (Limits tab); this is just the
// conversation.

interface Message {
  role: "user" | "agent" | "error";
  text: string;
  actions?: AgentAction[];
}

interface Saved {
  conversationId?: string;
  messages: Message[];
}

const SUGGESTIONS = ["What's my balance?", "How much naira is 10 USDC?", "Pay my first bank account 5 USDC", "Bridge 2 USDC to Base"];

// Per-device convenience only; the agent keeps the real conversation.
function load(wallet: string): Saved {
  try {
    const raw = localStorage.getItem(`nairarail.chat.${wallet}`);
    if (raw) return JSON.parse(raw) as Saved;
  } catch {
    // Storage blocked or corrupt: start fresh.
  }
  return { messages: [] };
}

function save(wallet: string, saved: Saved) {
  try {
    localStorage.setItem(`nairarail.chat.${wallet}`, JSON.stringify({ ...saved, messages: saved.messages.slice(-100) }));
  } catch {
    // Not critical.
  }
}

export function Chat({ wallet, data, openLimits }: { wallet: string; data: WalletData; openLimits: () => void }) {
  const [saved, setSaved] = useState<Saved>(() => load(wallet));
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const scrolled = useRef(false);

  const agentOn = data.rules.length > 0 || data.directBridge !== null;
  // Appears once the wallet loads, pushing the chat down; scroll again then.
  const showBanner = !agentOn && !data.loading;

  useEffect(() => {
    save(wallet, saved);
  }, [wallet, saved]);
  useEffect(() => {
    // To the page bottom: the main column's bottom padding plus the spacer
    // below keep the last message clear of the composer and tab bar. The
    // first scroll (a restored chat) is instant; later ones glide.
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior: scrolled.current ? "smooth" : "instant" });
    scrolled.current = true;
  }, [saved.messages.length, busy, showBanner]);

  async function send(text: string) {
    const message = text.trim();
    if (!message || busy) return;
    setDraft("");
    setSaved((s) => ({ ...s, messages: [...s.messages, { role: "user", text: message }] }));
    setBusy(true);
    try {
      const res = await sendChat(wallet, message, saved.conversationId);
      setSaved((s) => ({
        conversationId: res.conversationId || s.conversationId,
        messages: [...s.messages, { role: "agent", text: res.reply, actions: res.payments }],
      }));
      if (res.payments.length > 0) void data.refresh();
    } catch (err) {
      setSaved((s) => ({ ...s, messages: [...s.messages, { role: "error", text: err instanceof Error ? err.message : String(err) }] }));
    } finally {
      setBusy(false);
      input.current?.focus();
    }
  }

  function newChat() {
    if (busy) return;
    setSaved({ messages: [] });
  }

  return (
    <div className="flex flex-col">
      <header className="flex items-center justify-between py-2">
        <div className="flex items-center gap-2.5">
          <img src="/icon.svg" alt="" className="size-9 rounded-xl md:hidden" />
          <div>
            <h1 className="font-display text-lg font-bold leading-tight">Agent</h1>
            <p className="text-xs text-muted">{agentOn ? "Pays and bridges within your limits" : "Not turned on yet"}</p>
          </div>
        </div>
        {saved.messages.length > 0 && (
          <button onClick={newChat} disabled={busy} className="rounded-lg px-2 py-1 text-sm font-medium text-muted disabled:opacity-50">
            New chat
          </button>
        )}
      </header>

      {showBanner && (
        <button onClick={openLimits} className="mt-2 rounded-2xl border border-warn/40 bg-warn/10 p-3 text-left text-sm">
          <span className="font-semibold text-warn">Give the agent a limit first.</span>{" "}
          <span className="text-ink">It can't move any money until you set a daily limit in Limits. Tap to open.</span>
        </button>
      )}

      <div className="mt-3 flex flex-col gap-3">
        {saved.messages.length === 0 && (
          <div className="mt-6 text-center md:mt-[18vh]">
            <p className="font-display text-2xl font-bold md:text-4xl">What should I do?</p>
            <p className="mx-auto mt-2 max-w-72 text-sm text-muted">
              Ask about your balance, pay one of your bank accounts in naira, or bridge USDC to another chain.
            </p>
          </div>
        )}
        {saved.messages.map((m, i) => (
          <Bubble key={i} message={m} />
        ))}
        {busy && <Typing />}
        <div className="h-10" />
      </div>

      <div className="chat-composer fixed inset-x-0 z-10 bg-bg/90 backdrop-blur">
        <div className="mx-auto max-w-md px-4 pb-2 pt-2 md:max-w-3xl md:px-8 md:pb-5">
          {saved.messages.length === 0 && (
            <div className="-mx-4 mb-2 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none] md:mx-0 md:flex-wrap md:justify-center md:px-0">
              {SUGGESTIONS.map((s) => (
                <button
                  key={s}
                  onClick={() => void send(s)}
                  disabled={busy}
                  className="shrink-0 rounded-full border border-line bg-card px-3 py-1.5 text-sm"
                >
                  {s}
                </button>
              ))}
            </div>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void send(draft);
            }}
            className="flex items-end gap-2 rounded-2xl border border-line bg-card p-1.5 focus-within:border-accent"
          >
            <textarea
              ref={input}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void send(draft);
                }
              }}
              rows={1}
              maxLength={2000}
              placeholder="Message the agent"
              className="max-h-32 min-h-10 flex-1 resize-none bg-transparent px-2 py-2 text-ink outline-none placeholder:text-muted"
              style={{ fieldSizing: "content" } as React.CSSProperties}
            />
            <button
              type="submit"
              disabled={busy || !draft.trim()}
              aria-label="Send"
              className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent text-accent-ink transition active:scale-95 disabled:opacity-40"
            >
              <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 19V5m-6 6l6-6 6 6" />
              </svg>
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}

function Bubble({ message }: { message: Message }) {
  if (message.role === "user") {
    return (
      <div className="ml-10 max-w-[85%] self-end whitespace-pre-wrap md:max-w-[70%] rounded-2xl rounded-br-md bg-accent px-3.5 py-2.5 text-accent-ink">{message.text}</div>
    );
  }
  if (message.role === "error") {
    return <div className="mr-10 self-start rounded-2xl border border-danger/40 md:max-w-[80%] px-3.5 py-2.5 text-sm text-danger">{message.text}</div>;
  }
  return (
    <div className="mr-6 flex flex-col gap-2 self-start md:max-w-[80%]">
      <div className="rounded-2xl rounded-bl-md border border-line bg-card px-3.5 py-2.5">
        <Rich text={message.text} />
      </div>
      {message.actions?.map((a) => <ActionCard key={a.id} action={a} />)}
    </div>
  );
}

function Typing() {
  return (
    <div className="flex gap-1 self-start rounded-2xl rounded-bl-md border border-line bg-card px-4 py-3.5" aria-label="Agent is typing">
      {[0, 150, 300].map((d) => (
        <span key={d} className="size-2 animate-bounce rounded-full bg-muted" style={{ animationDelay: `${d}ms` }} />
      ))}
    </div>
  );
}

const STATUS: Record<AgentAction["status"], { label: string; tone: "ok" | "wait" | "bad" | "muted" }> = {
  CONFIRMED: { label: "Sent", tone: "ok" },
  SUBMITTED: { label: "Sending", tone: "wait" },
  UNKNOWN: { label: "Checking", tone: "wait" },
  FAILED: { label: "Failed", tone: "bad" },
};

function ActionCard({ action }: { action: AgentAction }) {
  const status = STATUS[action.status] ?? STATUS.UNKNOWN;
  const tx = action.txHash ? `${EXPLORER}/tx/${action.txHash}` : null;
  if (isBridge(action)) {
    const chain = BRIDGE_CHAINS.find((c) => c.name.toLowerCase() === action.chain.toLowerCase());
    return (
      <div className="rounded-2xl border border-line bg-card p-3">
        <div className="flex items-center justify-between gap-2">
          <p className="text-sm font-semibold">
            Bridge to {chain?.name ?? action.chain}
          </p>
          <Badge tone={status.tone}>{status.label}</Badge>
        </div>
        <p className="tabular mt-1 font-display text-xl font-bold">{action.amount} USDC</p>
        <p className="mt-0.5 text-xs text-muted">
          To {shortAddress(action.address, 6)} · about {action.expectedReceive} USDC arrives
        </p>
        {action.error && <p className="mt-1 text-xs text-danger">{action.error}</p>}
        <p className="mt-2 text-xs text-muted">
          {tx && (
            <a href={tx} target="_blank" rel="noreferrer" className="font-medium text-accent">
              View burn
            </a>
          )}
          {action.status !== "FAILED" && <>{tx && " · "}Track arrival in Activity</>}
        </p>
      </div>
    );
  }
  return (
    <div className="rounded-2xl border border-line bg-card p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-semibold">Payment to {action.bank}</p>
        <Badge tone={status.tone}>{status.label}</Badge>
      </div>
      <p className="tabular mt-1 font-display text-xl font-bold">
        {action.amount} {action.token}
      </p>
      {action.error && <p className="mt-1 text-xs text-danger">{action.error}</p>}
      <p className="mt-2 text-xs text-muted">
        {tx && (
          <a href={tx} target="_blank" rel="noreferrer" className="font-medium text-accent">
            View transaction
          </a>
        )}
        {action.status !== "FAILED" && <>{tx && " · "}Naira payout shows in Activity</>}
      </p>
    </div>
  );
}

// The model writes light Markdown: paragraphs, "- " lists and **bold**.
function Rich({ text }: { text: string }) {
  const blocks = text.trim().split(/\n{2,}/);
  return (
    <div className="flex flex-col gap-2 text-[15px] leading-relaxed">
      {blocks.map((block, i) => {
        const lines = block.split("\n");
        if (lines.every((l) => /^\s*([-*•]|\d+\.)\s+/.test(l))) {
          return (
            <ul key={i} className="flex flex-col gap-1 pl-4">
              {lines.map((l, j) => (
                <li key={j} className="list-disc">
                  {inline(l.replace(/^\s*([-*•]|\d+\.)\s+/, ""))}
                </li>
              ))}
            </ul>
          );
        }
        return (
          <p key={i} className="whitespace-pre-wrap">
            {inline(block)}
          </p>
        );
      })}
    </div>
  );
}

function inline(text: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/).map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2)
      return (
        <code key={i} className="rounded bg-line px-1 font-mono text-[13px]">
          {part.slice(1, -1)}
        </code>
      );
    return part;
  });
}
