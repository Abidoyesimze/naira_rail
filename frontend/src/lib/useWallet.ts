import { useCallback, useEffect, useState } from "react";
import { api, type BankAccount, type BridgeDestination, type Payout } from "./api";
import { agentRules, balances, directBridge, type AgentRule, type DirectBridge } from "./wallet";
import type { TokenSymbol } from "../config";

export interface WalletData {
  balances: Record<TokenSymbol, bigint> | null;
  bankAccounts: BankAccount[];
  bridgeDestinations: BridgeDestination[];
  rules: AgentRule[];
  /** The agent's direct CCTP bridge rule, if on. */
  directBridge: DirectBridge | null;
  payouts: Payout[];
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
}

/** Everything the screens show for one wallet, refreshed every 15 seconds. */
export function useWalletData(wallet: string): WalletData {
  const [state, setState] = useState<Omit<WalletData, "refresh">>({
    balances: null,
    bankAccounts: [],
    bridgeDestinations: [],
    rules: [],
    directBridge: null,
    payouts: [],
    loading: true,
    error: null,
  });

  const refresh = useCallback(async () => {
    const [b, accounts, rules, payouts, destinations, bridge] = await Promise.allSettled([
      balances(wallet),
      api.bankAccounts(wallet),
      agentRules(wallet),
      api.payouts(wallet),
      api.bridgeDestinations(wallet),
      directBridge(wallet),
    ]);
    const failed = [b, accounts, rules, payouts, destinations, bridge].find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    setState((prev) => ({
      balances: b.status === "fulfilled" ? b.value : prev.balances,
      bankAccounts: accounts.status === "fulfilled" ? accounts.value : prev.bankAccounts,
      bridgeDestinations: destinations.status === "fulfilled" ? destinations.value : prev.bridgeDestinations,
      rules: rules.status === "fulfilled" ? rules.value : prev.rules,
      directBridge: bridge.status === "fulfilled" ? bridge.value : prev.directBridge,
      payouts: payouts.status === "fulfilled" ? payouts.value : prev.payouts,
      loading: false,
      error: failed ? String(failed.reason instanceof Error ? failed.reason.message : failed.reason) : null,
    }));
  }, [wallet]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 15_000);
    return () => clearInterval(timer);
  }, [refresh]);

  return { ...state, refresh };
}
