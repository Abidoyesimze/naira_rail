import { useEffect, useMemo, useState } from "react";
import { Badge, Button, Card, ErrorText, errorMessage, inputClass, Label, Sheet } from "../components/ui";
import { TOKENS, type TokenSymbol } from "../config";
import { api, type Bank, type BankAccount } from "../lib/api";
import { formatUnits, parseAmount, shortAddress } from "../lib/format";
import type { WalletData } from "../lib/useWallet";
import { approveBankAddress, ownerPays, revokeBankAddress, type AgentRule } from "../lib/wallet";
import { BridgeAddresses } from "./BridgeAddresses";

export function Banks({ wallet, data }: { wallet: string; data: WalletData }) {
  const [adding, setAdding] = useState(false);
  const [paying, setPaying] = useState<BankAccount | null>(null);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">Bank accounts</h1>
        <Button className="h-10 text-sm" onClick={() => setAdding(true)}>
          + Add
        </Button>
      </div>
      <p className="text-sm text-muted">
        Each account gets its own Stellar address. Stablecoins sent there are paid out in naira to that account. The
        agent can only pay accounts you allow.
      </p>

      {data.bankAccounts.length === 0 ? (
        <Card>
          <p className="text-sm text-muted">No bank accounts yet. Add one to start.</p>
        </Card>
      ) : (
        data.bankAccounts.map((account) => (
          <BankCard key={account.id} wallet={wallet} account={account} rules={data.rules} onPay={() => setPaying(account)} onChange={data.refresh} />
        ))
      )}

      {adding && <AddBank wallet={wallet} rules={data.rules} onClose={() => setAdding(false)} onDone={data.refresh} />}
      {paying && <PaySheet account={paying} data={data} onClose={() => setPaying(null)} />}

      <BridgeAddresses wallet={wallet} data={data} />
    </div>
  );
}

function BankCard(props: { wallet: string; account: BankAccount; rules: AgentRule[]; onPay: () => void; onChange: () => Promise<void> }) {
  const { wallet, account, rules } = props;
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function toggle(rule: AgentRule, allowed: boolean) {
    setBusy(rule.id);
    setError(null);
    try {
      if (allowed) await revokeBankAddress(wallet, rule, account.address);
      else await approveBankAddress(wallet, rule, account.address);
      await props.onChange();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate font-semibold">{account.accountName}</p>
          <p className="text-sm text-muted">
            {account.bankName} · {account.accountNumber}
          </p>
        </div>
        <button onClick={props.onPay} className="shrink-0 rounded-lg border border-line px-3 py-1.5 text-sm font-medium">
          Pay
        </button>
      </div>
      <button
        onClick={() => navigator.clipboard?.writeText(account.address)}
        className="mt-3 w-full truncate rounded-lg bg-bg px-3 py-2 text-left font-mono text-xs text-muted"
        title="Copy this account's Stellar address"
      >
        {shortAddress(account.address, 10)} ⧉
      </button>
      {rules.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2">
          {rules.map((rule) => {
            const allowed = rule.recipients.includes(account.address);
            return (
              <button
                key={rule.id}
                disabled={busy !== null}
                onClick={() => toggle(rule, allowed)}
                className="flex items-center gap-1.5 rounded-full border border-line px-3 py-1 text-xs"
              >
                {busy === rule.id ? "Confirm with passkey…" : <>Agent ({rule.token})</>}
                <Badge tone={allowed ? "ok" : "muted"}>{allowed ? "allowed" : "off"}</Badge>
              </button>
            );
          })}
        </div>
      )}
      <ErrorText error={error} />
    </Card>
  );
}

function AddBank({ wallet, rules, onClose, onDone }: { wallet: string; rules: AgentRule[]; onClose: () => void; onDone: () => Promise<void> }) {
  const [banks, setBanks] = useState<Bank[]>([]);
  const [query, setQuery] = useState("");
  const [bank, setBank] = useState<Bank | null>(null);
  const [number, setNumber] = useState("");
  const [account, setAccount] = useState<BankAccount | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.banks().then(setBanks, (err) => setError(errorMessage(err)));
  }, []);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (q ? banks.filter((b) => b.name.toLowerCase().includes(q)) : banks).slice(0, 8);
  }, [banks, query]);

  async function verify() {
    if (!bank) return;
    setBusy(true);
    setError(null);
    try {
      setAccount(await api.registerBankAccount(wallet, bank.code, number));
      await onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function allowAgent() {
    if (!account) return;
    setBusy(true);
    setError(null);
    try {
      // One passkey confirmation per token rule.
      for (const rule of rules) {
        if (!rule.recipients.includes(account.address)) await approveBankAddress(wallet, rule, account.address);
      }
      await onDone();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (account) {
    return (
      <Sheet title="Bank account added" onClose={onClose}>
        <Card className="bg-bg">
          <p className="text-sm text-muted">Account name from the bank</p>
          <p className="mt-1 text-lg font-semibold">{account.accountName} ✓</p>
          <p className="text-sm text-muted">
            {account.bankName} · {account.accountNumber}
          </p>
        </Card>
        {rules.length > 0 ? (
          <>
            <p className="mt-4 text-sm text-muted">
              Let the agent pay this account? You'll confirm with your passkey{rules.length > 1 ? ` (${rules.length} times, once per token)` : ""}.
            </p>
            <Button className="mt-3 w-full" busy={busy} onClick={allowAgent}>
              Allow agent to pay
            </Button>
          </>
        ) : (
          <p className="mt-4 text-sm text-muted">Set the agent up in the Limits tab to let it pay this account.</p>
        )}
        <Button variant="ghost" className="mt-2 w-full" onClick={onClose}>
          Not now
        </Button>
        <ErrorText error={error} />
      </Sheet>
    );
  }

  return (
    <Sheet title="Add bank account" onClose={onClose}>
      <Label>Bank</Label>
      {bank ? (
        <button onClick={() => setBank(null)} className={`${inputClass} flex items-center justify-between text-left`}>
          {bank.name} <span className="text-sm text-muted">change</span>
        </button>
      ) : (
        <>
          <input className={inputClass} placeholder="Search banks" value={query} onChange={(e) => setQuery(e.target.value)} autoFocus />
          <div className="mt-2 max-h-56 overflow-y-auto rounded-xl border border-line">
            {matches.map((b) => (
              <button key={b.code} onClick={() => setBank(b)} className="block w-full border-b border-line px-3 py-2.5 text-left text-sm last:border-0">
                {b.name}
              </button>
            ))}
            {banks.length === 0 && <p className="p-3 text-sm text-muted">Loading banks…</p>}
          </div>
        </>
      )}
      <div className="mt-4">
        <Label>Account number</Label>
        <input
          className={`${inputClass} tabular tracking-widest`}
          inputMode="numeric"
          placeholder="0123456789"
          maxLength={10}
          value={number}
          onChange={(e) => setNumber(e.target.value.replace(/\D/g, ""))}
        />
      </div>
      <Button className="mt-5 w-full" busy={busy} disabled={!bank || number.length !== 10} onClick={verify}>
        Verify account
      </Button>
      <ErrorText error={error} />
    </Sheet>
  );
}

function PaySheet({ account, data, onClose }: { account: BankAccount; data: WalletData; onClose: () => void }) {
  const [token, setToken] = useState<TokenSymbol>("USDC");
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hash, setHash] = useState<string | null>(null);

  async function pay() {
    setBusy(true);
    setError(null);
    try {
      setHash(await ownerPays(token, account.address, parseAmount(amount)));
      await data.refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet title={`Pay ${account.accountName}`} onClose={onClose}>
      {hash ? (
        <>
          <p className="text-lg font-semibold">Sent ✓</p>
          <p className="mt-1 text-sm text-muted">The naira payout starts as soon as Stellar confirms it. Follow it in Activity.</p>
          <Button className="mt-4 w-full" onClick={onClose}>
            Done
          </Button>
        </>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2">
            {TOKENS.map((t) => (
              <button
                key={t.symbol}
                onClick={() => setToken(t.symbol)}
                className={`rounded-xl border p-3 text-left ${token === t.symbol ? "border-accent" : "border-line"}`}
              >
                <p className="font-semibold">{t.symbol}</p>
                <p className="tabular text-xs text-muted">{data.balances ? formatUnits(data.balances[t.symbol]) : "—"} available</p>
              </button>
            ))}
          </div>
          <div className="mt-4">
            <Label>Amount ({token})</Label>
            <input className={`${inputClass} tabular text-lg`} inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </div>
          <p className="mt-2 text-xs text-muted">Paid in naira to {account.bankName} · {account.accountNumber} at CowryPay's rate.</p>
          <Button className="mt-5 w-full" busy={busy} disabled={!amount} onClick={pay}>
            Pay with passkey
          </Button>
          <ErrorText error={error} />
        </>
      )}
    </Sheet>
  );
}
