import { inclusionFee } from "./fees.js";
import { Address, BASE_FEE, Keypair, nativeToScVal, Operation, rpc, scValToNative, TransactionBuilder } from "@stellar/stellar-sdk";

// Burning USDC from the payout account with Circle's CCTP V2, asking
// Circle's Forwarding Service to mint it on the destination chain (so
// nobody needs gas there), and following the mint through Circle's Iris API.
//
// Stellar USDC has 7 decimals and CCTP 6: only multiples of 10 Stellar units
// are burned; the remainder stays in the payout account.

export const CCTP_STELLAR_DOMAIN = 27;
const FINALITY_STANDARD = 2000;
/** Circle's Forwarding Service request: "cctp-forward" padded to 32 bytes. */
export const FORWARD_HOOK = Buffer.concat([Buffer.from("cctp-forward"), Buffer.alloc(20)]);

export const TOKEN_MESSENGER_MINTER = {
  mainnet: "CAE2G5Z77UP7GYPYGFOWFGW7C7J6I4YP2AFGSADRKQY62SYUFLPNFTXL",
  testnet: "CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP",
} as const;

export function evmToBytes32(address: string): Buffer {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("Not an EVM address");
  return Buffer.concat([Buffer.alloc(12), Buffer.from(address.slice(2), "hex")]);
}

/** "20.0000017" → 200000010n (rounded down to CCTP's 6 decimals). */
export function burnableUnits(amount: string): bigint {
  const [whole, frac = ""] = amount.split(".");
  const units = BigInt(whole!) * 10_000_000n + BigInt(frac.padEnd(7, "0").slice(0, 7));
  return units - (units % 10n);
}

export interface BridgeFees {
  minimumFeeBps: number;
  /** Forwarding fee estimates in Stellar units (7 decimals). */
  forwardMed: bigint;
  forwardHigh: bigint;
}

/** The burn's max_fee: protocol fee plus Circle's high forwarding estimate. */
export function maxFee(amount: bigint, fees: BridgeFees): bigint {
  const protocol = (amount * BigInt(Math.ceil(fees.minimumFeeBps * 100)) + 999_999n) / 1_000_000n;
  return protocol + fees.forwardHigh;
}

export interface MintProgress {
  status: string;
  forwardState: string | null;
  forwardTxHash: string | null;
}

export interface Iris {
  fees(destinationDomain: number): Promise<BridgeFees>;
  message(txHash: string): Promise<MintProgress | null>;
}

export function createIris(baseUrl = "https://iris-api.circle.com", fetchImpl: typeof fetch = fetch): Iris {
  async function get(path: string) {
    const res = await fetchImpl(`${baseUrl}${path}`, { signal: AbortSignal.timeout(15_000) });
    return { status: res.status, body: (await res.json().catch(() => null)) as unknown };
  }
  return {
    async fees(destinationDomain) {
      const { status, body } = await get(`/v2/burn/USDC/fees/${CCTP_STELLAR_DOMAIN}/${destinationDomain}?forward=true`);
      if (status !== 200 || !Array.isArray(body)) throw new Error(`Circle's fee API answered ${status}`);
      const entry = (body as { finalityThreshold: number; minimumFee: number; forwardFee?: Record<string, number> }[]).find(
        (f) => f.finalityThreshold === FINALITY_STANDARD,
      );
      const fwd = entry?.forwardFee;
      if (!entry || !fwd || fwd.med == null) throw new Error("Circle's fee API has no forwarding fee for that chain");
      const toStellar = (v: number) => BigInt(Math.ceil(v)) * 10n;
      return { minimumFeeBps: entry.minimumFee, forwardMed: toStellar(fwd.med), forwardHigh: toStellar(Math.max(fwd.high ?? 0, fwd.med)) };
    },
    async message(txHash) {
      const { status, body } = await get(`/v2/messages/${CCTP_STELLAR_DOMAIN}?transactionHash=${encodeURIComponent(txHash)}`);
      if (status === 404) return null;
      if (status !== 200) throw new Error(`Circle's message API answered ${status}`);
      const m = (body as { messages?: { status?: string; forwardState?: string; forwardTxHash?: string }[] })?.messages?.[0];
      return m ? { status: m.status ?? "unknown", forwardState: m.forwardState ?? null, forwardTxHash: m.forwardTxHash ?? null } : null;
    },
  };
}

export interface Burner {
  /** Burns `amount` USDC units from the payout account to `evmAddress` on `domain`. Returns the tx hash once it's in a ledger. */
  burn(amount: bigint, domain: number, evmAddress: string, maxFee: bigint): Promise<string>;
}

export function createBurner(options: {
  rpcUrl: string;
  passphrase: string;
  payout: Keypair;
  usdc: string;
  tokenMessengerMinter: string;
  server?: rpc.Server;
}): Burner {
  const server = options.server ?? new rpc.Server(options.rpcUrl);
  const me = options.payout.publicKey();

  async function send(op: ReturnType<typeof Operation.invokeContractFunction>): Promise<{ hash: string; retval?: unknown }> {
    const source = await server.getAccount(me);
    const tx = new TransactionBuilder(source, { fee: await inclusionFee(server), networkPassphrase: options.passphrase })
      .addOperation(op)
      .setTimeout(60)
      .build();
    const prepared = await server.prepareTransaction(tx);
    prepared.sign(options.payout);
    const sent = await server.sendTransaction(prepared);
    if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") throw new Error(`Network refused the transaction (${sent.status})`);
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 2_000));
      const res = await server.getTransaction(sent.hash);
      if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) return { hash: sent.hash };
      if (res.status === rpc.Api.GetTransactionStatus.FAILED) throw new Error(`Transaction ${sent.hash} failed on-chain`);
    }
    throw new Error(`Transaction ${sent.hash} not confirmed in time`);
  }

  async function allowance(): Promise<bigint> {
    const op = Operation.invokeContractFunction({
      contract: options.usdc,
      function: "allowance",
      args: [new Address(me).toScVal(), new Address(options.tokenMessengerMinter).toScVal()],
    });
    const tx = new TransactionBuilder(await server.getAccount(me), { fee: BASE_FEE, networkPassphrase: options.passphrase })
      .addOperation(op)
      .setTimeout(30)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim) || !sim.result) return 0n;
    return BigInt(scValToNative(sim.result.retval) as bigint);
  }

  return {
    async burn(amount, domain, evmAddress, fee) {
      // CCTP takes the USDC with transfer_from, so the payout account lets
      // it take up to 10,000 USDC for ~25 days, renewed when it runs low.
      if ((await allowance()) < amount) {
        const latest = (await server.getLatestLedger()).sequence;
        await send(
          Operation.invokeContractFunction({
            contract: options.usdc,
            function: "approve",
            args: [
              new Address(me).toScVal(),
              new Address(options.tokenMessengerMinter).toScVal(),
              nativeToScVal(10_000n * 10_000_000n, { type: "i128" }),
              nativeToScVal(latest + 432_000, { type: "u32" }),
            ],
          }),
        );
      }
      const { hash } = await send(
        Operation.invokeContractFunction({
          contract: options.tokenMessengerMinter,
          function: "deposit_for_burn_with_hook",
          args: [
            new Address(me).toScVal(),
            nativeToScVal(amount, { type: "i128" }),
            nativeToScVal(domain, { type: "u32" }),
            nativeToScVal(evmToBytes32(evmAddress)),
            new Address(options.usdc).toScVal(),
            nativeToScVal(Buffer.alloc(32)),
            nativeToScVal(fee, { type: "i128" }),
            nativeToScVal(FINALITY_STANDARD, { type: "u32" }),
            nativeToScVal(FORWARD_HOOK),
          ],
        }),
      );
      return hash;
    },
  };
}
