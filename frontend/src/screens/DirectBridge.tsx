import { useState } from "react";
import { Button, Card, ErrorText, errorMessage, inputClass, Label, Sheet } from "../components/ui";
import { BRIDGE_CHAINS, EXPLORER, CONTRACTS } from "../config";
import { formatUnits, parseAmount, shortAddress } from "../lib/format";
import type { WalletData } from "../lib/useWallet";
import { approveCctp, enableDirectBridging, removeAgentRule, type DirectDestination } from "../lib/wallet";

// The Limits tab's bridging card. With it on, the agent burns USDC with
// Circle's CCTP straight from the wallet, and NairaRail's bridge-guard
// contract checks every burn: listed address, Circle's forwarding, fee cap,
// daily limit. CCTP can only take what the owner approved.

export const chainName = (domain: number) => BRIDGE_CHAINS.find((c) => c.domain === domain)?.name ?? `domain ${domain}`;

export function DirectBridgeCard({ wallet, agentKey, data }: { wallet: string; agentKey: string | null | undefined; data: WalletData }) {
  const [enabling, setEnabling] = useState(false);
  const [renewing, setRenewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bridge = data.directBridge;

  async function turnOff() {
    if (!bridge) return;
    setBusy(true);
    setError(null);
    try {
      await removeAgentRule(bridge.id);
      await data.refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (!bridge) {
    return (
      <Card>
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="font-semibold">Bridge to other chains</p>
            <p className="text-sm text-muted">Agent can't bridge on its own</p>
          </div>
          <Button className="h-10 shrink-0 text-sm" disabled={!agentKey} onClick={() => setEnabling(true)}>
            Turn on
          </Button>
        </div>
        <p className="mt-3 text-xs text-muted">
          The agent burns USDC with Circle's CCTP straight from your wallet, and our{" "}
          <a className="underline" href={`${EXPLORER}/contract/${CONTRACTS.bridgeGuardPolicy}`} target="_blank" rel="noreferrer">
            bridge-guard contract
          </a>{" "}
          checks every burn: only your addresses, only through Circle, within your fee cap and daily limit.
        </p>
        {enabling && agentKey && <EnableSheet wallet={wallet} agentKey={agentKey} data={data} onClose={() => setEnabling(false)} />}
      </Card>
    );
  }

  const left = bridge.dailyLimit > bridge.spent ? bridge.dailyLimit - bridge.spent : 0n;
  const pct = bridge.dailyLimit > 0n ? Number((bridge.spent * 100n) / bridge.dailyLimit) : 0;
  return (
    <Card>
      <div className="flex items-center justify-between">
        <p className="font-semibold">Bridge to other chains</p>
        <span className="text-sm text-accent">On</span>
      </div>
      <p className="tabular mt-2 text-3xl font-bold">${formatUnits(left)}</p>
      <p className="text-sm text-muted">left today of ${formatUnits(bridge.dailyLimit)} · fee cap {bridge.maxFeeBps / 100}%</p>
      <div className="mt-3 h-2 overflow-hidden rounded-full bg-line">
        <div className="h-full rounded-full bg-accent" style={{ width: `${Math.min(100, pct)}%` }} />
      </div>
      <p className="mt-3 text-sm">
        CCTP may take <span className="tabular font-semibold">${formatUnits(bridge.allowance)}</span> more
        {bridge.allowance === 0n && <span className="text-danger"> (expired or used up)</span>}
      </p>
      <div className="mt-3 space-y-1">
        {bridge.destinations.length === 0 ? (
          <p className="text-sm text-muted">No addresses yet. Allow some under Banks → Other chains.</p>
        ) : (
          bridge.destinations.map((d) => (
            <p key={`${d.domain}:${d.evmAddress}`} className="text-sm">
              {chainName(d.domain)} <span className="font-mono text-muted">{shortAddress(d.evmAddress, 6)}</span>
            </p>
          ))
        )}
      </div>
      <div className="mt-4 grid grid-cols-2 gap-2">
        <Button variant="ghost" className="h-10 text-sm" onClick={() => setRenewing(true)}>
          Renew allowance
        </Button>
        <Button variant="danger" className="h-10 text-sm" busy={busy} onClick={turnOff}>
          Turn off
        </Button>
      </div>
      <ErrorText error={error} />
      {renewing && <RenewSheet wallet={wallet} data={data} onClose={() => setRenewing(false)} />}
    </Card>
  );
}

function EnableSheet({ wallet, agentKey, data, onClose }: { wallet: string; agentKey: string; data: WalletData; onClose: () => void }) {
  const options: DirectDestination[] = data.bridgeDestinations.map((d) => ({
    domain: BRIDGE_CHAINS.find((c) => c.name === d.chain)!.domain,
    evmAddress: d.evmAddress,
  }));
  const [selected, setSelected] = useState<DirectDestination[]>(options);
  const [limit, setLimit] = useState("50");
  const [feeCap, setFeeCap] = useState("5");
  const [allowance, setAllowance] = useState("200");
  const [days, setDays] = useState("30");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = (d: DirectDestination) => `${d.domain}:${d.evmAddress}`;

  async function enable() {
    setBusy(true);
    setError(null);
    try {
      const bps = Math.round(Number(feeCap) * 100);
      if (!Number.isFinite(bps) || bps < 0 || bps > 1000) throw new Error("Fee cap must be between 0% and 10%.");
      const d = Number(days);
      if (!Number.isInteger(d) || d < 1 || d > 90) throw new Error("Allow CCTP for 1 to 90 days.");
      await enableDirectBridging(agentKey, wallet, { destinations: selected, dailyLimit: parseAmount(limit), maxFeeBps: bps }, parseAmount(allowance), d);
      await data.refresh();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet title="Let the agent bridge USDC" onClose={onClose}>
      <Label>Addresses it may bridge to</Label>
      {options.length === 0 ? (
        <p className="text-sm text-muted">None yet. Add your addresses under Banks → Other chains first, or add them to this later.</p>
      ) : (
        <div className="space-y-2">
          {options.map((d) => (
            <label key={key(d)} className="flex items-center gap-3 rounded-xl border border-line p-3">
              <input
                type="checkbox"
                className="size-5 accent-[var(--accent)]"
                checked={selected.some((s) => key(s) === key(d))}
                onChange={(e) => setSelected((s) => (e.target.checked ? [...s, d] : s.filter((x) => key(x) !== key(d))))}
              />
              <span className="min-w-0">
                <span className="block font-medium">{chainName(d.domain)}</span>
                <span className="block truncate font-mono text-sm text-muted">{d.evmAddress}</span>
              </span>
            </label>
          ))}
        </div>
      )}

      <div className="mt-5 grid grid-cols-2 gap-3">
        <div>
          <Label>Daily limit (USD)</Label>
          <input className={`${inputClass} tabular`} inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value)} />
        </div>
        <div>
          <Label>Fee cap (%)</Label>
          <input className={`${inputClass} tabular`} inputMode="decimal" value={feeCap} onChange={(e) => setFeeCap(e.target.value)} />
        </div>
      </div>
      <p className="mt-1 text-xs text-muted">Ethereum's fee is about $0.90, so a 5% cap means bridges there of $18 or more.</p>

      <div className="mt-5 grid grid-cols-2 gap-3">
        <div>
          <Label>CCTP may take (USD)</Label>
          <input className={`${inputClass} tabular`} inputMode="decimal" value={allowance} onChange={(e) => setAllowance(e.target.value)} />
        </div>
        <div>
          <Label>For (days)</Label>
          <input className={`${inputClass} tabular`} inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} />
        </div>
      </div>
      <p className="mt-1 text-xs text-muted">The most that can ever be bridged until you renew, on top of the daily limit.</p>

      <Button className="mt-5 w-full" busy={busy} onClick={enable}>
        Confirm with passkey (2 steps)
      </Button>
      <ErrorText error={error} />
    </Sheet>
  );
}

function RenewSheet({ wallet, data, onClose }: { wallet: string; data: WalletData; onClose: () => void }) {
  const [amount, setAmount] = useState("200");
  const [days, setDays] = useState("30");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function renew() {
    setBusy(true);
    setError(null);
    try {
      const d = Number(days);
      if (!Number.isInteger(d) || d < 1 || d > 90) throw new Error("Allow CCTP for 1 to 90 days.");
      // Replaces the current allowance (it doesn't add to it).
      await approveCctp(wallet, parseAmount(amount), d);
      await data.refresh();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet title="Renew CCTP allowance" onClose={onClose}>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label>CCTP may take (USD)</Label>
          <input className={`${inputClass} tabular`} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </div>
        <div>
          <Label>For (days)</Label>
          <input className={`${inputClass} tabular`} inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} />
        </div>
      </div>
      <p className="mt-1 text-xs text-muted">This replaces what's left of the current allowance.</p>
      <Button className="mt-5 w-full" busy={busy} onClick={renew}>
        Confirm with passkey
      </Button>
      <ErrorText error={error} />
    </Sheet>
  );
}
