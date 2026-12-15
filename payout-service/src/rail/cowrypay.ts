import type { TokenSymbol } from "../tokens.js";
import type { Bank, BankDetails, NairaPayoutResult, PayoutRail } from "./types.js";

// MODE=live: naira goes out through CowryPay's production off-ramp, as a
// normal CowryPay customer (the dedicated, fully verified NairaRail
// account). Every CowryPay control still applies: its ledger, recipient AML
// screening and Nomba's payout. No Nomba keys live in this repo.
//
// Auth is CowryPay's own: a Supabase session for that account, refreshed
// before it expires. Off-ramp sends need the account's PIN, which only
// lives in this service's environment.

export interface CowryPayRailOptions {
  apiUrl: string;
  supabaseUrl: string;
  supabaseAnonKey: string;
  email: string;
  password: string;
  pin: string;
  fetchImpl?: typeof fetch;
}

interface Session {
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
}

export function createCowryPayRail(options: CowryPayRailOptions): PayoutRail {
  const http = options.fetchImpl ?? fetch;
  let session: Session | null = null;

  async function signIn(grant: "password" | "refresh_token"): Promise<Session> {
    const body =
      grant === "password"
        ? { email: options.email, password: options.password }
        : { refresh_token: session!.refreshToken };
    const res = await http(`${options.supabaseUrl}/auth/v1/token?grant_type=${grant}`, {
      method: "POST",
      headers: { "content-type": "application/json", apikey: options.supabaseAnonKey },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`CowryPay sign-in failed (${res.status})`);
    const json = (await res.json()) as { access_token: string; refresh_token: string; expires_in: number };
    return {
      accessToken: json.access_token,
      refreshToken: json.refresh_token,
      expiresAtMs: Date.now() + json.expires_in * 1000,
    };
  }

  async function token(): Promise<string> {
    // Refresh a minute early; fall back to a fresh sign-in if refresh fails.
    if (!session) session = await signIn("password");
    else if (Date.now() > session.expiresAtMs - 60_000) {
      session = await signIn("refresh_token").catch(() => signIn("password"));
    }
    return session.accessToken;
  }

  async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const res = await http(`${options.apiUrl}${path}`, {
      method: init.method ?? "GET",
      headers: { "content-type": "application/json", authorization: `Bearer ${await token()}` },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const json = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new CowryPayError(res.status, json.error ?? `CowryPay ${path} failed (${res.status})`);
    return json;
  }

  async function stellarBalance(token: TokenSymbol): Promise<number> {
    const me = await api<{ balances: { tokenSymbol: string; chain: string; availableBalance: string }[] }>("/me");
    const row = me.balances.find((b) => b.chain === "stellar" && b.tokenSymbol.toUpperCase() === token);
    return Number(row?.availableBalance ?? 0);
  }

  return {
    kind: "cowrypay",

    async listBanks(): Promise<Bank[]> {
      const res = await http(`${options.apiUrl}/offramp/institutions/NGN?provider=nomba`);
      if (!res.ok) throw new Error(`Couldn't load the bank list (${res.status})`);
      const body = (await res.json()) as { institutions: Bank[] };
      return body.institutions.map(({ code, name }) => ({ code, name }));
    },

    async verifyAccount(bankCode, accountNumber) {
      const { accountName } = await api<{ accountName: string }>("/offramp/verify-recipient", {
        method: "POST",
        body: { provider: "nomba", institution: bankCode, accountIdentifier: accountNumber },
      });
      return accountName;
    },

    async depositTarget() {
      const { address, memo } = await api<{ address: string; memo: string }>("/wallets/stellar");
      return { address, memo };
    },

    async nairaRate(token) {
      // Public preview endpoint; quoted on $10 so small-amount minimums don't
      // hide the rate.
      const query = new URLSearchParams({ network: "stellar", token, amount: "10", fiatCurrency: "NGN" });
      const res = await http(`${options.apiUrl}/offramp/rate?${query}`);
      if (!res.ok) return null;
      const body = (await res.json()) as { rate: string | null };
      const rate = Number(body.rate);
      return body.rate && Number.isFinite(rate) && rate > 0 ? rate : null;
    },

    async waitForBalance(token, amount, timeoutMs) {
      const needed = Number(amount);
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if ((await stellarBalance(token)) >= needed) return;
        await new Promise((r) => setTimeout(r, 5_000));
      }
      throw new Error(`${token} wasn't credited on CowryPay within ${Math.round(timeoutMs / 1000)}s`);
    },

    async payNaira(token: TokenSymbol, amount: string, bank: BankDetails): Promise<NairaPayoutResult> {
      const result = await api<{
        send: { id: string; state: string; fiatAmount: string | null };
        message?: string;
      }>("/offramp/sends", {
        method: "POST",
        body: {
          amount,
          fiatCurrency: "NGN",
          provider: "nomba",
          chain: "stellar",
          tokenSymbol: token,
          pin: options.pin,
          recipient: {
            institution: bank.bankCode,
            institutionName: bank.bankName,
            accountIdentifier: bank.accountNumber,
            accountName: bank.accountName,
          },
        },
      });
      return {
        sendId: result.send.id,
        state: result.send.state,
        nairaAmount: result.send.fiatAmount,
        message: result.message ?? null,
      };
    },
  };
}

export class CowryPayError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "CowryPayError";
  }
}
