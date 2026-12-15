# Deploying NairaRail

NairaRail runs as three parts:

| Part | What it is | Where it goes | Port |
|---|---|---|---|
| **Payout service** | Bank accounts, naira payouts, bridge burns, the fee relayer and an RPC proxy. Also watches Stellar for incoming payments. | Railway or Fly | 8787 |
| **Agent** | The chat API (Claude) that signs payments within each wallet's rules | Railway or Fly | 8788 |
| **Frontend** | The landing page and the wallet app (static site) | Vercel | – |

Deploy them in that order: the agent needs the payout service's URL, and the frontend needs both.

Both services are Node apps in a pnpm monorepo, start with `tsx`, and keep their state in a **SQLite file**. That decides most of the setup below.

---

## Read this first

1. **One instance of each service, always.** The payout service watches the chain and pays out naira. Two copies would see the same payment and pay it twice, and both would submit transactions with the same keys. Never scale it beyond 1, and never let it sleep (the watcher has to run continuously). The same goes for the agent (its daily limits and repeat checks live in its SQLite file).
2. **Stop any other copy running with the same keys** (for example on a laptop) before production starts, for the same reason.
3. **The database must live on a persistent volume.** Without one, every redeploy forgets which wallets were created, the bank accounts and the payout history.
4. **Passkeys belong to the frontend's domain.** A wallet's passkey only works on the domain where the wallet was created. Pick the final domain (custom domain or `*.vercel.app`) **before** anyone creates a wallet, and don't change it afterwards. Wallets created during local testing (on `localhost`) can't be used on the deployed site; their owners create a new one there.
5. **Reuse these three keys exactly.** Get them from the project owner; don't generate new ones:
   - `PAYOUT_ACCOUNT_SECRET`: every bank and bridge address is derived from this account.
   - `RELAYER_SECRET`: the funded account that pays fees, and also the key that hashes IP addresses.
   - `AGENT_SECRET`: wallets give their rules to this agent's key (public key `GA6C6DWIWFUARO33MJMH6G7N24HERJU72RAQ7S3B24KWJEGWTOIZVKF7`). A new key would match none of them.
6. **Secrets go only into the host's secret settings**, never into Git, chat or screenshots.

---

## Settings

### Payout service

| Variable | Value | Secret? |
|---|---|---|
| `MODE` | `live` (real naira payouts) | |
| `STELLAR_NETWORK` | `mainnet` | |
| `STELLAR_RPC_URL` | Mainnet Stellar RPC URL (from the project owner; contains an API key) | 🔒 |
| `PAYOUT_ACCOUNT_SECRET` | `S…`, from the project owner | 🔒 |
| `RELAYER_SECRET` | `S…`, from the project owner | 🔒 |
| `AGENT_PUBLIC_KEY` | `GA6C6DWIWFUARO33MJMH6G7N24HERJU72RAQ7S3B24KWJEGWTOIZVKF7` | |
| `TRUST_PROXY` | `1` (both Railway and Fly put one proxy in front) | |
| `DB_PATH` | `/data/payout-service-mainnet.db` (on the volume) | |
| `PORT` | `8787` | |
| `COWRYPAY_API_URL` | from the project owner | |
| `COWRYPAY_SUPABASE_URL` | from the project owner | |
| `COWRYPAY_SUPABASE_ANON_KEY` | from the project owner | 🔒 |
| `COWRYPAY_EMAIL` | the NairaRail CowryPay account, from the project owner | 🔒 |
| `COWRYPAY_PASSWORD` | 〃 | 🔒 |
| `COWRYPAY_PIN` | 〃 | 🔒 |

Optional: `WALLETS_PER_IP` (default 1), `MAX_NEW_WALLETS_PER_DAY` (default 50), `OWNER_ALLOWLIST`, `POLL_INTERVAL_MS` (default 5000). Every setting is explained in `payout-service/.env.example`.

The service refuses to start on mainnet in mock mode, and refuses live mode without the CowryPay settings, so a missing variable shows up immediately in the logs.

### Agent

| Variable | Value | Secret? |
|---|---|---|
| `AGENT_SECRET` | `S…`, from the project owner | 🔒 |
| `ANTHROPIC_API_KEY` | Claude API key, from the project owner | 🔒 |
| `PAYOUT_API_URL` | The payout service's URL, e.g. `https://nairarail-payout.up.railway.app` (no trailing slash) | |
| `ALLOWED_ORIGINS` | The frontend's origin, e.g. `https://nairarail.vercel.app` (comma-separate several) | |
| `DB_PATH` | `/data/agent.db` (on the volume) | |
| `PORT` | `8788` | |
| `AGENT_MODEL` | `claude-opus-5-5` | |
| `AGENT_EFFORT` | `medium` | |
| `DAILY_MESSAGES_PER_WALLET` | `60` | |

### Frontend (Vercel build settings)

| Variable | Value |
|---|---|
| `VITE_API_URL` | The payout service's URL, e.g. `https://nairarail-payout.up.railway.app` |
| `VITE_AGENT_URL` | The agent's URL, e.g. `https://nairarail-agent.up.railway.app` |

These are baked in at build time: change them, then redeploy.

---

## Option A: Railway (simplest)

Create one Railway project with **two services** from the GitHub repo `Abidoyesimze/nairarail`.

For **each** service:

| Setting | Payout service | Agent |
|---|---|---|
| Root directory | `/` (repo root, it's a pnpm workspace) | `/` |
| Build command | `pnpm install --frozen-lockfile` | `pnpm install --frozen-lockfile` |
| Start command | `pnpm --filter @nairarail/payout-service start` | `pnpm --filter @nairarail/agent start` |
| Volume | mount at `/data` | mount at `/data` |
| Replicas | 1 | 1 |
| Health check path | `/health` | `/health` |
| Public domain | generate one | generate one |
| Variables | the payout table above | the agent table above |

Node: the root `package.json` asks for Node 22.13 or newer (`engines`), which Railway reads. The services use Node's built-in `node:sqlite`, so older versions won't start. If a build picks an older Node anyway, set the variable `RAILPACK_NODE_VERSION=22` (or `NIXPACKS_NODE_VERSION=22` on the older builder).

For `PAYOUT_API_URL` the agent can use the payout service's public URL, or Railway's private network: `http://<payout-service-name>.railway.internal:8787`.

## Option B: Fly.io

Fly builds from a Dockerfile. Add these two files at the repo root:

`Dockerfile`
```dockerfile
FROM node:22-slim
RUN corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile
ARG SERVICE
ENV SERVICE=${SERVICE}
CMD ["sh", "-c", "pnpm --filter @nairarail/${SERVICE} start"]
```

`.dockerignore`
```
**/node_modules
**/data
**/*.db
**/*.db-*
**/.env
**/.env.*
!**/.env.example
contracts/target
frontend/.cert
frontend/dist
.git
```

Both files, and `fly.payout.toml` below, are already in the repo.

Then one Fly app per service. For the payout service, `fly.payout.toml`:

```toml
app = "nairarail-payout"
primary_region = "lhr"          # any region; one machine only

[build]
  dockerfile = "Dockerfile"
  [build.args]
    SERVICE = "payout-service"

[env]
  PORT = "8787"
  MODE = "live"
  STELLAR_NETWORK = "mainnet"
  TRUST_PROXY = "1"
  DB_PATH = "/data/payout-service-mainnet.db"
  AGENT_PUBLIC_KEY = "GA6C6DWIWFUARO33MJMH6G7N24HERJU72RAQ7S3B24KWJEGWTOIZVKF7"

[mounts]
  source = "data"
  destination = "/data"

[http_service]
  internal_port = 8787
  force_https = true
  auto_stop_machines = "off"     # the watcher must keep running
  auto_start_machines = true
  min_machines_running = 1

  [[http_service.checks]]
    path = "/health"
    interval = "30s"
    timeout = "5s"
```

```bash
fly apps create nairarail-payout
fly volumes create data --app nairarail-payout --region lhr --size 1
fly secrets set --app nairarail-payout STELLAR_RPC_URL=... PAYOUT_ACCOUNT_SECRET=... RELAYER_SECRET=... \
  COWRYPAY_API_URL=... COWRYPAY_SUPABASE_URL=... COWRYPAY_SUPABASE_ANON_KEY=... \
  COWRYPAY_EMAIL=... COWRYPAY_PASSWORD=... COWRYPAY_PIN=...
fly deploy --config fly.payout.toml --ha=false
```

The agent is the same with `app = "nairarail-agent"`, `SERVICE = "agent"`, port `8788`, `DB_PATH = "/data/agent.db"`, its own volume, and its own secrets (`AGENT_SECRET`, `ANTHROPIC_API_KEY`) plus `PAYOUT_API_URL` and `ALLOWED_ORIGINS`. `--ha=false` keeps it to one machine, which matters for both.

---

## Frontend on Vercel

Import `Abidoyesimze/nairarail` into Vercel:

| Setting | Value |
|---|---|
| Root directory | `frontend` |
| Framework | Vite |
| Build command | `pnpm build` |
| Output directory | `dist` |
| Environment variables | `VITE_API_URL`, `VITE_AGENT_URL` (above) |

`frontend/vercel.json` already sends every path to the app, so `/app` works on reload. The landing page is at `/`, the wallet app at `/app`. Remember point 4 above: decide the domain before anyone signs up.

---

## Check it works

1. `GET https://<payout>/health` returns `{"ok":true,"mode":"live","network":"mainnet","payoutAccount":"GAONBGM6…SFVO",…}`.
2. `GET https://<agent>/health` returns `{"ok":true,"agent":"GA6C6DWI…VKF7",…}`.
3. Open `https://<frontend>/app`, create a wallet with a passkey. It should succeed within a few seconds (the relayer paid the fee).
4. In **Limits**, the agent key shows `GA6C6D…VKF7`, not "Agent service not connected".
5. In **Chat**, ask "What's my balance?" and get an answer.

If wallet creation fails with a fee or balance error, the relayer account needs XLM: send a few XLM to the relayer's public address (`GABIPFKVHUTKP5OTXM2Y2ANNK26FOI3U7UQ73HGTDOF6ZZ5SXPJOG6L6`). Each wallet creation and each passkey-signed change costs it a small fee.

## Running it

- **Logs** say what each payout is doing. A payout in `NEEDS_REVIEW` was stopped on purpose because its outcome was unclear; it's never retried automatically. Look at it before doing anything.
- **Back up the volumes** (the two SQLite files) from time to time; they hold which wallets were created, the bank accounts and the payout history.
- **Redeploys are safe** as long as the volume stays attached and only one instance runs at a time. On Railway, avoid overlapping deployments for the payout service. On Fly, the single machine is replaced, not doubled.
