// NairaRail's mainnet setup. Every value here is public and on-chain; see
// deployments/mainnet.json at the repo root for where each came from.

export const NETWORK_PASSPHRASE = "Public Global Stellar Network ; September 2015";

// The payout service: bank accounts, payouts, plus an RPC proxy (/rpc) and a
// fee relayer (/relay), so no RPC key or fee-paying key is in the browser.
const apiBase = (import.meta.env.VITE_API_URL as string | undefined) ?? "/api";
export const API_URL = apiBase.startsWith("http") ? apiBase : `${location.origin}${apiBase}`;
export const RPC_URL = `${API_URL}/rpc`;
export const RELAYER_URL = `${API_URL}/relay`;
// Wallet lookups for the smart-account kit: the payout service answers for
// wallets it created and passes the rest to the public indexer.
export const INDEXER_URL = `${API_URL}/indexer`;

// The agent service: the chat the owner talks to the agent through.
const agentBase = (import.meta.env.VITE_AGENT_URL as string | undefined) ?? "/agent-api";
export const AGENT_URL = agentBase.startsWith("http") ? agentBase : `${location.origin}${agentBase}`;

export const CONTRACTS = {
  // OpenZeppelin v0.8.0 smart account (uploaded by the Stellar smart-account kit).
  accountWasmHash: "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1",
  webauthnVerifier: "CB7HENHJ7NF34I5FFXQK7D5I3WWQRGB5O5XO77D3NXMT7LM7LOKRQ5YR",
  ed25519Verifier: "CBOOZV2BK5OETGL4Q4KGEBESPRLJFN7DOFWDT7OZGLD7EQEZUVOWUEMC",
  spendingLimitPolicy: "CDB2CVES2QMAL73US4EEAM43B4V3MBEP4K6I2UM7XZ25O4GGQE5CY3UG",
  // Ours: limits the agent to approved bank addresses.
  recipientGuardPolicy: "CA4EOFYFKIHPTPZ6QTLVC2DI4KVEPZFJS4C6WVYWEHALE5QZK4DLHXSV",
  // Ours: limits the agent's own CCTP burns (destinations, fee cap, daily limit).
  bridgeGuardPolicy: "CDQJ5V5DVKSU62XUGEO2C6W4XIZ5D72RWBKBIB5WSXMJUH7MCNBGGNDO",
  // Circle CCTP V2 TokenMessengerMinter on Stellar mainnet.
  tokenMessengerMinter: "CAE2G5Z77UP7GYPYGFOWFGW7C7J6I4YP2AFGSADRKQY62SYUFLPNFTXL",
} as const;

export type TokenSymbol = "USDC" | "USDT0";

export const TOKENS: { symbol: TokenSymbol; contract: string; name: string }[] = [
  { symbol: "USDC", contract: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75", name: "USD Coin" },
  { symbol: "USDT0", contract: "CBSJZEIO5C7KC2SF3MKSNXXJSW5G3VTNBX4ATMKUI3B2MR4JKM4R26YF", name: "Tether USD0" },
];

// Both are 7-decimal Stellar assets.
export const UNIT = 10_000_000n;

export const EXPLORER = "https://stellar.expert/explorer/public";

// Where USDC can be bridged (Circle CCTP), and each chain's explorer for the mint.
export const BRIDGE_CHAINS = [
  { name: "Base", domain: 6, explorer: "https://basescan.org", fee: "~$0.05" },
  { name: "Arbitrum", domain: 3, explorer: "https://arbiscan.io", fee: "~$0.07" },
  { name: "Ethereum", domain: 0, explorer: "https://etherscan.io", fee: "~$0.90" },
] as const;
