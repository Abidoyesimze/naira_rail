import { useEffect, useState } from "react";
import { API_URL, BRIDGE_CHAINS, CONTRACTS, EXPLORER, TOKENS } from "../config";

// The public page at /. Kept free of wallet code so it loads fast; the app
// lives at /app.

const APP = "/app";
const PAYOUT_ACCOUNT = "GAONBGM6IGKB3DLGCCA2I4HM34C7GTHY5SM2BBLXMKVEMEVQYBIRSFVO";

function useNairaRate(): number | null {
  const [rate, setRate] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    fetch(`${API_URL}/rate?token=USDC`)
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { ngnPerUnit: number | null; mock: boolean } | null) => {
        if (alive && body && !body.mock && body.ngnPerUnit) setRate(body.ngnPerUnit);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  return rate;
}

const naira = (n: number) => `₦${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const short = (s: string) => `${s.slice(0, 6)}…${s.slice(-4)}`;

export function Landing() {
  const rate = useNairaRate();
  return (
    <div className="landing min-h-dvh overflow-x-clip">
      <Nav />
      <Hero rate={rate} />
      <Enforced />
      <CrossChain />
      <HowItWorks />
      <ForWho />
      <Proof />
      <Faq />
      <FinalCta />
      <Footer />
    </div>
  );
}

function Logo() {
  return (
    <a href="/" className="flex items-center gap-2.5 font-display text-lg font-bold tracking-tight">
      <img src="/icon.svg" alt="" className="size-8 rounded-lg" />
      NairaRail
    </a>
  );
}

function Nav() {
  return (
    <header className="sticky top-0 z-30 border-b border-line/60 bg-bg/80 backdrop-blur-md">
      <nav className="mx-auto flex h-16 max-w-6xl items-center justify-between px-5" aria-label="Main">
        <Logo />
        <div className="hidden items-center gap-8 text-sm text-muted md:flex">
          <a href="#enforced" className="hover:text-ink">Safety</a>
          <a href="#cross-chain" className="hover:text-ink">Cross-chain</a>
          <a href="#how" className="hover:text-ink">How it works</a>
          <a href="#proof" className="hover:text-ink">On-chain</a>
          <a href="#faq" className="hover:text-ink">FAQ</a>
        </div>
        <a href={APP} className="btn-primary px-4 py-2 text-sm">
          Open app
        </a>
      </nav>
    </header>
  );
}

// ---------------------------------------------------------------- hero

function Hero({ rate }: { rate: number | null }) {
  return (
    <section className="hero-grid relative">
      <div className="mx-auto grid max-w-6xl items-center gap-14 px-5 pb-20 pt-14 md:pt-20 lg:grid-cols-[1.05fr_1fr] lg:gap-10">
        <div>
          <p className="inline-flex items-center gap-2 rounded-full border border-line bg-card px-3 py-1 text-xs font-medium text-muted">
            <span className="live-dot" aria-hidden /> Live on Stellar mainnet · Naira + cross-chain USDC
          </p>
          <h1 className="mt-6 font-display text-[2.6rem] font-extrabold leading-[1.02] tracking-[-0.03em] sm:text-6xl lg:text-[4.1rem]">
            Your AI agent pays in naira.
            <span className="block text-accent">You hold the leash.</span>
          </h1>
          <p className="mt-6 max-w-xl text-lg leading-relaxed text-muted">
            Give an agent a Stellar wallet that sends USDC or USDT0 straight to Nigerian bank accounts, and bridges
            USDC to your addresses on Base, Arbitrum and Ethereum. Only to the accounts and addresses you approve, only
            up to the daily limits you set. The rules live in smart contracts, not in a prompt, so the agent can't
            talk its way past them.
          </p>
          <div className="mt-8 flex flex-wrap items-center gap-3">
            <a href={APP} className="btn-primary px-6 py-3.5 text-base">
              Create a wallet
            </a>
            <a href="#enforced" className="btn-ghost px-6 py-3.5 text-base">
              See how it's enforced
            </a>
          </div>
          <dl className="mt-10 grid max-w-md grid-cols-3 gap-4 border-t border-line pt-6 text-sm">
            <div>
              <dt className="text-muted">Rate now</dt>
              <dd className="mt-1 font-mono font-medium tabular">{rate ? `${naira(rate)}` : "Live"}</dd>
            </div>
            <div>
              <dt className="text-muted">Sign in</dt>
              <dd className="mt-1 font-medium">Passkey</dd>
            </div>
            <div>
              <dt className="text-muted">Seed phrase</dt>
              <dd className="mt-1 font-medium">None</dd>
            </div>
          </dl>
        </div>
        <PaymentStory rate={rate} />
      </div>
    </section>
  );
}

/** One payment told the way it happens: ask, checks, credit alert. */
function PaymentStory({ rate }: { rate: number | null }) {
  const ngn = 180_000;
  const r = rate ?? 1476.63;
  const usdc = Math.ceil((ngn / r) * 100) / 100;
  return (
    <div className="relative mx-auto w-full max-w-md" aria-label="Example: the agent paying school fees">
      <div className="story-glow" aria-hidden />
      <div className="relative space-y-3">
        <div className="story-step ml-auto max-w-[85%] rounded-2xl rounded-br-md bg-accent px-4 py-3 text-[15px] font-medium text-accent-ink shadow-lg">
          Pay Adaeze's school fees, ₦180,000 to her Access Bank account.
        </div>

        <div className="story-step max-w-[90%] rounded-2xl rounded-bl-md border border-line bg-card px-4 py-3 text-[15px] shadow-lg">
          <p>
            That's <span className="font-mono tabular">{usdc.toFixed(2)} USDC</span> at {naira(r)}. Sending now.
          </p>
          <ul className="mt-3 space-y-1.5 border-t border-line pt-3 text-[13px]">
            <Check>Access Bank ••7781 is on your approved list</Check>
            <Check>{usdc.toFixed(2)} of 300.00 USDC left today</Check>
            <Check>Signed for one transfer, nothing else</Check>
          </ul>
        </div>

        <div className="story-step sms ml-6 rounded-2xl border border-line bg-card p-4 shadow-xl">
          <div className="flex items-center justify-between text-xs text-muted">
            <span className="font-semibold text-ink">Credit Alert</span>
            <span>now</span>
          </div>
          <pre className="mt-2 whitespace-pre-wrap font-mono text-[13px] leading-relaxed">
            {`Acct: 01******81\nAmt: NGN180,000.00 CR\nDesc: NAIRARAIL/ADAEZE OKAFOR`}
          </pre>
        </div>
      </div>
    </div>
  );
}

function Check({ children }: { children: React.ReactNode }) {
  return (
    <li className="flex items-start gap-2">
      <svg viewBox="0 0 16 16" className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden>
        <path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span>{children}</span>
    </li>
  );
}

// ---------------------------------------------------------------- enforced

function Enforced() {
  return (
    <section id="enforced" className="border-y border-line bg-card/40 py-24">
      <div className="mx-auto max-w-6xl px-5">
        <SectionHead eyebrow="Why it's safe" title="Rules in a prompt are a request. Rules in a contract are a wall.">
          Most agent setups ask the model to behave. NairaRail gives the agent its own key on your smart account, and
          the account itself checks every payment before any money moves.
        </SectionHead>

        <div className="mt-14 grid gap-5 lg:grid-cols-2">
          <div className="rounded-3xl border border-line bg-bg p-7">
            <p className="text-sm font-semibold uppercase tracking-wider text-muted">Typical agent</p>
            <blockquote className="mt-5 rounded-2xl border border-dashed border-line p-5 font-mono text-[14px] leading-relaxed text-muted">
              "Only pay my landlord and my sister. Never spend more than $300 a day."
            </blockquote>
            <p className="mt-5 leading-relaxed text-muted">
              A sentence the model reads. A clever message, a bug or a leaked key, and it's ignored. Nothing stops the
              transfer.
            </p>
            <div className="mt-6 rounded-2xl border border-line p-5 font-mono text-[13px] leading-relaxed text-muted">
              <p># same agent, same account you never approved</p>
              <p className="text-ink">
                transfer → MAONBG…7Q2K <span className="text-warn">✓ sent</span>
              </p>
              <p>money gone, nothing to undo</p>
            </div>
          </div>

          <div className="rounded-3xl border border-accent/40 bg-bg p-7 shadow-[0_0_0_1px_var(--accent)_inset,0_30px_80px_-40px_var(--accent)]">
            <p className="text-sm font-semibold uppercase tracking-wider text-accent">NairaRail</p>
            <div className="mt-5 overflow-x-auto rounded-2xl bg-[#0b0b0b] p-5 font-mono text-[13px] leading-relaxed text-[#d7d7d7]">
              <p>
                <span className="text-[#7a7a7a]">rule</span> agent:USDC
              </p>
              <p className="pl-4">
                <span className="text-[#7a7a7a]">signer</span> agent key
              </p>
              <p className="pl-4">
                <span className="text-[#7a7a7a]">policy</span> recipient_guard <span className="text-[#00d437]">→ 2 bank accounts</span>
              </p>
              <p className="pl-4">
                <span className="text-[#7a7a7a]">policy</span> spending_limit &nbsp;<span className="text-[#00d437]">→ 300 USDC / 24h</span>
              </p>
              <p className="mt-4 text-[#7a7a7a]"># agent tries an account you never approved</p>
              <p>
                transfer → MAONBG…7Q2K <span className="text-[#ff6b5e]">✕ refused</span>
              </p>
              <p className="text-[#ff6b5e]">Error(Contract, #3245) RecipientNotAllowed</p>
            </div>
            <p className="mt-5 leading-relaxed">
              Enforced by Stellar on every transfer. Only your passkey can change the list or the limit.
            </p>
          </div>
        </div>

        <div className="mt-5 grid gap-5 sm:grid-cols-3">
          <Fact title="Worst case is bounded">
            If the agent's key ever leaked, the most it could do is pay your own approved accounts or bridge to your
            own approved addresses, up to today's limits.
          </Fact>
          <Fact title="Off in one tap">
            Remove the agent's rule and its key stops working instantly. Your funds never move.
          </Fact>
          <Fact title="Your wallet, not ours">
            A smart account you control with a passkey. NairaRail can't move your money.
          </Fact>
        </div>
      </div>
    </section>
  );
}

function Fact({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-3xl border border-line bg-bg p-6">
      <h3 className="font-display text-lg font-bold">{title}</h3>
      <p className="mt-2 text-[15px] leading-relaxed text-muted">{children}</p>
    </div>
  );
}

// ---------------------------------------------------------------- cross-chain

function CrossChain() {
  return (
    <section id="cross-chain" className="py-24">
      <div className="mx-auto max-w-6xl px-5">
        <SectionHead eyebrow="Cross-chain" title="Dollars to naira, or dollars to Base. Same chat, same leash.">
          The agent also moves USDC from Stellar to your addresses on other chains with Circle's CCTP: real USDC burned
          on Stellar and minted on the other side, not a wrapped copy. A second contract of ours checks every burn.
        </SectionHead>

        <div className="mt-14 grid items-start gap-5 lg:grid-cols-2">
          <div className="space-y-3 rounded-3xl border border-line bg-card/40 p-6" aria-label="Example: bridging USDC to Base">
            <div className="ml-auto max-w-[85%] rounded-2xl rounded-br-md bg-accent px-4 py-3 text-[15px] font-medium text-accent-ink">
              Move 50 USDC to my Base wallet.
            </div>
            <div className="max-w-[92%] rounded-2xl rounded-bl-md border border-line bg-card px-4 py-3 text-[15px]">
              <p>
                Circle's fee is about <span className="font-mono tabular">0.05 USDC</span>, so{" "}
                <span className="font-mono tabular">49.95 USDC</span> lands on Base. Bridging now.
              </p>
              <ul className="mt-3 space-y-1.5 border-t border-line pt-3 text-[13px]">
                <Check>0x8f3c…a41e on Base is on your list</Check>
                <Check>Fee under your 5% cap</Check>
                <Check>50.00 of 100.00 USDC bridge limit left today</Check>
              </ul>
            </div>
            <div className="ml-6 rounded-2xl border border-line bg-card p-4">
              <div className="flex items-center justify-between text-xs text-muted">
                <span className="font-semibold text-ink">Base</span>
                <span>moments later</span>
              </div>
              <p className="mt-2 font-mono text-[13px]">+49.95 USDC → 0x8f3c…a41e</p>
            </div>
          </div>

          <div className="rounded-3xl border border-accent/40 bg-bg p-7 shadow-[0_0_0_1px_var(--accent)_inset,0_30px_80px_-40px_var(--accent)]">
            <p className="text-sm font-semibold uppercase tracking-wider text-accent">Bridge guard</p>
            <div className="mt-5 overflow-x-auto whitespace-nowrap rounded-2xl bg-[#0b0b0b] p-5 font-mono text-[13px] leading-relaxed text-[#d7d7d7]">
              <p>
                <span className="text-[#7a7a7a]">rule</span> agent:bridge
              </p>
              <p className="pl-4">
                <span className="text-[#7a7a7a]">signer</span> agent key
              </p>
              <p className="pl-4">
                <span className="text-[#7a7a7a]">policy</span> bridge_guard
              </p>
              <p className="pl-8">
                <span className="text-[#7a7a7a]">to</span> <span className="text-[#00d437]">Base 0x8f3c…a41e</span>
              </p>
              <p className="pl-8">
                <span className="text-[#7a7a7a]">limit</span> <span className="text-[#00d437]">100 USDC / 24h</span>
                <span className="text-[#7a7a7a]"> · fee cap</span> <span className="text-[#00d437]">5%</span>
              </p>
              <p className="mt-4 text-[#7a7a7a]"># agent tries an address you never listed</p>
              <p>
                burn → Arbitrum 0x7a1d…09c2 <span className="text-[#ff6b5e]">✕ refused</span>
              </p>
              <p className="text-[#ff6b5e]">Error(Contract, #4305) DestinationNotAllowed</p>
            </div>
            <p className="mt-5 leading-relaxed">
              Checked by Stellar on every burn: the address, the token, Circle's fee and today's total. Only your
              passkey can change them.
            </p>
          </div>
        </div>

        <ul className="mt-5 grid gap-5 sm:grid-cols-3">
          {BRIDGE_CHAINS.map((c) => (
            <li key={c.name} className="flex items-center justify-between rounded-3xl border border-line bg-bg p-6">
              <span className="font-display text-lg font-bold">{c.name}</span>
              <span className="text-sm text-muted">
                Circle fee <span className="font-mono text-ink">{c.fee}</span>
              </span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- how

const STEPS = [
  {
    title: "Create a wallet with a passkey",
    body: "Face ID, fingerprint or your phone's screen lock. No seed phrase to write down, no extension to install.",
    detail: "Stellar smart account",
  },
  {
    title: "Add where money may go",
    body: "Any Nigerian bank account, checked by name with the bank. And, if you like, your USDC addresses on Base, Arbitrum or Ethereum.",
    detail: "MAONBG…XXZC",
  },
  {
    title: "Give the agent a budget",
    body: "Pick which accounts and addresses it may use and how much per day: one limit per token, and one for bridging.",
    detail: "300 USDC / 24h",
  },
  {
    title: "Chat, and it's done",
    body: "Ask in plain words. Naira lands in the bank account, or USDC arrives on the other chain in under a minute.",
    detail: "NGN alert · USDC on Base",
  },
];

function HowItWorks() {
  return (
    <section id="how" className="py-24">
      <div className="mx-auto max-w-6xl px-5">
        <SectionHead eyebrow="How it works" title="Four steps, about two minutes.">
          Fund the wallet from any Stellar wallet or exchange that sends USDC or USDT0.
        </SectionHead>
        <ol className="mt-14 grid gap-px overflow-hidden rounded-3xl border border-line bg-line sm:grid-cols-2 lg:grid-cols-4">
          {STEPS.map((step, i) => (
            <li key={step.title} className="flex flex-col bg-bg p-6">
              <span className="font-display text-5xl font-extrabold text-accent/90">{i + 1}</span>
              <h3 className="mt-6 font-display text-xl font-bold leading-snug">{step.title}</h3>
              <p className="mt-3 flex-1 text-[15px] leading-relaxed text-muted">{step.body}</p>
              <span className="mt-6 self-start rounded-full border border-line px-3 py-1 font-mono text-xs text-muted">
                {step.detail}
              </span>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- who

function ForWho() {
  const cases = [
    {
      who: "Paid in dollars, living in naira",
      what: "Clients pay you in USDC. Let the agent handle rent, school fees and money for family, within a budget you trust. Need dollars on Base for a bill? It moves those too.",
      ask: "Send Mum ₦50,000 for this week.",
    },
    {
      who: "Businesses with Nigerian suppliers",
      what: "Settle invoices from a stablecoin balance without sharing a login, a card or a private key with anyone.",
      ask: "Pay the Ikeja supplier's invoice from USDT0.",
    },
    {
      who: "Builders of AI agents",
      what: "Give your own agent a way to pay Nigerian bank accounts and move USDC across chains, with limits the owner controls on-chain.",
      ask: "POST /chat { wallet, message }",
    },
  ];
  return (
    <section className="border-t border-line py-24">
      <div className="mx-auto max-w-6xl px-5">
        <SectionHead eyebrow="Who it's for" title="Built for money that crosses borders and chains." />
        <div className="mt-14 grid gap-5 lg:grid-cols-3">
          {cases.map((c) => (
            <article key={c.who} className="flex flex-col rounded-3xl border border-line bg-card p-7">
              <h3 className="font-display text-xl font-bold">{c.who}</h3>
              <p className="mt-3 flex-1 leading-relaxed text-muted">{c.what}</p>
              <p className="mt-6 rounded-2xl bg-bg px-4 py-3 font-mono text-[13px]">{c.ask}</p>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- proof

function Proof() {
  const rows: { label: string; id: string; href: string }[] = [
    { label: "Recipient guard (NairaRail)", id: CONTRACTS.recipientGuardPolicy, href: `${EXPLORER}/contract/${CONTRACTS.recipientGuardPolicy}` },
    { label: "Bridge guard (NairaRail)", id: CONTRACTS.bridgeGuardPolicy, href: `${EXPLORER}/contract/${CONTRACTS.bridgeGuardPolicy}` },
    { label: "Circle CCTP TokenMessengerMinter", id: CONTRACTS.tokenMessengerMinter, href: `${EXPLORER}/contract/${CONTRACTS.tokenMessengerMinter}` },
    { label: "Spending limit (OpenZeppelin)", id: CONTRACTS.spendingLimitPolicy, href: `${EXPLORER}/contract/${CONTRACTS.spendingLimitPolicy}` },
    { label: "Passkey verifier", id: CONTRACTS.webauthnVerifier, href: `${EXPLORER}/contract/${CONTRACTS.webauthnVerifier}` },
    { label: "Payout account", id: PAYOUT_ACCOUNT, href: `${EXPLORER}/account/${PAYOUT_ACCOUNT}` },
    ...TOKENS.map((t) => ({ label: `${t.symbol} token`, id: t.contract, href: `${EXPLORER}/contract/${t.contract}` })),
  ];
  return (
    <section id="proof" className="border-t border-line bg-card/40 py-24">
      <div className="mx-auto grid max-w-6xl gap-12 px-5 lg:grid-cols-[1fr_1.4fr]">
        <SectionHead eyebrow="Don't trust, verify" title="Every piece is on Stellar mainnet.">
          The rules your agent runs under are public contracts. Open any of them on Stellar Expert and read what they
          enforce.
        </SectionHead>
        <ul className="divide-y divide-line overflow-hidden rounded-3xl border border-line bg-bg">
          {rows.map((row) => (
            <li key={row.id}>
              <a
                href={row.href}
                target="_blank"
                rel="noreferrer"
                className="group flex items-center justify-between gap-4 px-5 py-4 hover:bg-card"
              >
                <span className="text-[15px]">{row.label}</span>
                <span className="flex items-center gap-2 font-mono text-[13px] text-muted group-hover:text-ink">
                  {short(row.id)}
                  <svg viewBox="0 0 16 16" className="size-3.5" aria-hidden>
                    <path d="M6 3h7v7M13 3L4 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                  </svg>
                </span>
              </a>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- faq

const FAQ: { q: string; a: string }[] = [
  {
    q: "Does NairaRail hold my money?",
    a: "No. Your wallet is a Stellar smart account controlled by your passkey. The agent has its own key with limited rights on it, and NairaRail's servers have none.",
  },
  {
    q: "What if the agent makes a mistake?",
    a: "It can only pay bank accounts you approved, up to the daily limit you set. The contract refuses anything else, whatever the agent was told. Before each payment the service also checks the balance and refuses accidental repeats.",
  },
  {
    q: "Can it send USDC to other chains?",
    a: "Yes: to your own addresses on Base, Arbitrum and Ethereum, through Circle's CCTP. USDC is burned on Stellar and Circle mints the same USDC on the other chain, usually in under a minute. No wrapped tokens, no liquidity pools. NairaRail's bridge-guard contract only lets the agent burn to addresses you listed, under a fee cap and a daily limit you set.",
  },
  {
    q: "What does bridging cost?",
    a: "Circle's fee, which goes to them: roughly 5 cents to Base, 7 cents to Arbitrum and under a dollar to Ethereum. It includes the gas to deliver it on the other chain and is taken from the amount sent. The agent tells you what will arrive before it bridges.",
  },
  {
    q: "Which banks can it pay?",
    a: "Nigerian bank and microfinance accounts reachable by bank transfer. When you add an account, its name is checked with the bank first.",
  },
  {
    q: "How do I add money?",
    a: "Send USDC or USDT0 on Stellar to your wallet address from any wallet or exchange that supports Stellar.",
  },
  {
    q: "What does it cost?",
    a: "Network fees for using the app are covered. Payouts use the live naira rate, which already includes the payout provider's fee. The amount in naira is shown before the agent pays.",
  },
  {
    q: "How fast does naira arrive?",
    a: "The stablecoin transfer settles in seconds. The naira payout usually lands within minutes, and bridged USDC within about a minute.",
  },
];

function Faq() {
  return (
    <section id="faq" className="border-t border-line py-24">
      <div className="mx-auto grid max-w-6xl gap-12 px-5 lg:grid-cols-[1fr_1.4fr]">
        <SectionHead eyebrow="FAQ" title="Questions people ask first." />
        <div className="divide-y divide-line border-y border-line">
          {FAQ.map((item) => (
            <details key={item.q} className="group py-5">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-4 font-display text-lg font-semibold">
                {item.q}
                <span className="grid size-7 shrink-0 place-items-center rounded-full border border-line text-muted transition group-open:rotate-45">
                  +
                </span>
              </summary>
              <p className="mt-3 max-w-2xl leading-relaxed text-muted">{item.a}</p>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- end

function FinalCta() {
  return (
    <section className="px-5 pb-24">
      <div className="cta-band mx-auto max-w-6xl overflow-hidden rounded-[2rem] px-7 py-16 text-center sm:px-12">
        <h2 className="mx-auto max-w-2xl font-display text-4xl font-extrabold leading-tight tracking-tight text-[#0b0b0b] sm:text-5xl">
          Let the agent move the money. Keep the say.
        </h2>
        <p className="mx-auto mt-4 max-w-lg text-lg text-[#0b0b0b]/75">Set up takes two minutes and a passkey.</p>
        <a href={APP} className="mt-8 inline-flex rounded-full bg-[#0b0b0b] px-7 py-4 text-base font-semibold text-white hover:bg-black/80">
          Create your wallet
        </a>
      </div>
    </section>
  );
}

function Footer() {
  return (
    <footer className="border-t border-line">
      <div className="mx-auto flex max-w-6xl flex-col gap-6 px-5 py-10 text-sm text-muted md:flex-row md:items-center md:justify-between">
        <Logo />
        <p className="max-w-md">
          Built on Stellar for Stellar Hacks. Naira payouts by CowryPay, bridging by Circle CCTP. Live on mainnet with real money: start small.
        </p>
      </div>
    </footer>
  );
}

function SectionHead({ eyebrow, title, children }: { eyebrow: string; title: string; children?: React.ReactNode }) {
  return (
    <div className="max-w-2xl">
      <p className="text-sm font-semibold uppercase tracking-wider text-accent">{eyebrow}</p>
      <h2 className="mt-3 font-display text-3xl font-extrabold leading-tight tracking-tight sm:text-[2.6rem]">{title}</h2>
      {children && <p className="mt-4 text-lg leading-relaxed text-muted">{children}</p>}
    </div>
  );
}
