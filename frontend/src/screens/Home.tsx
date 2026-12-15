import { QRCodeSVG } from "qrcode.react";
import { useState } from "react";
import { Card, Sheet } from "../components/ui";
import { TOKENS } from "../config";
import { formatUnits, naira, shortAddress } from "../lib/format";
import type { WalletData } from "../lib/useWallet";
import { PayoutRow } from "./Activity";

type Tab = "chat" | "home" | "banks" | "agent" | "activity";

export function Home({ wallet, data, go }: { wallet: string; data: WalletData; go: (tab: Tab) => void }) {
  const [receiving, setReceiving] = useState(false);
  const total = data.balances ? Object.values(data.balances).reduce((a, b) => a + b, 0n) : null;
  const sent = data.payouts.filter((p) => p.status === "SENT");
  const nairaSent = sent.reduce((sum, p) => sum + Number(p.nairaAmount ?? 0), 0);

  return (
    <div className="space-y-4">
      <header className="flex items-center justify-between">
        <div className="flex items-center gap-2 md:hidden">
          <img src="/icon.svg" alt="" className="size-8 rounded-lg" />
          <span className="font-semibold">NairaRail</span>
        </div>
        {/* Wider screens show the logo in the sidebar. */}
        <h1 className="hidden text-2xl font-bold md:block">Home</h1>
        <button onClick={() => navigator.clipboard?.writeText(wallet)} className="rounded-full border border-line px-3 py-1 text-xs text-muted">
          {shortAddress(wallet)} ⧉
        </button>
      </header>

      <Card>
        <p className="text-sm text-muted">Wallet balance</p>
        <p className="tabular mt-1 text-4xl font-bold">${total === null ? "—" : formatUnits(total)}</p>
        <div className="mt-3 flex gap-4 text-sm text-muted">
          {TOKENS.map((t) => (
            <span key={t.symbol} className="tabular">
              {data.balances ? formatUnits(data.balances[t.symbol]) : "—"} {t.symbol}
            </span>
          ))}
        </div>
        <button onClick={() => setReceiving(true)} className="mt-4 h-11 w-full rounded-xl bg-accent font-semibold text-accent-ink">
          Add funds
        </button>
      </Card>

      <Card>
        <div className="flex items-center justify-between">
          <p className="font-semibold">Agent today</p>
          <button onClick={() => go("agent")} className="text-sm text-accent">
            Manage
          </button>
        </div>
        {data.rules.length === 0 ? (
          <p className="mt-2 text-sm text-muted">The agent can't pay anyone yet. Give it a daily limit in Limits to start.</p>
        ) : (
          data.rules.map((rule) => {
            const pct = rule.limit > 0n ? Number((rule.spent * 100n) / rule.limit) : 0;
            return (
              <div key={rule.id} className="mt-3">
                <div className="tabular flex justify-between text-sm">
                  <span>{rule.token}</span>
                  <span className="text-muted">
                    ${formatUnits(rule.spent)} of ${formatUnits(rule.limit)}
                  </span>
                </div>
                <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-line">
                  <div className="h-full rounded-full bg-accent" style={{ width: `${Math.min(100, pct)}%` }} />
                </div>
              </div>
            );
          })
        )}
      </Card>

      <div className="grid grid-cols-2 gap-3">
        <Card>
          <p className="text-sm text-muted">Paid out</p>
          <p className="tabular mt-1 text-xl font-bold">{naira(nairaSent)}</p>
        </Card>
        <Card>
          <p className="text-sm text-muted">Bank accounts</p>
          <p className="tabular mt-1 text-xl font-bold">{data.bankAccounts.length}</p>
        </Card>
      </div>

      <div>
        <div className="mb-2 flex items-center justify-between">
          <p className="font-semibold">Recent</p>
          <button onClick={() => go("activity")} className="text-sm text-accent">
            See all
          </button>
        </div>
        {data.payouts.length === 0 ? (
          <p className="text-sm text-muted">No payouts yet.</p>
        ) : (
          <div className="space-y-2">
            {data.payouts.slice(0, 3).map((p) => (
              <PayoutRow key={p.eventId} payout={p} banks={data.bankAccounts} destinations={data.bridgeDestinations} />
            ))}
          </div>
        )}
      </div>

      {data.error && <p className="text-xs text-warn">Some data couldn't refresh: {data.error}</p>}

      {receiving && (
        <Sheet title="Add funds" onClose={() => setReceiving(false)}>
          <div className="flex justify-center rounded-2xl bg-white p-4">
            <QRCodeSVG value={wallet} size={196} />
          </div>
          <p className="mt-4 text-sm text-muted">Send USDC or USDT0 on Stellar to your wallet address:</p>
          <button
            onClick={() => navigator.clipboard?.writeText(wallet)}
            className="mt-2 w-full break-all rounded-xl border border-line p-3 text-left font-mono text-sm"
          >
            {wallet}
          </button>
          <p className="mt-3 text-xs text-muted">
            This is a contract address (starts with C). Only send from a Stellar wallet that supports contract addresses.
            Don't send XLM or other assets.
          </p>
        </Sheet>
      )}
    </div>
  );
}
