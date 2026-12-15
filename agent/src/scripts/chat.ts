// Chat with a running agent from the terminal:
//   pnpm --filter @nairarail/agent chat C...WALLET [http://localhost:8788]
import { createInterface } from "node:readline/promises";

const [wallet, base = `http://localhost:${process.env.PORT ?? 8788}`] = process.argv.slice(2);
if (!wallet) {
  console.error("usage: pnpm chat <wallet C... address> [agent url]");
  process.exit(1);
}

const rl = createInterface({ input: process.stdin, output: process.stdout });
let conversationId: string | undefined;
console.log(`Chatting as ${wallet} (empty line to quit)`);
for (;;) {
  const message = (await rl.question("> ")).trim();
  if (!message) break;
  const res = await fetch(`${base}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet, message, conversationId }),
  });
  const body = (await res.json()) as { conversationId?: string; reply?: string; payments?: unknown[]; error?: string };
  if (!res.ok) {
    console.log(`! ${body.error ?? res.status}`);
    continue;
  }
  conversationId = body.conversationId;
  console.log(`\n${body.reply}\n`);
  for (const p of body.payments ?? []) console.log(`  payment: ${JSON.stringify(p)}`);
}
rl.close();
