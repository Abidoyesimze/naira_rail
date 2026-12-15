import { randomBytes } from "node:crypto";
import { Address, Keypair, StrKey, xdr, type rpc } from "@stellar/stellar-sdk";
import { createBridger, type BridgerDeps, type BridgeRequest } from "../src/bridge.js";
import type { BridgeFees, Iris } from "../src/cctp.js";
import type { AgentRule, BridgeRule, Chain } from "../src/chain.js";
import { tokenContract, type TokenSymbol } from "../src/constants.js";
import { openDb } from "../src/db.js";
import { createPayer, type PayerDeps } from "../src/payments.js";
import { PayoutApiError, type BankAccount, type BridgeDestination, type PayoutApi } from "../src/payoutApi.js";

export const PAYOUT = "GAONBGM6IGKB3DLGCCA2I4HM34C7GTHY5SM2BBLXMKVEMEVQYBIRSFVO";
export const ACCOUNT_WASM = "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";
export const UNIT = 10_000_000n;

export const randomContract = () => StrKey.encodeContract(randomBytes(32));

export const WALLET = randomContract();
export const AGENT = Keypair.random();

export const BANK: BankAccount = {
  id: "123456789",
  address: "MAONBGM6IGKB3DLGCCA2I4HM34C7GTHY5SM2BBLXMKVEMEVQYBIRSAAAAAAAOW6NCXXZC",
  bankCode: "058",
  bankName: "Guaranty Trust Bank",
  accountNumber: "******1234",
  accountName: "TOLU ADEYEMI",
  createdAt: "2026-12-10T10:00:00Z",
};

export function rule(overrides: Partial<AgentRule> = {}): AgentRule {
  return {
    id: 1,
    token: "USDC",
    tokenContract: tokenContract("USDC"),
    limit: 100n * UNIT,
    spent: 0n,
    recipients: [BANK.address],
    ...overrides,
  };
}

/** The unsigned auth entry a simulation would return for `func`. */
export function authEntryFor(wallet: string, func: xdr.HostFunction, sub: xdr.SorobanAuthorizedInvocation[] = [], v2 = false) {
  if (func.type !== "hostFunctionTypeInvokeContract") throw new Error("not a contract call");
  const fn = xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(func.invokeContract);
  const creds = new xdr.SorobanAddressCredentials({
    address: new Address(wallet).toScAddress(),
    nonce: xdr.Int64.fromString("42"),
    signatureExpirationLedger: 0,
    signature: xdr.ScVal.scvVoid(),
  });
  return new xdr.SorobanAuthorizationEntry({
    credentials: v2 ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(creds) : xdr.SorobanCredentials.sorobanCredentialsAddress(creds),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: fn, subInvocations: sub }),
  });
}

export function fakeChain(overrides: Partial<Chain> = {}) {
  const simulated: xdr.HostFunction[] = [];
  const chain: Chain = {
    simulationSource: PAYOUT,
    latestLedger: async () => 1000,
    wasmHash: async () => ACCOUNT_WASM,
    balances: async () => ({ USDC: 500n * UNIT, USDT0: 0n }),
    agentRules: async () => [rule()],
    bridgeRule: async () => null,
    async simulate(tx) {
      const func = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func;
      simulated.push(func);
      if (func.type !== "hostFunctionTypeInvokeContract") throw new Error("not a contract call");
      const wallet = Address.fromScVal(func.invokeContract.args[0]!).toString();
      return { result: { auth: [authEntryFor(wallet, func)], retval: xdr.ScVal.scvVoid() } } as unknown as rpc.Api.SimulateTransactionResponse;
    },
    transactionStatus: async () => "SUCCESS",
    ...overrides,
  };
  return { chain, simulated };
}

export function fakeApi(overrides: Partial<PayoutApi> = {}) {
  const relayed: { func: string; auth: string[] }[] = [];
  const api: PayoutApi = {
    health: async () => ({ network: "mainnet", payoutAccount: PAYOUT, mode: "live" }),
    bankAccounts: async () => [BANK],
    payouts: async () => [],
    bridgeDestinations: async () => [BRIDGE_DEST],
    rate: async () => ({ ngnPerUnit: 1550, mock: false }),
    async relay(func, auth) {
      relayed.push({ func, auth });
      return { hash: "ab".repeat(32) };
    },
    ...overrides,
  };
  return { api, relayed };
}

export function payerWith(options: { chain?: Partial<Chain>; api?: Partial<PayoutApi>; deps?: Partial<PayerDeps> } = {}) {
  const db = openDb(":memory:");
  const { chain, simulated } = fakeChain(options.chain);
  const { api, relayed } = fakeApi(options.api);
  const payer = createPayer({ db, chain, api, agentSecret: AGENT.secret(), pollMs: 0, maxPolls: 2, ...options.deps });
  return { db, chain, api, payer, relayed, simulated };
}

export const refuse = (message: string) => async () => {
  throw new PayoutApiError(message);
};

export const pay = (overrides: Partial<{ token: TokenSymbol; amount: bigint; bankAccountId: string; confirmRepeat: boolean }> = {}) => ({
  wallet: WALLET,
  bankAccountId: BANK.id,
  token: "USDC" as TokenSymbol,
  amount: 25n * UNIT,
  reason: "rent",
  confirmRepeat: false,
  ...overrides,
});

// ---------- bridging ----------

export const BASE_ADDRESS = "0x" + "ab".repeat(20);

/** A bridge address: the payout account plus a muxed ID, minting to BASE_ADDRESS on Base. */
export const BRIDGE_DEST: BridgeDestination = {
  id: "987654321",
  address: "MAONBGM6IGKB3DLGCCA2I4HM34C7GTHY5SM2BBLXMKVEMEVQYBIRSAAAAAADVXTIWHHUG",
  chain: "Base",
  evmAddress: BASE_ADDRESS,
  createdAt: "2026-12-10T10:00:00Z",
};

/** Base today: no protocol fee, ~0.05 USDC to forward. */
export const FEES: BridgeFees = { minimumFeeBps: 0, forwardMed: 524_800n, forwardHigh: 526_940n };

export const fakeIris = (overrides: Partial<Iris> = {}): Iris => ({ fees: async () => FEES, message: async () => null, ...overrides });

/** The owner's direct bridge rule: Base + ARB_ADDRESS on Arbitrum, 100 USDC a day, 2% fee cap, 500 USDC allowance. */
export const ARB_ADDRESS = "0x" + "cd".repeat(20);
export function bridgeRuleFixture(overrides: Partial<BridgeRule> = {}): BridgeRule {
  return {
    id: 2,
    burnToken: tokenContract("USDC"),
    destinations: [{ domain: 3, chain: "Arbitrum", address: ARB_ADDRESS }],
    dailyLimit: 100n * UNIT,
    spent: 0n,
    maxFeeBps: 200,
    allowance: 500n * UNIT,
    ...overrides,
  };
}

export function bridgerWith(options: { chain?: Partial<Chain>; api?: Partial<PayoutApi>; deps?: Partial<BridgerDeps> } = {}) {
  const db = openDb(":memory:");
  const { chain, simulated } = fakeChain({ agentRules: async () => [rule({ recipients: [BANK.address, BRIDGE_DEST.address] })], ...options.chain });
  const { api, relayed } = fakeApi(options.api);
  const bridger = createBridger({ db, chain, api, iris: fakeIris(), agentSecret: AGENT.secret(), pollMs: 0, maxPolls: 2, ...options.deps });
  return { db, chain, api, bridger, relayed, simulated };
}

export const bridgeReq = (overrides: Partial<BridgeRequest> = {}): BridgeRequest => ({
  wallet: WALLET,
  chain: "Base",
  address: BASE_ADDRESS,
  amount: 20n * UNIT,
  reason: "move to Base",
  confirmRepeat: false,
  ...overrides,
});
