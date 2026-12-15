import { useEffect, useState } from "react";
import { Button, Card, ErrorText, errorMessage, inputClass, Label, Sheet } from "../components/ui";
import { TOKENS, type TokenSymbol } from "../config";
import { api } from "../lib/api";
import { formatUnits, parseAmount, shortAddress } from "../lib/format";
import type { WalletData } from "../lib/useWallet";
import { addAgentRule, removeAgentRule, type AgentRule } from "../lib/wallet";
import { DirectBridgeCard } from "./DirectBridge";

export function Agent({ wallet, data }: { wallet: string; data: WalletData }) {
  const [agentKey, setAgentKey] = useState<string | null | undefined>(undefined);
  const [enabling, setEnabling] = useState<TokenSymbol | null>(null);

  useEffect(() => {
    api.agent().then(
      (a) => setAgentKey(a.publicKey),
      () => setAgentKey(null),
    );
  }, []);

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">Limits</h1>
      <p className="text-sm text-muted">
        The agent has its own key on your wallet. The contract only lets it send stablecoins to bank accounts you allowed,
        up to a daily limit. It can't change its own limits or approve accounts.
      </p>

      <Card>
        <p className="text-sm text-muted">Agent key</p>
        <p className="mt-1 font-mono text-sm">
          {agentKey === undefined ? "Loading…" : agentKey ? shortAddress(agentKey, 8) : "Agent service not connected"}
        </p>
      </Card>

      {TOKENS.map((t) => {
        const [rule, ...extras] = data.rules.filter((r) => r.token === t.symbol);
        return rule ? (
          <RuleCard key={t.symbol} rule={rule} extras={extras} data={data} />
        ) : (
          <Card key={t.symbol} className="flex items-center justify-between">
            <div>
              <p className="font-semibold">{t.symbol}</p>
              <p className="text-sm text-muted">Agent can't spend {t.symbol}</p>
            </div>
            <Button className="h-10 text-sm" disabled={!agentKey} onClick={() => setEnabling(t.symbol)}>
              Turn on
            </Button>
          </Card>
        );
      })}

      <DirectBridgeCard wallet={wallet} agentKey={agentKey} data={data} />

      {enabling && agentKey && (
        <EnableSheet token={enabling} agentKey={agentKey} data={data} onClose={() => setEnabling(null)} />
      )}
    </div>
  );
}

function RuleCard({ rule, extras, data }: { rule: AgentRule; extras: AgentRule[]; data: WalletData }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const left = rule.limit > rule.spent ? rule.limit - rule.spent : 0n;
  const pct = rule.limit > 0n ? Number((rule.spent * 100n) / rule.limit) : 0;

  // A repeated setup can leave two rules for one token. Each has its own
  // daily limit, so together they'd let the agent spend more than intended.
  async function removeExtras() {
    setBusy(true);
    setError(null);
    try {
      for (const extra of extras) await removeAgentRule(extra.id);
      await data.refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function turnOff() {
    setBusy(true);
    setError(null);
    try {
      await removeAgentRule(rule.id);
      await data.refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <div className="flex items-center justify-between">
        <p className="font-semibold">{rule.token}</p>
        <span className="text-sm text-accent">On</span>
      </div>
      <p className="tabular mt-2 text-3xl font-bold">${formatUnits(left)}</p>
      <p className="text-sm text-muted">left today of ${formatUnits(rule.limit)}</p>
      <div className="mt-3 h-2 overflow-hidden rounded-full bg-line">
        <div className="h-full rounded-full bg-accent" style={{ width: `${Math.min(100, pct)}%` }} />
      </div>
      <p className="mt-2 text-xs text-muted">Each payment frees up about a day after it was made.</p>
      <p className="mt-3 text-sm">
        Can pay {rule.recipients.length} bank account{rule.recipients.length === 1 ? "" : "s"}
      </p>
      {extras.length > 0 && (
        <div className="mt-4 rounded-xl border border-warn/40 bg-warn/10 p-3 text-sm">
          <p>
            <span className="font-semibold text-warn">
              {extras.length === 1 ? "There's a second" : `There are ${extras.length} more`} {rule.token} rule
              {extras.length === 1 ? "" : "s"} for the agent.
            </span>{" "}
            Each has its own daily limit, so together they let it spend more than you set. Remove the extra one
            {extras.length === 1 ? "" : "s"} to keep a single limit.
          </p>
          <Button className="mt-3 h-10 w-full text-sm" busy={busy} onClick={removeExtras}>
            Remove extra rule{extras.length === 1 ? "" : "s"}
          </Button>
        </div>
      )}
      <Button variant="danger" className="mt-4 h-10 w-full text-sm" busy={busy} onClick={turnOff}>
        Turn off for {rule.token}
      </Button>
      <ErrorText error={error} />
    </Card>
  );
}

function EnableSheet({ token, agentKey, data, onClose }: { token: TokenSymbol; agentKey: string; data: WalletData; onClose: () => void }) {
  const [limit, setLimit] = useState("50");
  const [selected, setSelected] = useState<string[]>(data.bankAccounts.map((b) => b.address));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function enable() {
    setBusy(true);
    setError(null);
    try {
      await addAgentRule(agentKey, token, parseAmount(limit), selected);
      await data.refresh();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet title={`Let the agent spend ${token}`} onClose={onClose}>
      <Label>Daily limit (USD)</Label>
      <input className={`${inputClass} tabular text-lg`} inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value)} />
      <p className="mt-1 text-xs text-muted">Rolling 24 hours, enforced by the contract.</p>

      <div className="mt-5">
        <Label>Bank accounts it may pay</Label>
        {data.bankAccounts.length === 0 ? (
          <p className="text-sm text-muted">None yet. You can allow accounts later from Banks.</p>
        ) : (
          <div className="space-y-2">
            {data.bankAccounts.map((b) => (
              <label key={b.id} className="flex items-center gap-3 rounded-xl border border-line p-3">
                <input
                  type="checkbox"
                  className="size-5 accent-[var(--accent)]"
                  checked={selected.includes(b.address)}
                  onChange={(e) => setSelected((s) => (e.target.checked ? [...s, b.address] : s.filter((a) => a !== b.address)))}
                />
                <span className="min-w-0">
                  <span className="block truncate font-medium">{b.accountName}</span>
                  <span className="block text-sm text-muted">
                    {b.bankName} · {b.accountNumber}
                  </span>
                </span>
              </label>
            ))}
          </div>
        )}
      </div>

      <Button className="mt-5 w-full" busy={busy} onClick={enable}>
        Confirm with passkey
      </Button>
      <ErrorText error={error} />
    </Sheet>
  );
}
