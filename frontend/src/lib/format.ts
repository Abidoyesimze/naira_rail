import { UNIT } from "../config";

/** 7-decimal token units → "12.50". */
export function formatUnits(units: bigint, decimals = 2): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const whole = abs / UNIT;
  const frac = ((abs % UNIT) * 10n ** BigInt(decimals)) / UNIT;
  const sign = negative ? "-" : "";
  return `${sign}${whole.toLocaleString("en-US")}.${frac.toString().padStart(decimals, "0")}`;
}

/** "12.5" → 125000000n. Throws on anything that isn't a positive amount. */
export function parseAmount(text: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,7}))?$/.exec(text.trim());
  if (!match) throw new Error("Enter an amount like 25 or 12.50");
  const units = BigInt(match[1]!) * UNIT + BigInt((match[2] ?? "").padEnd(7, "0"));
  if (units <= 0n) throw new Error("Amount must be more than 0");
  return units;
}

export function naira(amount: string | number | null): string {
  if (amount === null) return "—";
  return `₦${Number(amount).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function shortAddress(address: string, chars = 4): string {
  return `${address.slice(0, chars)}…${address.slice(-chars)}`;
}

export function timeAgo(iso: string): string {
  const seconds = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
  return new Date(iso).toLocaleDateString("en-NG", { day: "numeric", month: "short" });
}
