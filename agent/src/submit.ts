import { Address, xdr } from "@stellar/stellar-sdk";
import { KNOWN_AUTH_DIGEST_SCHEMES, signAuthEntryWithSigners, type Ed25519Signer } from "smart-account-kit";
import type { Chain } from "./chain.js";
import { ACCOUNT_WASM_HASH, NETWORK_PASSPHRASE } from "./constants.js";
import { PayoutApiError, type PayoutApi } from "./payoutApi.js";

// Signing and sending, shared by payments and bridges. The relayer (payout
// service) pays the fee and submits; we poll for the result.

/** How long a signature stays valid, in ledgers (about 5 seconds each). */
export const SIGNATURE_LEDGERS = 60;

/**
 * Throws unless `entry` authorizes exactly `func` for `wallet`, with no
 * sub-invocations. The simulation that produced it came from an RPC we don't
 * control, so this is checked before signing.
 */
export function assertAuthorizesOnly(entry: xdr.SorobanAuthorizationEntry, wallet: string, func: xdr.HostFunction): void {
  // V2 is the same address credential in a newer signature format, which
  // simulation now returns; the kit signs either.
  const c = entry.credentials;
  const address =
    c.type === "sorobanCredentialsAddress" ? c.address.address : c.type === "sorobanCredentialsAddressV2" ? c.addressV2.address : null;
  if (!address) throw new Error("Unexpected authorization: not an address credential");
  if (Address.fromScAddress(address).toString() !== wallet) {
    throw new Error("Unexpected authorization: for a different account");
  }
  const root = entry.rootInvocation;
  if (root.function.type !== "sorobanAuthorizedFunctionTypeContractFn" || func.type !== "hostFunctionTypeInvokeContract") {
    throw new Error("Unexpected authorization: not a contract call");
  }
  if (root.function.contractFn.toXDR("hex") !== func.invokeContract.toXDR("hex")) {
    throw new Error("Unexpected authorization: not the call that was asked for");
  }
  if (root.subInvocations.length !== 0) throw new Error("Unexpected authorization: covers more than the call");
}

/** Signs the wallet's one auth entry for `func` with the agent key, under rule `ruleId`. */
export async function signForRule(
  chain: Pick<Chain, "latestLedger">,
  signer: Ed25519Signer,
  wallet: string,
  func: xdr.HostFunction,
  auth: xdr.SorobanAuthorizationEntry[],
  ruleId: number,
): Promise<string> {
  if (auth.length !== 1) throw new Error(`Expected one authorization from the simulation, got ${auth.length}`);
  assertAuthorizesOnly(auth[0]!, wallet, func);
  return signAuthEntryWithSigners(auth[0]!.toXDR("base64"), [signer], {
    networkPassphrase: NETWORK_PASSPHRASE,
    authDigestScheme: KNOWN_AUTH_DIGEST_SCHEMES[ACCOUNT_WASM_HASH]!,
    contextRuleIds: [ruleId],
    expiration: (await chain.latestLedger()) + SIGNATURE_LEDGERS,
  });
}

export interface SendOutcome {
  /** UNKNOWN: the relayer didn't answer, so it may or may not have been sent. */
  status: "CONFIRMED" | "SUBMITTED" | "FAILED" | "UNKNOWN";
  txHash: string | null;
  error?: string;
}

export interface SendDeps {
  chain: Pick<Chain, "transactionStatus">;
  api: Pick<PayoutApi, "relay">;
  pollMs?: number;
  maxPolls?: number;
}

/**
 * Relays a signed call and waits for it. `record` is told each state so the
 * caller's row follows along; an UNKNOWN send is recorded as SUBMITTING, for
 * a person to check, so repeat checks still count it.
 */
export async function relayAndWait(
  deps: SendDeps,
  func: xdr.HostFunction,
  signed: string,
  record: (fields: { status: string; txHash?: string | null; error?: string | null }) => void,
): Promise<SendOutcome> {
  let hash: string;
  try {
    ({ hash } = await deps.api.relay(func.toXDR("base64"), [signed]));
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    if (err instanceof PayoutApiError) {
      // The relayer answered with a refusal. It simulates before sending,
      // so nothing was sent.
      record({ status: "FAILED", error });
      return { status: "FAILED", txHash: null, error };
    }
    record({ status: "SUBMITTING", error });
    return { status: "UNKNOWN", txHash: null, error };
  }
  record({ status: "SUBMITTED", txHash: hash });

  for (let i = 0; i < (deps.maxPolls ?? 15); i++) {
    await new Promise((r) => setTimeout(r, deps.pollMs ?? 2_000));
    const status = await deps.chain.transactionStatus(hash).catch(() => "NOT_FOUND" as const);
    if (status === "SUCCESS") {
      record({ status: "CONFIRMED" });
      return { status: "CONFIRMED", txHash: hash };
    }
    if (status === "FAILED") {
      const error = "Transaction failed on-chain";
      record({ status: "FAILED", error });
      return { status: "FAILED", txHash: hash, error };
    }
  }
  return { status: "SUBMITTED", txHash: hash };
}

/** Runs tasks one at a time per key (per wallet), so two chats can't both pass a limit check. */
export function perKeyQueue() {
  const queues = new Map<string, Promise<unknown>>();
  return function run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = queues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    queues.set(key, next);
    void next
      .finally(() => {
        if (queues.get(key) === next) queues.delete(key);
      })
      .catch(() => {});
    return next;
  };
}
