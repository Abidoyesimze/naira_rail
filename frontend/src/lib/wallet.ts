import {
  Account,
  Address,
  Contract,
  contract,
  nativeToScVal,
  Operation,
  rpc,
  scValToNative,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  createCallContractContext,
  createEd25519Signer,
  createSpendingLimitParams,
  IndexedDBStorage,
  LEDGERS_PER_DAY,
  SmartAccountKit,
  type ContextRule,
} from "smart-account-kit";
import { CONTRACTS, INDEXER_URL, NETWORK_PASSPHRASE, RELAYER_URL, RPC_URL, TOKENS, type TokenSymbol } from "../config";

// Everything that touches the owner's smart account.
//
// The wallet is an OpenZeppelin smart account. Rule 0 (Default) belongs to
// the owner's passkey and can do anything. The agent gets one rule per token
// (CallContract(token)) holding two policies:
//   - recipient guard: may only `transfer`, only to approved bank addresses
//   - spending limit: a rolling daily budget
// Bank approvals are written to the guard through the wallet's own `execute`
// (rule 0), so only the owner's passkey can change them.

function buildKit(): SmartAccountKit {
  return new SmartAccountKit({
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
    accountWasmHash: CONTRACTS.accountWasmHash,
    webauthnVerifierAddress: CONTRACTS.webauthnVerifier,
    ed25519VerifierAddress: CONTRACTS.ed25519Verifier,
    // The relayer pays fees: for creating a wallet (one per IP address),
    // and for NairaRail calls from wallets it created.
    relayerUrl: RELAYER_URL,
    // Opening a wallet on a new device needs its creation record; the public
    // indexer sometimes lacks it, so the payout service supplies it.
    indexerUrl: INDEXER_URL,
    storage: new IndexedDBStorage(),
    rpName: "NairaRail",
    rpId: location.hostname,
    sessionExpiryMs: 30 * 24 * 60 * 60 * 1000,
  });
}

let instance: SmartAccountKit | null = null;

/** The smart-account kit, created on first use. */
export function getKit(): SmartAccountKit {
  instance ??= buildKit();
  return instance;
}

const server = new rpc.Server(RPC_URL);

export const AGENT_RULE_PREFIX = "agent:";

export async function createWallet(name: string): Promise<string> {
  instance ??= buildKit();
  if (!instance.relayer) throw new Error("Fee relayer not configured");
  const result = await instance.createWallet("NairaRail", name, { autoSubmit: true });
  if (result.submitResult && !result.submitResult.success) {
    throw new Error(result.submitResult.error.message);
  }
  return result.contractId;
}

/** Silent restore first; `prompt` asks for the passkey if there's no session. */
export async function connectWallet(prompt: boolean): Promise<string | null> {
  const result = await getKit().connectWallet({ prompt });
  return result?.contractId ?? null;
}

// ---------- reads (simulated, no signature, no fee) ----------

// Any existing account works as the source of a read-only simulation.
const READ_SOURCE = "GAONBGM6IGKB3DLGCCA2I4HM34C7GTHY5SM2BBLXMKVEMEVQYBIRSFVO";

async function read(contract: string, method: string, ...args: xdr.ScVal[]): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(READ_SOURCE, "0"), { fee: "100", networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(new Contract(contract).call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  return sim.result ? scValToNative(sim.result.retval) : null;
}

export async function balances(wallet: string): Promise<Record<TokenSymbol, bigint>> {
  const entries = await Promise.all(
    TOKENS.map(async (t) => [t.symbol, (await read(t.contract, "balance", new Address(wallet).toScVal())) as bigint] as const),
  );
  return Object.fromEntries(entries) as Record<TokenSymbol, bigint>;
}

export interface AgentRule {
  id: number;
  token: TokenSymbol;
  /** Daily budget in token units. */
  limit: bigint;
  /** Spent in the current rolling day, in token units. */
  spent: bigint;
  /** Bank addresses (M…) the agent may pay through this rule. */
  recipients: string[];
}

/** The spending-limit policy's stored state (OpenZeppelin v0.8). */
interface SpendingLimitData {
  spending_limit: bigint;
  period_ledgers: number;
  spending_history: { amount: bigint; ledger_sequence: number }[];
}

/** The agent's rules on this wallet, one per token. */
export async function agentRules(wallet: string): Promise<AgentRule[]> {
  const rules = await getKit().rules.list();
  // Only the per-token payment rules (agent:USDC, agent:USDT0), not agent:bridge.
  const agent = rules.filter((r) => TOKENS.some((t) => r.name === `${AGENT_RULE_PREFIX}${t.symbol}`));
  return Promise.all(
    agent.map(async (rule) => {
      const token = rule.name.slice(AGENT_RULE_PREFIX.length) as TokenSymbol;
      const account = new Address(wallet).toScVal();
      const ruleId = nativeToScVal(rule.id, { type: "u32" });
      const [data, recipients, ledger] = await Promise.all([
        read(CONTRACTS.spendingLimitPolicy, "get_spending_limit_data", ruleId, account) as Promise<SpendingLimitData>,
        read(CONTRACTS.recipientGuardPolicy, "get_recipients", ruleId, account) as Promise<string[]>,
        server.getLatestLedger().then((l) => l.sequence),
      ]);
      // The deployed v0.8 policy has no "spent in period" getter: total the
      // history entries still inside the rolling window.
      const spent = data.spending_history
        .filter((s) => ledger < Number(s.ledger_sequence) + Number(data.period_ledgers))
        .reduce((sum, s) => sum + BigInt(s.amount), 0n);
      return { id: rule.id, token, limit: BigInt(data.spending_limit), spent, recipients };
    }),
  );
}

// ---------- writes (passkey-signed, fees paid by the relayer) ----------

function check(result: { success: boolean; error?: { message: string } }): void {
  if (!result.success) throw new Error(result.error?.message ?? "Transaction failed");
}

function muxed(address: string): xdr.ScVal {
  if (!StrKey.isValidMed25519PublicKey(address)) throw new Error(`${address} is not a bank address`);
  return new Address(address).toScVal();
}

/**
 * Gives the agent a rule on `token`: it may send that token only to
 * `recipients`, up to `dailyLimit` per rolling day.
 */
export async function addAgentRule(
  agentPublicKey: string,
  token: TokenSymbol,
  dailyLimit: bigint,
  recipients: string[],
): Promise<void> {
  const tokenContract = TOKENS.find((t) => t.symbol === token)!.contract;
  const agent = createEd25519Signer(CONTRACTS.ed25519Verifier, StrKey.decodeEd25519PublicKey(agentPublicKey));
  const guardParams = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("recipients"), val: xdr.ScVal.scvVec(recipients.map(muxed)) }),
  ]);
  const limitParams = getKit().convertPolicyParams("spending_limit", createSpendingLimitParams(dailyLimit, LEDGERS_PER_DAY));
  const tx = await getKit().rules.add(
    createCallContractContext(tokenContract),
    `${AGENT_RULE_PREFIX}${token}`,
    [agent],
    new Map<string, unknown>([
      [CONTRACTS.recipientGuardPolicy, guardParams],
      [CONTRACTS.spendingLimitPolicy, limitParams],
    ]),
  );
  check(await getKit().signAndSubmitAdmin(tx));
}

/** Lets the agent pay `bankAddress` through `rule`. */
export async function approveBankAddress(wallet: string, rule: Pick<ContextRule, "id">, bankAddress: string): Promise<void> {
  check(
    await getKit().executeAndSubmit(CONTRACTS.recipientGuardPolicy, "add_recipient", [
      muxed(bankAddress),
      nativeToScVal(rule.id, { type: "u32" }),
      new Address(wallet).toScVal(),
    ]),
  );
}

/** Stops the agent paying `bankAddress` through `rule`. */
export async function revokeBankAddress(wallet: string, rule: Pick<ContextRule, "id">, bankAddress: string): Promise<void> {
  check(
    await getKit().executeAndSubmit(CONTRACTS.recipientGuardPolicy, "remove_recipient", [
      muxed(bankAddress),
      nativeToScVal(rule.id, { type: "u32" }),
      new Address(wallet).toScVal(),
    ]),
  );
}

/** Turns the agent off for one token: deletes its rule. */
export async function removeAgentRule(ruleId: number): Promise<void> {
  check(await getKit().signAndSubmitAdmin(await getKit().rules.remove(ruleId)));
}

/**
 * The owner pays a bank address directly with the passkey (no agent).
 *
 * Built here rather than with kit.transfer, which only accepts G/C/W
 * recipients; bank addresses are M… (muxed account) addresses. Same shape as
 * the kit's own transfer: a direct token call the wallet authorizes.
 */
export async function ownerPays(token: TokenSymbol, bankAddress: string, amount: bigint): Promise<string> {
  const wallet = getKit().contractId;
  if (!wallet) throw new Error("Wallet not connected");
  const tokenContract = TOKENS.find((t) => t.symbol === token)!.contract;
  const tx = await contract.AssembledTransaction.buildWithOp(
    Operation.invokeContractFunction({
      contract: tokenContract,
      function: "transfer",
      args: [new Address(wallet).toScVal(), muxed(bankAddress), nativeToScVal(amount, { type: "i128" })],
    }),
    {
      contractId: tokenContract,
      networkPassphrase: NETWORK_PASSPHRASE,
      rpcUrl: RPC_URL,
      method: "transfer",
      parseResultXdr: (value) => value,
    },
  );
  const result = await getKit().signAndSubmit(tx);
  check(result);
  return result.success ? result.hash : "";
}

// ---------- direct bridging (the agent burns with CCTP, the bridge guard checks) ----------
//
// The owner gives the agent one more rule, `agent:bridge`, on Circle's
// TokenMessengerMinter, with NairaRail's bridge-guard policy. The guard only
// admits a forwarded USDC burn to a listed (chain, address), under a fee cap
// and a rolling daily limit. CCTP takes the USDC with transfer_from, so the
// owner also approves it for an amount and a period: a second, overall cap.

export const BRIDGE_RULE_NAME = "agent:bridge";
const LEDGERS_PER_DAY_ = 17_280;

export interface DirectDestination {
  domain: number;
  evmAddress: string;
}

export interface DirectBridge {
  id: number;
  destinations: DirectDestination[];
  /** Per rolling day, token units. */
  dailyLimit: bigint;
  spent: bigint;
  maxFeeBps: number;
  /** What CCTP may still take (0 once expired). */
  allowance: bigint;
}

export interface DirectBridgeSettings {
  destinations: DirectDestination[];
  dailyLimit: bigint;
  maxFeeBps: number;
}

const usdcContract = () => TOKENS.find((t) => t.symbol === "USDC")!.contract;

function evmToBytes32(address: string): Buffer {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error(`${address} isn't an EVM address`);
  const out = new Uint8Array(32);
  out.set(Buffer.from(address.slice(2), "hex"), 12);
  return Buffer.from(out);
}

// BridgeGuardAccountParams as the contract expects it: a map with its
// fields in alphabetical order.
function bridgeParams(settings: DirectBridgeSettings): xdr.ScVal {
  const entry = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
  return xdr.ScVal.scvMap([
    entry("burn_token", new Address(usdcContract()).toScVal()),
    entry("daily_limit", nativeToScVal(settings.dailyLimit, { type: "i128" })),
    entry(
      "destinations",
      xdr.ScVal.scvVec(
        settings.destinations.map((d) =>
          xdr.ScVal.scvMap([
            entry("domain", nativeToScVal(d.domain, { type: "u32" })),
            entry("recipient", xdr.ScVal.scvBytes(evmToBytes32(d.evmAddress))),
          ]),
        ),
      ),
    ),
    entry("max_fee_bps", nativeToScVal(settings.maxFeeBps, { type: "u32" })),
  ]);
}

// The guard has no getters (they'd cost rent on mainnet): read its storage.
async function guardEntry(variant: "Config" | "Burns", wallet: string, ruleId: number): Promise<unknown> {
  const key = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(variant), new Address(wallet).toScVal(), nativeToScVal(ruleId, { type: "u32" })]);
  try {
    const entry = await server.getContractData(CONTRACTS.bridgeGuardPolicy, key, rpc.Durability.Persistent);
    return entry.val.type === "contractData" ? scValToNative(entry.val.contractData.val) : null;
  } catch {
    return null;
  }
}

/** The agent's direct bridge rule on this wallet, if the owner made one. */
export async function directBridge(wallet: string): Promise<DirectBridge | null> {
  const rule = (await getKit().rules.list()).find((r) => r.name === BRIDGE_RULE_NAME);
  if (!rule) return null;
  const [config, burns, latest, allowance] = await Promise.all([
    guardEntry("Config", wallet, rule.id) as Promise<{
      destinations: { domain: number; recipient: Uint8Array }[];
      daily_limit: bigint;
      max_fee_bps: number;
    } | null>,
    guardEntry("Burns", wallet, rule.id) as Promise<{ ledger: number; amount: bigint }[] | null>,
    server.getLatestLedger(),
    read(usdcContract(), "allowance", new Address(wallet).toScVal(), new Address(CONTRACTS.tokenMessengerMinter).toScVal()) as Promise<bigint>,
  ]);
  if (!config) return null;
  return {
    id: rule.id,
    destinations: config.destinations.map((d) => ({ domain: d.domain, evmAddress: `0x${Buffer.from(d.recipient).subarray(12).toString("hex")}` })),
    dailyLimit: BigInt(config.daily_limit),
    spent: (burns ?? []).filter((b) => latest.sequence < b.ledger + LEDGERS_PER_DAY_).reduce((s, b) => s + BigInt(b.amount), 0n),
    maxFeeBps: Number(config.max_fee_bps),
    allowance: BigInt(allowance ?? 0n),
  };
}

/** Lets CCTP take up to `amount` USDC from the wallet for `days` days. */
export async function approveCctp(wallet: string, amount: bigint, days: number): Promise<void> {
  const latest = (await server.getLatestLedger()).sequence;
  check(
    await getKit().executeAndSubmit(usdcContract(), "approve", [
      new Address(wallet).toScVal(),
      new Address(CONTRACTS.tokenMessengerMinter).toScVal(),
      nativeToScVal(amount, { type: "i128" }),
      nativeToScVal(latest + days * LEDGERS_PER_DAY_, { type: "u32" }),
    ]),
  );
}

/**
 * Turns on direct bridging: approves CCTP for `allowance` USDC over `days`
 * days, then gives the agent the `agent:bridge` rule with the bridge guard.
 * Two passkey confirmations.
 */
export async function enableDirectBridging(
  agentPublicKey: string,
  wallet: string,
  settings: DirectBridgeSettings,
  allowance: bigint,
  days: number,
): Promise<void> {
  await approveCctp(wallet, allowance, days);
  const agent = createEd25519Signer(CONTRACTS.ed25519Verifier, StrKey.decodeEd25519PublicKey(agentPublicKey));
  const tx = await getKit().rules.add(
    createCallContractContext(CONTRACTS.tokenMessengerMinter),
    BRIDGE_RULE_NAME,
    [agent],
    new Map<string, unknown>([[CONTRACTS.bridgeGuardPolicy, bridgeParams(settings)]]),
  );
  check(await getKit().signAndSubmitAdmin(tx));
}

/** Replaces the bridge rule's destinations, limit and fee cap. Only the passkey can. */
export async function setDirectBridging(wallet: string, ruleId: number, settings: DirectBridgeSettings): Promise<void> {
  check(
    await getKit().executeAndSubmit(CONTRACTS.bridgeGuardPolicy, "set_config", [
      bridgeParams(settings),
      nativeToScVal(ruleId, { type: "u32" }),
      new Address(wallet).toScVal(),
    ]),
  );
}
