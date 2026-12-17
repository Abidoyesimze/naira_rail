# NairaRail

**Give an AI agent a wallet that does two things for you: pay Nigerian bank accounts in naira, and move USDC from Stellar to Base, Arbitrum or Ethereum. Its limits can't be broken, because they live in smart contracts on Stellar, not in its prompt.**

Built for **Stellar Hacks: Full Orbit**. Running on **Stellar mainnet**.

---

## In one minute

People are paid in dollar stablecoins but live in naira. Rent, school fees and money for family all end up in a Nigerian bank account. An AI agent could handle those payments for you, but handing an agent your money today means trusting a sentence in its prompt: *"only pay my landlord, never more than $300 a day."* A clever message, a bug or a leaked key, and that sentence is ignored.

NairaRail gives the agent **its own key on your wallet**, and puts the rules **in the wallet itself**:

- ✅ It may pay **only the bank accounts you approved**.
- ✅ It may spend **only up to the daily limit you set**, per token.
- ✅ It may bridge USDC **only to your own addresses** on Base, Arbitrum or Ethereum, under a fee cap and a daily limit.
- 🔑 **Only your passkey** can change any of that. The agent can't approve accounts or raise its own limit.

You just chat with it:

```
You:    Pay Mum ₦20,000 for this week.
Agent:  At ₦1,476 per USDC that's 13.55 USDC to Mum (Opay ••7781).
        ✓ on your approved list   ✓ 36.45 of 50 USDC left today
        Sent. The naira usually lands within minutes.

You:    Move 20 USDC to my Base wallet.
Agent:  Circle's fee is about 0.05 USDC, so 19.95 USDC lands at 0x8f3c…a41e on Base.
        ✓ on your list   ✓ fee under your 5% cap   ✓ within today's bridge limit
        Bridging now.
```

For naira, USDC leaves your wallet on Stellar and arrives in the bank account as naira, through CowryPay's off-ramp. For other chains, USDC is burned on Stellar and Circle mints the same amount of real USDC on Base, Arbitrum or Ethereum.

> **The worst case is bounded.** If the agent's key leaked tomorrow, the most anyone could do with it is pay *your own* approved bank accounts or bridge to *your own* addresses, up to *today's* limit. The contracts refuse everything else.

---

## Why the rules can't be talked around

| The agent tries to… | What happens |
|---|---|
| Pay a bank account you never approved | The **recipient guard** refuses: `Error(Contract, #3245) RecipientNotAllowed` |
| Spend more than today's limit | The **spending limit** refuses the transfer |
| Bridge to an address you never listed | The **bridge guard** refuses: `Error(Contract, #4305) DestinationNotAllowed` |
| Bridge with a fee above your cap, or a token other than USDC | The bridge guard refuses (`FeeTooHigh`, `WrongToken`) |
| Approve a new bank account, or raise its own limit | Impossible: only your passkey can sign those changes |
| Use your money with any other contract | No rule allows it: the agent's key only works for these calls |

These checks run **on Stellar, on every transaction**. The agent service checks the same things before signing, but only to give friendlier answers: a bug there could refuse a payment, never allow one you didn't.

---

## How it works

```mermaid
flowchart LR
    owner(["You, with a passkey"])
    agent["Agent: Claude with its own key"]
    wallet["Your smart account on Stellar"]
    policies{{"Recipient guard, spending limit, bridge guard"}}
    payout["NairaRail payout service"]
    cowrypay["CowryPay off-ramp"]
    bank(["Nigerian bank account"])
    cctp["Circle CCTP"]
    evm(["Base, Arbitrum or Ethereum"])

    owner -->|sets the rules| wallet
    owner -->|chats| agent
    agent -->|signs one transfer| wallet
    wallet -->|checks every call| policies
    wallet -->|USDC to a bank address| payout
    payout -->|naira payout| cowrypay
    cowrypay --> bank
    wallet -->|USDC burn| cctp
    cctp -->|USDC minted| evm
```

**1. A wallet with no seed phrase.** You create a Stellar smart account with a passkey (Face ID, fingerprint or your phone's screen lock). NairaRail pays the network fees.

**2. Every bank account gets a Stellar address.** When you add a Nigerian bank account, its name is checked with the bank, and it gets its own Stellar address: NairaRail's payout account plus a unique ID (a *muxed address*, `M…`). USDC sent to that address is paid out in naira to that one account.

**3. You give the agent a rule.** In the app you pick which of those addresses the agent may pay and set a daily limit. This writes a *context rule* on your wallet: the agent's key plus two policies, the recipient guard and the spending limit. From then on the wallet itself checks every transfer the agent signs.

**4. You chat, it pays.** The agent (Claude) understands the request, converts naira to USDC at the live rate, and asks for a payment. Code checks it, signs exactly one transfer with the agent's key, and submits it. The payout service sees the USDC arrive at the bank's address and pays out the naira through CowryPay.

**5. Cross-chain, the same way.** The agent can also move USDC to your addresses on Base, Arbitrum or Ethereum with Circle's CCTP: real USDC is burned on Stellar and minted on the other chain, not a wrapped copy. Our **bridge-guard** contract checks every burn ([details below](#cross-chain-usdc-from-stellar-to-base-arbitrum-and-ethereum)).

---

## Cross-chain: USDC from Stellar to Base, Arbitrum and Ethereum

Naira is one way out of a Stellar wallet. The other is **dollars on another chain**: paying a bill on Base, topping up a trading account on Arbitrum, moving savings to Ethereum. The agent does this too, from the same chat, under the same kind of on-chain leash.

It uses **Circle's CCTP** (Cross-Chain Transfer Protocol), which Stellar supports natively:

- **Real USDC, not a wrapped token.** USDC is burned on Stellar and Circle mints the same amount on the destination chain. No liquidity pools, no bridge tokens to unwind.
- **No gas needed on the other side.** Every burn uses Circle's Forwarding Service, which pays the destination gas; its fee comes out of the amount sent.
- **Followed to the end:** the app links the burn on Stellar and the mint on the other chain.

| Destination | Circle fee (approx.) |
|---|---|
| Base | $0.05 |
| Arbitrum | $0.07 |
| Ethereum | under $1 |

### The bridge guard: our contract

Letting an agent bridge is riskier than letting it pay a bank: a burn to the wrong address is gone. So we wrote a new Soroban policy contract, **the bridge guard** ([`contracts/bridge-guard-policy`](contracts/bridge-guard-policy/), on [mainnet](https://stellar.expert/explorer/public/contract/CDQJ5V5DVKSU62XUGEO2C6W4XIZ5D72RWBKBIB5WSXMJUH7MCNBGGNDO)). It sits on the agent's `agent:bridge` rule and inspects every call to Circle's contract before your wallet allows it:

| The bridge guard checks… | so the agent can't… |
|---|---|
| the destination chain and address are on your list | send your USDC to anyone else's address |
| the token is USDC | burn anything else |
| the burn goes through Circle's forwarding hook, with no destination caller | route the mint somewhere it controls |
| Circle's fee is under your cap (e.g. 5%) | waste your money on an expensive transfer |
| today's total stays within your daily bridge limit | drain the wallet in one day |

On top of that, you approve Circle's contract to take only up to an amount you choose, for a number of days you choose. That is a second, overall ceiling on everything the agent can ever bridge until you renew it. Only your passkey can change the list or the limits.

```
rule    agent:bridge
  signer  agent key
  policy  bridge_guard
    to     Base 0x8f3c…a41e
    limit  100 USDC / 24h · fee cap 5%

# agent tries an address you never listed
burn → Arbitrum 0x7a1d…09c2   ✕ refused
Error(Contract, #4305) DestinationNotAllowed
```

### Two routes

- **Direct** (with the bridge guard on): the agent burns straight from your wallet. No NairaRail server ever touches the USDC.
- **Through a bridge address** (works without turning the bridge guard on): like a bank account, each of your EVM addresses gets its own Stellar address on the payout account. The agent pays it under the normal recipient guard and spending limit, and the payout service burns that USDC with CCTP to that one address and tracks the mint (`BRIDGING` → `BRIDGED` → `MINTED`).

The agent takes the direct route whenever your bridge-guard rule lists the address, and the bridge-address route otherwise.

---

## What's on mainnet

NairaRail wrote one new contract, the bridge guard, and deployed it together with OpenZeppelin's recipient guard. Everything else reuses contracts the Stellar smart-account kit had already put on mainnet.

| Contract | Address | Role |
|---|---|---|
| **Bridge guard** (written by NairaRail) | [`CDQJ5V5D…GGNDO`](https://stellar.expert/explorer/public/contract/CDQJ5V5DVKSU62XUGEO2C6W4XIZ5D72RWBKBIB5WSXMJUH7MCNBGGNDO) | The agent may burn USDC only to listed addresses, under a fee cap and a daily limit |
| **Recipient guard** (deployed by NairaRail, OpenZeppelin code) | [`CA4EOFYF…LHXSV`](https://stellar.expert/explorer/public/contract/CA4EOFYFKIHPTPZ6QTLVC2DI4KVEPZFJS4C6WVYWEHALE5QZK4DLHXSV) | The agent may pay only approved addresses |
| Spending limit (OpenZeppelin v0.8.0) | [`CDB2CVES…CY3UG`](https://stellar.expert/explorer/public/contract/CDB2CVES2QMAL73US4EEAM43B4V3MBEP4K6I2UM7XZ25O4GGQE5CY3UG) | Rolling daily budget per token |
| Passkey verifier | [`CB7HENHJ…KRQ5YR`](https://stellar.expert/explorer/public/contract/CB7HENHJ7NF34I5FFXQK7D5I3WWQRGB5O5XO77D3NXMT7LM7LOKRQ5YR) | Checks your passkey signatures |
| Agent key verifier | [`CBOOZV2B…UEMC`](https://stellar.expert/explorer/public/contract/CBOOZV2BK5OETGL4Q4KGEBESPRLJFN7DOFWDT7OZGLD7EQEZUVOWUEMC) | Checks the agent's Ed25519 signatures |
| Circle CCTP TokenMessengerMinter | [`CAE2G5Z7…FTXL`](https://stellar.expert/explorer/public/contract/CAE2G5Z77UP7GYPYGFOWFGW7C7J6I4YP2AFGSADRKQY62SYUFLPNFTXL) | Burns USDC for cross-chain transfers |
| Payout account | [`GAONBGM6…SFVO`](https://stellar.expert/explorer/public/account/GAONBGM6IGKB3DLGCCA2I4HM34C7GTHY5SM2BBLXMKVEMEVQYBIRSFVO) | Receives payments sent to bank addresses |

Smart account WASM (OpenZeppelin v0.8.0): `c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1`. Tokens: USDC (`CCW67TSZ…MI75`) and USDT0 (`CBSJZEIO…26YF`). Full record with transaction hashes: [`deployments/mainnet.json`](deployments/mainnet.json).

The contract tests run against the **exact bytecode deployed on mainnet** ([`contracts/mainnet-wasm/`](contracts/mainnet-wasm/)), not only a local build.

---

## What works today

**Done on mainnet with a real wallet**
- [x] Create a wallet with a passkey, fees paid by NairaRail's relayer
- [x] Turn the agent on for USDC with a daily limit (context rule and both policies, on-chain)
- [x] Add a bank account (live name check) and approve it for the agent
- [x] Add a Base address and approve its bridge address for the agent
- [x] Both NairaRail contracts deployed and verified on-chain

**Built and tested, first live run in progress**
- [ ] The agent pays a bank account from chat and the naira arrives
- [ ] The agent bridges USDC to Base
- [ ] Direct bridging through the bridge guard

**Tests:** contracts (run against the mainnet bytecode), payout service (83 tests), agent (67 tests).

---

## The app

An installable web app (PWA) for phone and desktop, with five tabs:

| Tab | What you do there |
|---|---|
| **Chat** | Talk to the agent: balances, naira quotes, payments, bridges. Each payment or bridge appears as a card with its status and a link to the transaction. |
| **Home** | Your balance, what the agent may still spend today, recent payouts. |
| **Banks** | Add Nigerian bank accounts and your addresses on other chains, and choose which ones the agent may use. |
| **Limits** | Turn the agent on per token, set daily limits, turn on direct bridging. Every change is signed with your passkey. |
| **Activity** | Every payout and bridge, followed from Stellar to the naira credit or the mint on the other chain. |

A public landing page at `/` explains the idea; the app lives at `/app`.

---

## Tech stack

| Layer | Tools |
|---|---|
| **Blockchain** | Stellar mainnet, Soroban smart contracts in Rust (`soroban-sdk`), Stellar CLI |
| **Contracts** | [OpenZeppelin Stellar Contracts](https://github.com/OpenZeppelin/stellar-contracts): smart account, spending limit, passkey (WebAuthn) verifier, and the recipient guard we deployed; plus our own **bridge guard** policy |
| **Wallet** | [Stellar smart-account kit](https://github.com/stellar/smart-account-kit), passkeys (WebAuthn), a fee relayer in the payout service |
| **Cross-chain** | [Circle CCTP](https://developers.circle.com/cctp) with Circle's Forwarding Service (Stellar → Base, Arbitrum, Ethereum) |
| **Naira off-ramp** | [CowryPay](https://cowrypay.xyz) (USDC and USDT0 to Nigerian bank accounts) |
| **AI agent** | Claude via the Anthropic SDK (`@anthropic-ai/sdk`), with tool use; Node.js, TypeScript, Express |
| **Payout service** | Node.js, TypeScript, Express, SQLite (`node:sqlite`), `@stellar/stellar-sdk`, Zod |
| **Frontend** | React, TypeScript, Vite, Tailwind CSS, installable PWA |
| **Data sources** | Stellar RPC, Horizon, the Mercury smart-account indexer (behind our `/indexer`), Circle's Iris API |
| **Testing** | Rust contract tests against the mainnet bytecode, Vitest for the payout service and the agent |
| **Hosting** | Vercel (app), Fly.io (payout service and agent) |
| **Tooling** | pnpm workspaces, `tsx` |

---

## Repo tour

| Folder | What's in it |
|---|---|
| [`contracts/`](contracts/) | Soroban contracts: our `bridge-guard-policy`, the `recipient-guard-policy` we deployed, and the OpenZeppelin smart account, spending limit and passkey verifier they build on, with tests for every rule above. |
| [`agent/`](agent/) | The agent service (`POST /chat`): Claude with nine tools (wallet overview, bank accounts, naira rate, pay, payment history, bridge options, bridge quote, bridge, bridge history), and the code that checks, signs and submits. |
| [`payout-service/`](payout-service/) | Bank and bridge addresses, the transfer watcher, naira payouts through CowryPay, CCTP burns for bridge addresses, the fee relayer, a read-only RPC proxy and the wallet lookup (`/indexer`). |
| [`frontend/`](frontend/) | The landing page and the wallet app (React, Vite, Tailwind, the Stellar smart-account kit). |
| [`deployments/`](deployments/) | Mainnet addresses and transaction hashes. |

**Where it runs:** the app on [Vercel](https://nairarail.vercel.app), the payout service and the agent on [Fly.io](https://fly.io), one instance each with its SQLite database on a persistent volume. Setup for Railway, Fly and Vercel: [`DEPLOY.md`](DEPLOY.md).

---

## Run it

Prerequisites: Node 22 and pnpm. For the contracts: Rust with the `wasm32v1-none` target and Stellar CLI 25.2+.

```bash
pnpm install

# Tests: no keys or accounts needed
pnpm contracts:test
pnpm payout:test
pnpm agent:test
```

The full stack:

```bash
# 1. Payout service on :8787 (also the fee relayer and RPC proxy)
cp payout-service/.env.example payout-service/.env    # fill it in; each setting is explained there
pnpm payout:dev

# 2. Agent on :8788 (needs ANTHROPIC_API_KEY)
pnpm --filter @nairarail/agent keygen                  # creates agent/.env with the agent's key
pnpm agent:dev

# 3. App on https://localhost:5173 (proxies /api and /agent-api to the two services)
pnpm --filter @nairarail/frontend dev
```

The app is configured for **mainnet** (`frontend/src/config.ts`), so the payout service needs `STELLAR_NETWORK=mainnet`, a `STELLAR_RPC_URL` and a funded `RELAYER_SECRET`; live naira payouts also need the `COWRYPAY_*` settings. On its own, the payout service can also run in **mock mode** on testnet, with the bank side simulated (see `payout-service/.env.example`). One-time mainnet setup: `pnpm --filter @nairarail/payout-service setup:trustlines` creates the payout account and adds the USDC and USDT0 trustlines.

---

## Under the hood

<details>
<summary><b>How the agent makes a payment, step by step</b></summary>

The model never sees a key and never builds a transaction. When it asks to pay, code:

1. finds this agent's rule for the token on the wallet, and ignores any rule missing either policy;
2. checks the bank account belongs to the owner and is approved for that token, the amount fits in what's left today and in the balance, and the same payment wasn't just sent (a repeat needs the owner's explicit confirmation);
3. checks the wallet still runs the expected wallet code;
4. simulates `token.transfer(wallet, bank address, amount)`, checks the authorization covers exactly that call and nothing else, and signs it for that rule only, valid for about 5 minutes;
5. records the payment, then submits it through the relayer and follows it to confirmation.

The chain checks the same limits again. Anyone who knows a wallet's address can chat with the agent about it, but the most they can do is what a stolen agent key could: pay the owner's own approved accounts within the limit. Chats are capped per wallet per day.
</details>

<details>
<summary><b>Fees and the relayer</b></summary>

The browser never holds an RPC key or a fee-paying key. The payout service proxies read-only RPC calls (it does not forward `sendTransaction`) and pays fees only for:

- creating a NairaRail wallet: up to 10 per IP address (IPv6 counted per /64), since many mobile networks share one address among many users, and at most 50 a day across everyone;
- calls signed by wallets it created, to the wallet itself or to NairaRail's tokens and policy contracts, up to 200 a day per wallet.

It bids the going Soroban inclusion fee (from recent fee stats, capped), so transactions aren't dropped when ledgers are full.
</details>

<details>
<summary><b>Opening your wallet on another device</b></summary>

Passkeys sync between your devices, but the browser's record of which wallet belongs to the passkey doesn't. On a new device, the smart-account kit asks an indexer for the wallet's creation record (the transaction that created it, its ledger and its code), then checks all of it on-chain before connecting.

The public indexer sometimes has a new wallet but not its creation record, and then the wallet can't be opened. So the payout service answers that lookup itself at `/indexer`, for every wallet its relayer created: it already logs each creation transaction, and it saves each new wallet's creation ledger and code while Stellar RPC still has the transaction. Everything else, including the rule listing on the Limits tab, goes to the public indexer unchanged. The kit still verifies the record on-chain, so a wrong answer can only fail to connect, never open someone else's wallet.
</details>

<details>
<summary><b>Payout safety rules</b></summary>

- A bank or bridge address pays out only for the wallet that registered it; stablecoins from anyone else are held.
- Each on-chain transfer is recorded once (by event id), so it can't be paid out twice.
- If a step's outcome is unclear (a crash mid-way, a network error while sending), the payout goes to `NEEDS_REVIEW` instead of being retried blindly.
- Only USDC is bridged; a bridge too small to cover Circle's fee is held.
- Live payouts go through CowryPay's normal off-ramp, so CowryPay's own checks (ledger, recipient screening) still apply. No banking-partner keys are in this repo.
</details>

---

## Credits

Smart account, recipient guard, spending limit and passkey verifier: [OpenZeppelin Stellar Contracts](https://github.com/OpenZeppelin/stellar-contracts) (MIT, see `contracts/LICENSE-OpenZeppelin`), pinned to the `v0.9.0-rc.1` release-candidate commit. Wallet tooling: the [Stellar smart-account kit](https://github.com/stellar/smart-account-kit). Cross-chain transfers: [Circle CCTP](https://developers.circle.com/cctp). Naira payouts: [CowryPay](https://cowrypay.xyz).
