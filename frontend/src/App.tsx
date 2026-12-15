import { useEffect, useState } from "react";
import { shortAddress } from "./lib/format";
import { connectWallet } from "./lib/wallet";
import { useWalletData } from "./lib/useWallet";
import { Welcome } from "./screens/Welcome";
import { Home } from "./screens/Home";
import { Banks } from "./screens/Banks";
import { Agent } from "./screens/Agent";
import { Activity } from "./screens/Activity";
import { Chat } from "./screens/Chat";

export type Tab = "chat" | "home" | "banks" | "agent" | "activity";

const TABS: { id: Tab; label: string; icon: string }[] = [
  { id: "chat", label: "Chat", icon: "M21 12a8 8 0 01-11.6 7.1L4 20l1-4.6A8 8 0 1121 12z" },
  { id: "home", label: "Home", icon: "M3 11l9-7 9 7v9a1 1 0 01-1 1h-5v-6H9v6H4a1 1 0 01-1-1z" },
  { id: "banks", label: "Banks", icon: "M3 10h18M5 10v8m4-8v8m6-8v8m4-8v8M3 20h18M12 3l9 5H3z" },
  { id: "agent", label: "Limits", icon: "M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z" },
  { id: "activity", label: "Activity", icon: "M4 6h16M4 12h16M4 18h10" },
];

export function App() {
  const [wallet, setWallet] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(true);

  useEffect(() => {
    // Dev only: ?preview=C… shows a wallet read-only, without a passkey, to
    // check layouts. Stripped from production builds.
    const preview = import.meta.env.DEV ? new URLSearchParams(location.search).get("preview") : null;
    if (preview) {
      setWallet(preview);
      setRestoring(false);
      return;
    }
    connectWallet(false)
      .then(setWallet)
      .catch(() => setWallet(null))
      .finally(() => setRestoring(false));
  }, []);

  if (restoring) {
    return (
      <div className="flex min-h-dvh items-center justify-center">
        <img src="/icon.svg" alt="" className="size-14 animate-pulse rounded-2xl" />
      </div>
    );
  }
  if (!wallet) return <Welcome onReady={setWallet} />;
  return <Main wallet={wallet} />;
}

function Main({ wallet }: { wallet: string }) {
  const [tab, setTab] = useState<Tab>("chat");
  const data = useWalletData(wallet);

  // Phones: one column with a tab bar at the bottom. Wider screens: a
  // sidebar on the left and a wider content column (wider still for chat).
  return (
    <div className="min-h-dvh md:pl-60">
      <aside className="fixed inset-y-0 left-0 hidden w-60 flex-col border-r border-line bg-card/40 px-3 py-5 md:flex">
        <a href="/" className="mb-6 flex items-center gap-2.5 px-3 font-display text-lg font-bold tracking-tight">
          <img src="/icon.svg" alt="" className="size-8 rounded-lg" />
          NairaRail
        </a>
        <nav className="flex flex-col gap-1" aria-label="Main">
          {TABS.map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              aria-current={tab === t.id ? "page" : undefined}
              className={`flex items-center gap-3 rounded-xl px-3 py-2.5 text-[15px] font-medium transition ${
                tab === t.id ? "bg-accent/10 text-accent" : "text-muted hover:bg-line/60 hover:text-ink"
              }`}
            >
              <TabIcon path={t.icon} />
              {t.label}
            </button>
          ))}
        </nav>
        <button
          onClick={() => navigator.clipboard?.writeText(wallet)}
          title="Copy wallet address"
          className="mt-auto rounded-xl border border-line px-3 py-2.5 text-left text-xs text-muted hover:text-ink"
        >
          <span className="block font-medium text-ink">Your wallet</span>
          <span className="font-mono">{shortAddress(wallet, 6)}</span>
        </button>
      </aside>

      <main className={`safe-top mx-auto px-4 pb-28 md:px-8 md:pb-12 ${tab === "chat" ? "max-w-md md:max-w-3xl" : "max-w-md md:max-w-2xl"}`}>
        {tab === "chat" && <Chat wallet={wallet} data={data} openLimits={() => setTab("agent")} />}
        {tab === "home" && <Home wallet={wallet} data={data} go={setTab} />}
        {tab === "banks" && <Banks wallet={wallet} data={data} />}
        {tab === "agent" && <Agent wallet={wallet} data={data} />}
        {tab === "activity" && <Activity data={data} />}
      </main>

      <nav className="safe-bottom fixed inset-x-0 bottom-0 border-t border-line bg-bg/90 backdrop-blur md:hidden">
        <div className="mx-auto grid max-w-md grid-cols-5">
          {TABS.map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`flex flex-col items-center gap-1 pt-2.5 text-xs font-medium ${tab === t.id ? "text-accent" : "text-muted"}`}
            >
              <TabIcon path={t.icon} />
              {t.label}
            </button>
          ))}
        </div>
      </nav>
    </div>
  );
}

function TabIcon({ path }: { path: string }) {
  return (
    <svg viewBox="0 0 24 24" className="size-6" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={path} />
    </svg>
  );
}
