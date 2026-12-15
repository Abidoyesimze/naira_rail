// NairaRail's mainnet contracts. All public; see deployments/mainnet.json.

export const NETWORK_PASSPHRASE = "Public Global Stellar Network ; September 2015";

/** OpenZeppelin v0.8.0 smart account. Its auth digest scheme is preimage-v1. */
export const ACCOUNT_WASM_HASH = "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";
export const ED25519_VERIFIER = "CBOOZV2BK5OETGL4Q4KGEBESPRLJFN7DOFWDT7OZGLD7EQEZUVOWUEMC";
export const SPENDING_LIMIT_POLICY = "CDB2CVES2QMAL73US4EEAM43B4V3MBEP4K6I2UM7XZ25O4GGQE5CY3UG";
export const RECIPIENT_GUARD_POLICY = "CA4EOFYFKIHPTPZ6QTLVC2DI4KVEPZFJS4C6WVYWEHALE5QZK4DLHXSV";

export type TokenSymbol = "USDC" | "USDT0";

export const TOKENS: readonly { symbol: TokenSymbol; contract: string }[] = [
  { symbol: "USDC", contract: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75" },
  { symbol: "USDT0", contract: "CBSJZEIO5C7KC2SF3MKSNXXJSW5G3VTNBX4ATMKUI3B2MR4JKM4R26YF" },
];

export function tokenContract(symbol: TokenSymbol): string {
  return TOKENS.find((t) => t.symbol === symbol)!.contract;
}

/** The app names the agent's rules `agent:<TOKEN>`. */
export const AGENT_RULE_PREFIX = "agent:";

/** Both tokens have 7 decimals. */
export const DECIMALS = 7;

// ---------- Circle CCTP V2 bridging (run by the payout service) ----------

/** Chains USDC can be bridged to: EVM chains Circle's Forwarding Service mints on. */
export const BRIDGE_CHAINS = [
  { name: "Ethereum", domain: 0 },
  { name: "Arbitrum", domain: 3 },
  { name: "Base", domain: 6 },
] as const;
export type BridgeChain = (typeof BRIDGE_CHAINS)[number]["name"];

// Direct bridging: the agent burns with CCTP itself, under the owner's
// `agent:bridge` rule, and NairaRail's bridge-guard policy checks each burn
// on-chain (see contracts/bridge-guard-policy, deployments/mainnet.json).
export const BRIDGE_GUARD_POLICY = "CDQJ5V5DVKSU62XUGEO2C6W4XIZ5D72RWBKBIB5WSXMJUH7MCNBGGNDO";
export const CCTP_TOKEN_MESSENGER_MINTER = "CAE2G5Z77UP7GYPYGFOWFGW7C7J6I4YP2AFGSADRKQY62SYUFLPNFTXL";
export const BRIDGE_RULE_NAME = "agent:bridge";
/** The guard keeps a burn in the daily total for this many ledgers. */
export const DAY_LEDGERS = 17_280;
