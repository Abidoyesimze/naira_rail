import { DECIMALS } from "./constants.js";

const UNIT = 10n ** BigInt(DECIMALS);

/** "12.5" -> 125000000n. Throws on anything that isn't a plain positive decimal with at most 7 places. */
export function parseUnits(amount: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,7}))?$/.exec(amount.trim());
  if (!match) throw new Error(`"${amount}" is not an amount (use a plain number like 25 or 12.50, at most 7 decimals)`);
  const value = BigInt(match[1]!) * UNIT + BigInt((match[2] ?? "").padEnd(DECIMALS, "0"));
  if (value <= 0n) throw new Error("Amount must be more than zero");
  return value;
}

/** 125000000n -> "12.5" */
export function formatUnits(value: bigint): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / UNIT;
  const fraction = (abs % UNIT).toString().padStart(DECIMALS, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}
