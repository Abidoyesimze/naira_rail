import { useState } from "react";
import { Badge, Button, Card, ErrorText, errorMessage, inputClass, Label, Sheet } from "../components/ui";
import { BRIDGE_CHAINS } from "../config";
import { api, type BridgeChain, type BridgeDestination } from "../lib/api";
import { formatUnits, parseAmount, shortAddress } from "../lib/format";
import type { WalletData } from "../lib/useWallet";
import { approveBankAddress, ownerPays, revokeBankAddress, setDirectBridging } from "../lib/wallet";

// Bridge addresses: USDC sent to one is moved to an address on Base,
// Arbitrum or Ethereum with Circle's CCTP. Like a bank account, each has its
// own Stellar address, and the agent can only use the ones you allow.

export function BridgeAddresses({ wallet, data }: { wallet: string; data: WalletData }) {
  const [adding, setAdding] = useState(false);
  const [sending, setSending] = useState<BridgeDestination | null>(null);

  return (
    <div className="space-y-4 pt-4">
      <div className="flex items-center justify-between">
        <h2 className="font-display text-xl font-bold">Other chains</h2>
        <Button className="h-10 text-sm" onClick={() => setAdding(true)}>
          + Add
        </Button>
      </div>
      <p className="text-sm text-muted">
        Move USDC to your address on Base, Arbitrum or Ethereum with Circle's CCTP. Circle's fee comes out of what
        arrives. The agent can only bridge to addresses you allow: directly, checked by our bridge-guard contract (turn
        it on in the Limits tab), or through the address's NairaRail bridge address.
      </p>

      {data.bridgeDestinations.length === 0 ? (
        <Card>
          <p className="text-sm text-muted">No addresses yet.</p>
        </Card>
      ) : (
        data.bridgeDestinations.map((d) => (
          <DestinationCard key={d.id} wallet={wallet} destination={d} data={data} onSend={() => setSending(d)} />
        ))
      )}

      {adding && <AddDestination wallet={wallet} data={data} onClose={() => setAdding(false)} />}
      {sending && <SendSheet destination={sending} data={data} onClose={() => setSending(null)} />}
    </div>
  );
}

function DestinationCard({ wallet, destination, data, onSend }: { wallet: string; destination: BridgeDestination; data: WalletData; onSend: () => void }) {
  const [busy, setBusy] = useState<"direct" | "address" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Only USDC crosses chains, so only the agent's USDC rule matters here.
  const rule = data.rules.find((r) => r.token === "USDC");
  const allowed = !!rule?.recipients.includes(destination.address);
  // Direct: the agent burns itself and the bridge-guard contract checks it.
  const bridge = data.directBridge;
  const domain = BRIDGE_CHAINS.find((c) => c.name === destination.chain)!.domain;
  const isThis = (d: { domain: number; evmAddress: string }) => d.domain === domain && d.evmAddress.toLowerCase() === destination.evmAddress;
  const direct = !!bridge?.destinations.some(isThis);

  async function run(which: "direct" | "address", action: () => Promise<void>) {
    setBusy(which);
    setError(null);
    try {
      await action();
      await data.refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  const toggle = () =>
    run("address", () => (allowed ? revokeBankAddress(wallet, rule!, destination.address) : approveBankAddress(wallet, rule!, destination.address)));

  const toggleDirect = () =>
    run("direct", () =>
      setDirectBridging(wallet, bridge!.id, {
        destinations: direct
          ? bridge!.destinations.filter((d) => !isThis(d))
          : [...bridge!.destinations, { domain, evmAddress: destination.evmAddress }],
        dailyLimit: bridge!.dailyLimit,
        maxFeeBps: bridge!.maxFeeBps,
      }),
    );

  return (
    <Card>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-semibold">{destination.chain}</p>
          <p className="truncate font-mono text-sm text-muted">{shortAddress(destination.evmAddress, 8)}</p>
        </div>
        <button onClick={onSend} className="shrink-0 rounded-lg border border-line px-3 py-1.5 text-sm font-medium">
          Send
        </button>
      </div>
      <button
        onClick={() => navigator.clipboard?.writeText(destination.address)}
        className="mt-3 w-full truncate rounded-lg bg-bg px-3 py-2 text-left font-mono text-xs text-muted"
        title="Copy this address's Stellar bridge address (USDC only)"
      >
        {shortAddress(destination.address, 10)} ⧉
      </button>
      {(bridge || rule) && (
        <div className="mt-3 flex flex-wrap gap-2">
          {bridge && (
            <button disabled={busy !== null} onClick={toggleDirect} className="flex items-center gap-1.5 rounded-full border border-line px-3 py-1 text-xs">
              {busy === "direct" ? "Confirm with passkey…" : "Agent (direct)"}
              <Badge tone={direct ? "ok" : "muted"}>{direct ? "allowed" : "off"}</Badge>
            </button>
          )}
          {rule && (
            <button disabled={busy !== null} onClick={toggle} className="flex items-center gap-1.5 rounded-full border border-line px-3 py-1 text-xs">
              {busy === "address" ? "Confirm with passkey…" : "Agent (via bridge address)"}
              <Badge tone={allowed ? "ok" : "muted"}>{allowed ? "allowed" : "off"}</Badge>
            </button>
          )}
        </div>
      )}
      <ErrorText error={error} />
    </Card>
  );
}

function AddDestination({ wallet, data, onClose }: { wallet: string; data: WalletData; onClose: () => void }) {
  const [chain, setChain] = useState<BridgeChain>("Base");
  const [address, setAddress] = useState("");
  const [added, setAdded] = useState<BridgeDestination | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rule = data.rules.find((r) => r.token === "USDC");
  const valid = /^0x[0-9a-fA-F]{40}$/.test(address.trim());

  async function add() {
    setBusy(true);
    setError(null);
    try {
      setAdded(await api.registerBridgeDestination(wallet, chain, address.trim()));
      await data.refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function allowAgent() {
    if (!added || !rule) return;
    setBusy(true);
    setError(null);
    try {
      if (!rule.recipients.includes(added.address)) await approveBankAddress(wallet, rule, added.address);
      await data.refresh();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (added) {
    return (
      <Sheet title="Address added" onClose={onClose}>
        <Card className="bg-bg">
          <p className="text-sm text-muted">{added.chain}</p>
          <p className="mt-1 break-all font-mono text-sm">{added.evmAddress}</p>
        </Card>
        {rule ? (
          <>
            <p className="mt-4 text-sm text-muted">Let the agent bridge USDC here, within its daily USDC limit? You'll confirm with your passkey.</p>
            <Button className="mt-3 w-full" busy={busy} onClick={allowAgent}>
              Allow agent to bridge
            </Button>
          </>
        ) : (
          <p className="mt-4 text-sm text-muted">Turn the agent on for USDC in the Limits tab to let it bridge here.</p>
        )}
        <Button variant="ghost" className="mt-2 w-full" onClick={onClose}>
          Not now
        </Button>
        <ErrorText error={error} />
      </Sheet>
    );
  }

  return (
    <Sheet title="Add an address on another chain" onClose={onClose}>
      <Label>Chain</Label>
      <div className="grid grid-cols-3 gap-2">
        {BRIDGE_CHAINS.map((c) => (
          <button
            key={c.name}
            onClick={() => setChain(c.name)}
            className={`rounded-xl border p-3 text-left ${chain === c.name ? "border-accent" : "border-line"}`}
          >
            <p className="text-sm font-semibold">{c.name}</p>
            <p className="text-xs text-muted">fee {c.fee}</p>
          </button>
        ))}
      </div>
      <div className="mt-4">
        <Label>Your address on {chain}</Label>
        <input
          className={`${inputClass} font-mono text-sm`}
          placeholder="0x…"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          value={address}
          onChange={(e) => setAddress(e.target.value)}
        />
        <p className="mt-1 text-xs text-muted">
          An ordinary wallet address you control. USDC arrives there directly; you don't need gas on {chain}.
        </p>
      </div>
      <Button className="mt-5 w-full" busy={busy} disabled={!valid} onClick={add}>
        Add address
      </Button>
      <ErrorText error={error} />
    </Sheet>
  );
}

function SendSheet({ destination, data, onClose }: { destination: BridgeDestination; data: WalletData; onClose: () => void }) {
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const fee = BRIDGE_CHAINS.find((c) => c.name === destination.chain)?.fee;

  async function send() {
    setBusy(true);
    setError(null);
    try {
      const units = parseAmount(amount);
      if (units < 10_000_000n) throw new Error("Bridge at least 1 USDC; Circle's fee would eat less.");
      // Whole micro-dollars only: CCTP carries 6 decimals.
      await ownerPays("USDC", destination.address, units - (units % 10n));
      await data.refresh();
      setSent(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet title={`Send USDC to ${destination.chain}`} onClose={onClose}>
      {sent ? (
        <>
          <p className="text-lg font-semibold">Sent ✓</p>
          <p className="mt-1 text-sm text-muted">
            NairaRail burns it on Stellar and Circle mints it on {destination.chain}, usually within a few minutes. Follow it
            in Activity.
          </p>
          <Button className="mt-4 w-full" onClick={onClose}>
            Done
          </Button>
        </>
      ) : (
        <>
          <p className="break-all font-mono text-xs text-muted">{destination.evmAddress}</p>
          <div className="mt-4">
            <Label>Amount (USDC)</Label>
            <input className={`${inputClass} tabular text-lg`} inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
            <p className="mt-1 text-xs text-muted">
              {data.balances ? formatUnits(data.balances.USDC) : "—"} USDC available · Circle's fee {fee}, taken from what arrives
            </p>
          </div>
          <Button className="mt-5 w-full" busy={busy} disabled={!amount} onClick={send}>
            Send with passkey
          </Button>
          <ErrorText error={error} />
        </>
      )}
    </Sheet>
  );
}
