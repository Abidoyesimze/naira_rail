// The stablecoins NairaRail pays out from. Both are classic Stellar assets
// wrapped by their Stellar Asset Contract, so they share one code path:
// 7 decimals, the CAP-67 transfer event (with the muxed ID), a trustline on
// the payout account, and a classic payment to forward them.
//
// Contract IDs are derived from code + issuer (Asset.contractId) and were
// checked against Horizon. USDT0's issuer and token contract match the
// official deployments list (docs.tenet.network, formerly docs.usdt0.to).
// USDT0 has no testnet deployment, so testnet is USDC only.

export type TokenSymbol = "USDC" | "USDT0";

export interface StellarToken {
  symbol: TokenSymbol;
  issuer: string;
  contract: string;
}

export const TOKENS = {
  testnet: [
    {
      symbol: "USDC",
      issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
      contract: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    },
  ],
  mainnet: [
    {
      symbol: "USDC",
      issuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
      contract: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
    },
    {
      symbol: "USDT0",
      issuer: "GATISXX6BZ6NC7IKQBY37CJD4SOZL3CYZJWXEDG6JVIY4WBS6KXJHN6Q",
      contract: "CBSJZEIO5C7KC2SF3MKSNXXJSW5G3VTNBX4ATMKUI3B2MR4JKM4R26YF",
    },
  ],
} as const satisfies Record<"testnet" | "mainnet", readonly StellarToken[]>;

export function tokenByContract(tokens: readonly StellarToken[], contract: string): StellarToken | null {
  return tokens.find((t) => t.contract === contract) ?? null;
}

export function tokenBySymbol(tokens: readonly StellarToken[], symbol: string): StellarToken {
  const token = tokens.find((t) => t.symbol === symbol);
  if (!token) throw new Error(`Token ${symbol} isn't enabled on this network`);
  return token;
}
