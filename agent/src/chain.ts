import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  nativeToScVal,
  rpc,
  scValToNative,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  AGENT_RULE_PREFIX,
  BRIDGE_CHAINS,
  BRIDGE_GUARD_POLICY,
  BRIDGE_RULE_NAME,
  CCTP_TOKEN_MESSENGER_MINTER,
  DAY_LEDGERS,
  ED25519_VERIFIER,
  NETWORK_PASSPHRASE,
  RECIPIENT_GUARD_POLICY,
  SPENDING_LIMIT_POLICY,
  TOKENS,
  type TokenSymbol,
} from "./constants.js";

// Reads from the owner's smart account and its policies, by simulation (no
// signature, no fee). Goes through the payout service's /rpc proxy so the RPC
// provider key lives in one place.

export interface AgentRule {
  id: number;
  token: TokenSymbol;
  tokenContract: string;
  /** Daily budget, in token units (7 decimals). */
  limit: bigint;
  /** Spent in the current rolling day, in token units. */
  spent: bigint;
  /** Bank addresses (M...) this rule lets the agent pay. */
  recipients: string[];
}

export interface DirectDestination {
  domain: number;
  /** "Base", "Ethereum", ... or "domain N" for one the agent doesn't know. */
  chain: string;
  /** 0x... (lowercase) for EVM chains, else the raw 32 bytes in hex. */
  address: string;
}

/** The owner's `agent:bridge` rule and the bridge guard's settings for it. */
export interface BridgeRule {
  id: number;
  /** The one token the rule may burn. */
  burnToken: string;
  destinations: DirectDestination[];
  /** Per rolling 24 hours, Stellar units. */
  dailyLimit: bigint;
  spent: bigint;
  maxFeeBps: number;
  /** What the owner lets CCTP take from the wallet (0 once expired). */
  allowance: bigint;
}

export interface Chain {
  latestLedger(): Promise<number>;
  /** Hex WASM hash the contract runs, or null if it isn't a WASM contract. */
  wasmHash(contractId: string): Promise<string | null>;
  balances(wallet: string): Promise<Record<TokenSymbol, bigint>>;
  /** This agent's rules on `wallet`: one per token the owner turned on. */
  agentRules(wallet: string): Promise<AgentRule[]>;
  /** This agent's direct bridge rule on `wallet`, if the owner made one. */
  bridgeRule(wallet: string): Promise<BridgeRule | null>;
  simulate(tx: ReturnType<TransactionBuilder["build"]>): Promise<rpc.Api.SimulateTransactionResponse>;
  transactionStatus(hash: string): Promise<"SUCCESS" | "FAILED" | "NOT_FOUND">;
  /** Any funded account works as the source of a simulation. */
  readonly simulationSource: string;
}

// get_context_rule decoded with scValToNative: enums become arrays whose
// first element is the variant name.
export interface RawRule {
  id: number;
  name: string;
  context_type: [string, ...unknown[]];
  signers: [string, ...unknown[]][];
  policies: string[];
  valid_until?: number | null;
}

/** Whether a rule on the wallet is a working agent rule for this agent key. */
export function matchAgentRule(rule: RawRule, agentPublicKey: Buffer, currentLedger: number): { token: TokenSymbol; tokenContract: string } | null {
  if (!rule.name.startsWith(AGENT_RULE_PREFIX)) return null;
  const token = TOKENS.find((t) => `${AGENT_RULE_PREFIX}${t.symbol}` === rule.name);
  if (!token) return null;
  const [kind, target] = rule.context_type;
  if (kind !== "CallContract" || target !== token.contract) return null;
  if (!isOurSigner(rule, agentPublicKey)) return null;
  // Without both policies the rule would let the agent pay anyone, any
  // amount. The app never makes such a rule; refuse to use one.
  if (!rule.policies.includes(RECIPIENT_GUARD_POLICY) || !rule.policies.includes(SPENDING_LIMIT_POLICY)) return null;
  if (rule.valid_until != null && rule.valid_until < currentLedger) return null;
  return { token: token.symbol, tokenContract: token.contract };
}

function isOurSigner(rule: RawRule, agentPublicKey: Buffer): boolean {
  return rule.signers.some(
    ([type, verifier, key]) =>
      type === "External" && verifier === ED25519_VERIFIER && key instanceof Uint8Array && Buffer.from(key).equals(agentPublicKey),
  );
}

/** Whether a rule is a working direct-bridge rule for this agent key. */
export function matchBridgeRule(rule: RawRule, agentPublicKey: Buffer, currentLedger: number): boolean {
  if (rule.name !== BRIDGE_RULE_NAME) return false;
  const [kind, target] = rule.context_type;
  if (kind !== "CallContract" || target !== CCTP_TOKEN_MESSENGER_MINTER) return false;
  if (!isOurSigner(rule, agentPublicKey)) return false;
  // Without the guard the rule would let the agent burn to anywhere.
  if (!rule.policies.includes(BRIDGE_GUARD_POLICY)) return false;
  return rule.valid_until == null || rule.valid_until >= currentLedger;
}

export function toDirectDestination(d: { domain: number; recipient: Uint8Array }): DirectDestination {
  const b = Buffer.from(d.recipient);
  const evm = b.length === 32 && b.subarray(0, 12).equals(Buffer.alloc(12)) ? `0x${b.subarray(12).toString("hex")}` : null;
  return {
    domain: d.domain,
    chain: BRIDGE_CHAINS.find((c) => c.domain === d.domain)?.name ?? `domain ${d.domain}`,
    address: evm ?? b.toString("hex"),
  };
}

/** The spending-limit policy's stored state (OpenZeppelin v0.8). */
interface SpendingLimitData {
  spending_limit: bigint;
  period_ledgers: number;
  spending_history: { amount: bigint; ledger_sequence: number }[];
}

/** Total of the guard's burns still inside the rolling day at `ledger`. Pure. */
export function spentInDay(burns: { ledger: number; amount: bigint }[], ledger: number): bigint {
  return burns.filter((b) => ledger < b.ledger + DAY_LEDGERS).reduce((sum, b) => sum + BigInt(b.amount), 0n);
}

/**
 * What the spending-limit policy has counted in the rolling window at
 * `ledger`. The deployed OpenZeppelin v0.8 contract has no getter for this,
 * only `get_spending_limit_data`, whose history may still hold entries that
 * have aged out; drop those. Pure.
 */
export function spentInWindow(
  data: { period_ledgers: number; spending_history: { amount: bigint; ledger_sequence: number }[] },
  ledger: number,
): bigint {
  return data.spending_history
    .filter((s) => ledger < Number(s.ledger_sequence) + Number(data.period_ledgers))
    .reduce((sum, s) => sum + BigInt(s.amount), 0n);
}

export function createChain(options: { rpcUrl: string; simulationSource: string; agentPublicKey: string }): Chain {
  const server = new rpc.Server(options.rpcUrl, { allowHttp: options.rpcUrl.startsWith("http://") });
  const agentKey = Buffer.from(StrKey.decodeEd25519PublicKey(options.agentPublicKey));

  async function read(contract: string, method: string, ...args: xdr.ScVal[]): Promise<unknown> {
    const tx = new TransactionBuilder(new Account(options.simulationSource, "0"), {
      fee: BASE_FEE,
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(new Contract(contract).call(method, ...args))
      .setTimeout(30)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`${method} failed: ${sim.error}`);
    return sim.result ? scValToNative(sim.result.retval) : null;
  }

  async function allRules(wallet: string): Promise<{ rules: (RawRule | null)[]; ledger: number }> {
    const [count, ledger] = await Promise.all([read(wallet, "get_context_rules_count") as Promise<number>, chain.latestLedger()]);
    // Rule ids are a counter; removed ids fail to read. A wallet has a
    // handful of rules, so read them all.
    const ids = Array.from({ length: Math.min(Number(count), 50) }, (_, i) => i);
    const rules = await Promise.all(
      ids.map((id) => (read(wallet, "get_context_rule", nativeToScVal(id, { type: "u32" })) as Promise<RawRule>).catch(() => null)),
    );
    return { rules, ledger };
  }

  // The bridge guard has no getters (they'd cost rent): read its storage.
  // StorageKey::Config(account, rule) encodes as vec[symbol, address, u32].
  async function guardEntry(variant: "Config" | "Burns", wallet: string, ruleId: number): Promise<unknown> {
    const key = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(variant), new Address(wallet).toScVal(), nativeToScVal(ruleId, { type: "u32" })]);
    try {
      const entry = await server.getContractData(BRIDGE_GUARD_POLICY, key, rpc.Durability.Persistent);
      if (entry.val.type !== "contractData") return null;
      return scValToNative(entry.val.contractData.val);
    } catch {
      return null;
    }
  }

  const chain: Chain = {
    simulationSource: options.simulationSource,

    async latestLedger() {
      return (await server.getLatestLedger()).sequence;
    },

    async wasmHash(contractId) {
      const entry = await server.getContractData(contractId, xdr.ScVal.scvLedgerKeyContractInstance(), rpc.Durability.Persistent);
      if (entry.val.type !== "contractData") return null;
      const instance = entry.val.contractData.val;
      if (instance.type !== "scvContractInstance") return null;
      const executable = instance.instance.executable;
      // XDR of ContractExecutable::Wasm(hash) is a 4-byte zero tag, then the hash.
      return executable.type === "contractExecutableWasm" ? executable.toXDR("hex").slice(8) : null;
    },

    async balances(wallet) {
      const entries = await Promise.all(
        TOKENS.map(async (t) => [t.symbol, (await read(t.contract, "balance", new Address(wallet).toScVal())) as bigint] as const),
      );
      return Object.fromEntries(entries) as Record<TokenSymbol, bigint>;
    },

    async agentRules(wallet) {
      const { rules, ledger } = await allRules(wallet);
      const account = new Address(wallet).toScVal();
      const found: AgentRule[] = [];
      for (const rule of rules) {
        if (!rule) continue;
        const match = matchAgentRule(rule, agentKey, ledger);
        if (!match) continue;
        const ruleId = nativeToScVal(rule.id, { type: "u32" });
        const [data, recipients] = await Promise.all([
          read(SPENDING_LIMIT_POLICY, "get_spending_limit_data", ruleId, account) as Promise<SpendingLimitData>,
          read(RECIPIENT_GUARD_POLICY, "get_recipients", ruleId, account) as Promise<string[]>,
        ]);
        found.push({ id: Number(rule.id), ...match, limit: BigInt(data.spending_limit), spent: spentInWindow(data, ledger), recipients });
      }
      return found;
    },

    async bridgeRule(wallet) {
      const { rules, ledger } = await allRules(wallet);
      const rule = rules.find((r) => r && matchBridgeRule(r, agentKey, ledger));
      if (!rule) return null;
      const id = Number(rule.id);
      const [config, burns] = (await Promise.all([guardEntry("Config", wallet, id), guardEntry("Burns", wallet, id)])) as [
        { burn_token: string; destinations: { domain: number; recipient: Uint8Array }[]; daily_limit: bigint; max_fee_bps: number } | null,
        { ledger: number; amount: bigint }[] | null,
      ];
      if (!config) return null;
      const allowance = (await read(
        config.burn_token,
        "allowance",
        new Address(wallet).toScVal(),
        new Address(CCTP_TOKEN_MESSENGER_MINTER).toScVal(),
      )) as bigint;
      return {
        id,
        burnToken: config.burn_token,
        destinations: config.destinations.map(toDirectDestination),
        dailyLimit: BigInt(config.daily_limit),
        spent: spentInDay(burns ?? [], ledger),
        maxFeeBps: Number(config.max_fee_bps),
        allowance: BigInt(allowance),
      };
    },

    simulate: (tx) => server.simulateTransaction(tx),

    async transactionStatus(hash) {
      const res = await server.getTransaction(hash);
      return res.status === rpc.Api.GetTransactionStatus.SUCCESS
        ? "SUCCESS"
        : res.status === rpc.Api.GetTransactionStatus.FAILED
          ? "FAILED"
          : "NOT_FOUND";
    },
  };
  return chain;
}
