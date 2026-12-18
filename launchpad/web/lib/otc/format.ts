// Number formatting and parsing for the desk. Pure; amounts stay bigint until display.

/** Decimal string -> base units; null when not a positive number with at most `decimals` places. */
export function toRaw(v: string, decimals: number): bigint | null {
  const s = v.trim().replace(/,/g, "");
  if (!/^\d*\.?\d*$/.test(s) || s === "" || s === ".") return null;
  const [i, f = ""] = s.split(".");
  if (f.length > decimals) return null;
  const raw = BigInt((i || "0") + f.padEnd(decimals, "0"));
  return raw > 0n ? raw : null;
}

/** Base units -> short human string (up to `dp` significant decimals, K/M/B from 1e3). */
export function fromRaw(raw: bigint | string, decimals: number, dp = 4): string {
  const r = typeof raw === "string" ? (raw ? BigInt(raw) : 0n) : raw;
  const neg = r < 0n;
  const a = neg ? -r : r;
  const base = 10n ** BigInt(decimals);
  const whole = a / base;
  const n = Number(whole) + Number(a % base) / Number(base);
  let s: string;
  if (n >= 1e9) s = `${(n / 1e9).toFixed(2)}B`;
  else if (n >= 1e6) s = `${(n / 1e6).toFixed(2)}M`;
  // K from 1,000 (not 10,000): a list read "2000 UOTC" beside "15.0K UOTC". No ".0" tails.
  else if (n >= 1e3) s = `${(n / 1e3).toFixed(1).replace(/\.0$/, "")}K`;
  else if (n >= 1) s = n.toFixed(Math.min(dp, 4)).replace(/\.?0+$/, "");
  else if (n === 0) s = "0";
  // fixed-point, never toPrecision's exponent form ("1e-7")
  else s = n.toLocaleString("en-US", { useGrouping: false, maximumSignificantDigits: Math.min(dp, 4) });
  return neg ? `-${s}` : s;
}

export const short = (a: string, n = 4) => (a && a.length > 2 * n + 3 ? `${a.slice(0, n + (a.startsWith("0x") ? 2 : 0))}…${a.slice(-n)}` : a);

export function duration(sec: number): string {
  if (sec <= 0) return "0";
  const d = Math.floor(sec / 86400);
  if (d >= 365 && d % 365 === 0) return `${d / 365}y`;
  if (d >= 60) return `${Math.round(d / 30)}mo`;
  if (d >= 1) return `${d}d`;
  const h = Math.floor(sec / 3600);
  return h >= 1 ? `${h}h` : `${Math.max(1, Math.round(sec / 60))}m`;
}

export function untilText(ts: number, now = Math.floor(Date.now() / 1000)): string {
  const s = ts - now;
  return s <= 0 ? "expired" : `${duration(s)} left`;
}

/** Base units -> exact decimal string, trailing zeros trimmed (for inputs and placeholders). */
export function plain(raw: bigint | string, decimals: number): string {
  const r = typeof raw === "string" ? (raw ? BigInt(raw) : 0n) : raw;
  const base = 10n ** BigInt(decimals);
  const f = (r % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return f ? `${r / base}.${f}` : `${r / base}`;
}

/** plain(), cut to at most `dp` decimals (rounding down) for display. */
export function plainShort(raw: bigint | string, decimals: number, dp = 6): string {
  const p = plain(raw, decimals);
  const [i, f = ""] = p.split(".");
  const cut = f.slice(0, dp).replace(/0+$/, "");
  return cut ? `${i}.${cut}` : i;
}
