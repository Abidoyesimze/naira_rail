import { useState } from "react";
import { Button, ErrorText, errorMessage, inputClass } from "../components/ui";
import { connectWallet, createWallet } from "../lib/wallet";

export function Welcome({ onReady }: { onReady: (wallet: string) => void }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<"create" | "connect" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run(kind: "create" | "connect") {
    setBusy(kind);
    setError(null);
    try {
      let wallet: string | null;
      if (kind === "create") {
        wallet = await createWallet(name.trim() || "NairaRail wallet");
      } else {
        wallet = await connectWallet(true);
      }
      if (wallet) onReady(wallet);
      else setError("No NairaRail wallet found for that passkey.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="safe-top safe-bottom mx-auto flex min-h-dvh max-w-md flex-col px-5">
      <a href="/" className="pt-2 text-sm text-muted hover:text-ink">
        ← What is NairaRail?
      </a>
      <div className="flex flex-1 flex-col justify-center">
        <img src="/icon.svg" alt="" className="mb-8 size-16 rounded-2xl" />
        <h1 className="font-display text-4xl font-extrabold leading-[1.05] tracking-tight">
          Your AI agent pays Nigerian banks.
          <br />
          <span className="text-accent">You set the limits.</span>
        </h1>
        <p className="mt-4 text-muted">
          Approve the bank accounts it may pay and how much per day. The Stellar contract enforces both, so the agent
          can't go around them. Stablecoins arrive as naira.
        </p>
        <ul className="mt-6 space-y-2 text-sm">
          {["No seed phrase: your passkey is the key", "Any Nigerian bank account", "USDC or USDT0 in, naira out"].map((line) => (
            <li key={line} className="flex items-center gap-2">
              <span className="text-accent">✓</span> {line}
            </li>
          ))}
        </ul>
      </div>
      <div className="space-y-3 pb-4">
        <input
          className={inputClass}
          placeholder="Wallet name (e.g. your name)"
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={40}
        />
        <Button className="w-full" busy={busy === "create"} disabled={busy !== null} onClick={() => run("create")}>
          Create wallet with passkey
        </Button>
        <Button variant="ghost" className="w-full" busy={busy === "connect"} disabled={busy !== null} onClick={() => run("connect")}>
          I already have one
        </Button>
        <ErrorText error={error} />
        <p className="pt-2 text-center text-xs text-muted">On Stellar mainnet. Real money: start small.</p>
      </div>
    </div>
  );
}
