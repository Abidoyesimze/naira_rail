import { Badge, Card } from "../components/ui";
import { BRIDGE_CHAINS, EXPLORER } from "../config";
import type { BankAccount, BridgeDestination, Payout } from "../lib/api";
import { naira, shortAddress, timeAgo } from "../lib/format";
import type { WalletData } from "../lib/useWallet";

const STATUS: Record<Payout["status"], { label: string; tone: "ok" | "wait" | "bad" | "muted" }> = {
  RECEIVED: { label: "Received", tone: "wait" },
  FORWARDING: { label: "Processing", tone: "wait" },
  FORWARDED: { label: "Processing", tone: "wait" },
  SENDING: { label: "Sending naira", tone: "wait" },
  SENT: { label: "Paid", tone: "ok" },
  HELD: { label: "Held", tone: "bad" },
  FAILED: { label: "Failed", tone: "bad" },
  BRIDGING: { label: "Bridging", tone: "wait" },
  BRIDGED: { label: "Minting", tone: "wait" },
  MINTED: { label: "Arrived", tone: "ok" },
  NEEDS_REVIEW: { label: "Under review", tone: "wait" },
};

export function PayoutRow({ payout, banks, destinations = [] }: { payout: Payout; banks: BankAccount[]; destinations?: BridgeDestination[] }) {
  const destination = destinations.find((d) => d.id === payout.bridgeDestinationId);
  if (payout.bridgeDestinationId) return <BridgeRow payout={payout} destination={destination} />;
  const bank = banks.find((b) => b.id === payout.bankAccountId);
  const status = STATUS[payout.status];
  return (
    <a href={`${EXPLORER}/tx/${payout.txHash}`} target="_blank" rel="noreferrer">
      <Card className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate font-medium">{bank ? `${bank.accountName}` : "Bank account"}</p>
          <p className="truncate text-sm text-muted">
            {bank ? `${bank.bankName} ${bank.accountNumber.slice(-4)}` : "—"} · {timeAgo(payout.createdAt)}
          </p>
        </div>
        <div className="shrink-0 text-right">
          <p className="tabular font-semibold">{payout.nairaAmount ? naira(payout.nairaAmount) : `${payout.amount} ${payout.token}`}</p>
          <div className="mt-1 flex items-center justify-end gap-1.5">
            {payout.nairaAmount && (
              <span className="tabular text-xs text-muted">
                {payout.amount} {payout.token}
              </span>
            )}
            <Badge tone={status.tone}>{status.label}</Badge>
          </div>
        </div>
      </Card>
    </a>
  );
}

function BridgeRow({ payout, destination }: { payout: Payout; destination: BridgeDestination | undefined }) {
  const status = STATUS[payout.status];
  const explorer = BRIDGE_CHAINS.find((c) => c.name === destination?.chain)?.explorer;
  // Once minted, link to the USDC arriving on the other chain.
  const href = payout.mintTxHash && explorer ? `${explorer}/tx/${payout.mintTxHash}` : `${EXPLORER}/tx/${payout.txHash}`;
  return (
    <a href={href} target="_blank" rel="noreferrer">
      <Card className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate font-medium">To {destination?.chain ?? "another chain"}</p>
          <p className="truncate text-sm text-muted">
            {destination ? shortAddress(destination.evmAddress, 6) : "—"} · {timeAgo(payout.createdAt)}
          </p>
        </div>
        <div className="shrink-0 text-right">
          <p className="tabular font-semibold">
            {payout.amount} {payout.token}
          </p>
          <div className="mt-1 flex justify-end">
            <Badge tone={status.tone}>{status.label}</Badge>
          </div>
        </div>
      </Card>
    </a>
  );
}

export function Activity({ data }: { data: WalletData }) {
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">Activity</h1>
      <p className="text-sm text-muted">
        Every payment to one of your bank addresses and the naira it became, and every bridge to another chain. Tap one
        to see it on-chain.
      </p>
      {data.payouts.length === 0 ? (
        <Card>
          <p className="text-sm text-muted">Nothing yet. Payments show here a few seconds after they land on Stellar.</p>
        </Card>
      ) : (
        <div className="space-y-2">
          {data.payouts.map((p) => (
            <PayoutRow key={p.eventId} payout={p} banks={data.bankAccounts} destinations={data.bridgeDestinations} />
          ))}
        </div>
      )}
    </div>
  );
}
