// Client-safe formatting helpers (no server imports).

export const BRAND = "UniPad";

/** One locale for every figure, so the server render and the browser print the same digits. */
const LOCALE = "en-US";

/** The mark for "we don't know" - never a 0, which reads as a measurement. Pair it with a
 *  title saying why (see `Unknown` in components/ui.tsx). A plain hyphen: UI copy carries no
 *  en/em dashes (house rule, pinned by scripts/trade-summary.test.mjs). */
export const DASH = "-";

/** A number we can print: finite. null / undefined / NaN / ±Infinity are unknowns. */
export function known(n: number | null | undefined): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

const SUB = "₀₁₂₃₄₅₆₇₈₉";

/** `toLocaleString` makes a new formatter for every single number, and making one costs a hundred times what using it does:
 *  each kind is made once. */
const made = new Map<string, Intl.NumberFormat>();
const say = (n: number, o: Intl.NumberFormatOptions): string => {
  const kind = `${o.minimumFractionDigits},${o.maximumFractionDigits},${o.maximumSignificantDigits},${o.useGrouping}`;
  let f = made.get(kind);
  if (!f) made.set(kind, (f = new Intl.NumberFormat(LOCALE, o)));
  return f.format(n);
};
const dates: { day?: Intl.DateTimeFormat; time?: Intl.DateTimeFormat } = {};

export function shortAddr(a?: string): string {
  if (!a) return "";
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

/** Tiny memecoin prices - show with a leading-zero subscript so 0.0000000021 reads
 *  as 0.0₈21 instead of a wall of zeros. Falls back to precision for normal ranges. */
export function fmtPrice(n: number | null | undefined): string {
  if (!known(n) || n === 0) return DASH;
  if (n < 0) return `-${fmtPrice(-n)}`;
  if (n >= 0.001) return say(n, { maximumSignificantDigits: 4 });
  let exp = Math.floor(Math.log10(n));
  let digits = Math.round(n / Math.pow(10, exp - 2)); // 3 significant digits
  // 9.996e-7 rounds to "1000": carry into the exponent (it read 0.0₆1000, ten times too low)
  if (digits >= 1000) { digits = 100; exp += 1; }
  // ...and 0.00099999 carries all the way to 0.001: the plain branch's own form (it read 0.0₂100)
  if (exp >= -3) return say(0.001, { maximumSignificantDigits: 4 });
  const leadingZeros = -exp - 1;
  const sub = String(leadingZeros)
    .split("")
    .map((d) => SUB[+d])
    .join("");
  return `0.0${sub}${String(digits).replace(/0+$/, "")}`; // 2.1e-9 -> 0.0₈21, not 0.0₈210
}

/** A number as a plain-decimal string to seed an editable field - never scientific notation
 *  (0.000000996644, not "9.96644e-7"), capped at 6 significant digits. `toLocaleString`
 *  expands small magnitudes instead of switching to exponent form the way `String(n)` /
 *  `toPrecision` do, which is what printed "9.96644e-7" into a price input. */
export function toInputDecimal(n: number, sig = 6): string {
  if (!Number.isFinite(n) || n === 0) return "";
  return say(n, { useGrouping: false, maximumSignificantDigits: sig });
}

export function fmtBase(n: number | null | undefined, symbol = "ETH"): string {
  if (!known(n)) return DASH;
  if (!n) return `0 ${symbol}`;
  if (n > 0 && n < 0.001) return `<0.001 ${symbol}`; // clean dust display (no scientific notation)
  if (n < 0 && n > -0.001) return `>-0.001 ${symbol}`; // negative dust: it printed "-0"
  return `${say(n, { maximumFractionDigits: 3 })} ${symbol}`;
}

/** A USD price. Tiny memecoin prices get the leading-zero subscript ($0.0₈187); normal
 *  ranges show 2-4 sig figs. */
export function fmtUsd(n: number | null | undefined): string {
  if (!known(n)) return DASH;
  if (n < 0) return `-${fmtUsd(-n)}`;
  if (n === 0) return "$0.00";
  if (n >= 0.01) return `$${say(n, { minimumFractionDigits: 2, maximumFractionDigits: n >= 1000 ? 2 : 4 })}`;
  return `$${fmtPrice(n).replace(/^0/, "0")}`; // reuse the subscript formatter for sub-cent prices
}

/** A USD magnitude (market cap, liquidity, volume): $1.2M / $45.6K / $123. */
export function fmtUsdCompact(n: number | null | undefined): string {
  if (!known(n)) return DASH;
  if (n < 0) return `-${fmtUsdCompact(-n)}`;
  if (n === 0) return "$0";
  // One decimal, trailing ".0" dropped: $1.2M, $45.6K, $3M. Two decimals read as false precision
  // on a figure that moves every block.
  const one = (v: number, unit: string) => `$${v.toFixed(1).replace(/\.0$/, "")}${unit}`;
  // Each tier is chosen by the value as it will PRINT: $999.96M rounds to "1000.0" at one decimal, so it is $1B
  // (it read "$1000M"); $999.6 rounds to $1000, so $1K; $99.996 rounds to 100.00, so $100 (it read "$100.00").
  const r1 = (v: number) => Number(v.toFixed(1));
  if (n >= 1e9 || r1(n / 1e6) >= 1000) return one(n / 1e9, "B");
  if (n >= 1e6 || r1(n / 1e3) >= 1000) return one(n / 1e6, "M");
  if (n >= 1e3 || Math.round(n) >= 1000) return one(n / 1e3, "K");
  if (n >= 100 || Number(n.toFixed(2)) >= 100) return `$${Math.round(n)}`; // $767, not $767.44: cents are noise on a market cap
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n < 0.01) return "<$0.01"; // a magnitude (value, volume) under a cent: no 0.0₄ precision theatre
  return `$${n.toFixed(2)}`;
}

/** A duration in days as a compact human age: "3.2y" / "8mo" / "12d" / "5h". */
export function fmtAge(days: number): string {
  if (!days || !isFinite(days) || days <= 0) return "-";
  if (days >= 365) return `${(days / 365).toFixed(1)}y`;
  if (days >= 30) return `${Math.round(days / 30)}mo`;
  if (days >= 1) return `${Math.round(days)}d`;
  return `${Math.round(days * 24)}h`;
}

const COMPACT = [[1e15, "Q"], [1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]] as const;

export function fmtCompact(n: number | null | undefined): string {
  if (!known(n)) return DASH;
  if (n < 0) return `-${fmtCompact(-n)}`;
  if (!n) return "0";
  // The unit is chosen by the value as it will PRINT: 999,999 rounds to "1000.00" K, so it is 1.00M (it read
  // "1000.00K"); 999.996 rounds to 1,000, so 1.00K.
  for (let i = 0; i < COMPACT.length; i++) {
    const [v, u] = COMPACT[i];
    if (n < v && !(u === "K" && Number(n.toFixed(2)) >= v)) continue;
    const s = (n / v).toFixed(2);
    return i > 0 && Number(s) >= 1000 ? `${(n / COMPACT[i - 1][0]).toFixed(2)}${COMPACT[i - 1][1]}` : `${s}${u}`;
  }
  return say(n, { maximumFractionDigits: 2 });
}

export function timeAgo(unixSec: number): string {
  if (!unixSec || !isFinite(unixSec)) return ""; // unknown timestamp (not exposed on-chain) → render nothing
  const d = Date.now() / 1000 - unixSec;
  if (d < -60) return `in ${fmtDuration(-d)}`;
  if (d < 10) return "just now";
  if (d < 60) return `${Math.floor(d)}s ago`;
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
  return `${Math.floor(d / 86400)}d ago`;
}

/** A token amount: grouped, with decimals that suit its size, ROUNDED DOWN so a balance is
 *  never shown as more than is held (a holder who types back "0.0262" for a 0.02619 balance
 *  gets "insufficient balance"). 1999.991317148602499684 -> "1,999.99"; 0.000004213 -> "0.0₅4213";
 *  12_345_678 -> "12.34M". `symbol` appends the unit. */
export function fmtAmount(n: number | null | undefined, symbol?: string): string {
  if (!known(n)) return DASH;
  const unit = symbol ? ` ${symbol}` : "";
  if (n < 0) return `-${fmtAmount(-n, symbol)}`;
  if (n === 0) return `0${unit}`;
  if (n >= 1e6) return `${compactDown(n)}${unit}`;
  const frac = n >= 1000 ? 2 : n >= 1 ? 4 : 0;
  if (frac) return `${say(floorTo(n, frac), { maximumFractionDigits: frac })}${unit}`;
  if (n >= 1e-4) {
    // 4 significant digits, floored: 0.012349 -> 0.01234
    const d = 3 - Math.floor(Math.log10(n));
    return `${say(floorTo(n, d), { maximumFractionDigits: d })}${unit}`;
  }
  // The digits come from the exponent form, not n / 10^k: that division lands on 999.999... for round amounts, so
  // 1e-6 read "0.0₅999" and 2e-7 "0.0₆1999" (up to 10x off). toExponential(12) drops the float noise; the slice
  // still rounds DOWN past 4 significant digits.
  const [mant, e] = n.toExponential(12).split("e");
  const exp = Number(e);
  const digits = mant.replace(".", "").slice(0, 4).replace(/0+$/, "") || "1";
  return `0.0${String(-exp - 1).split("").map((d) => SUB[+d]).join("")}${digits}${unit}`;
}

function floorTo(n: number, dp: number): number {
  const f = Math.pow(10, dp);
  // the 1e-9 nudge keeps 0.29 (stored as 0.28999999999999998) from flooring to 0.28
  return Math.floor(n * f + 1e-9) / f;
}

function compactDown(n: number): string {
  for (const [v, u] of [[1e15, "Q"], [1e12, "T"], [1e9, "B"], [1e6, "M"]] as const)
    if (n >= v) return `${say(floorTo(n / v, 2), { maximumFractionDigits: 2 })}${u}`;
  return String(n);
}

/** A percentage. `sign` adds "+" to gains (price change); tiny non-zero values read "<0.01%"
 *  rather than a misleading "0.00%". */
export function fmtPct(n: number | null | undefined, opts: { sign?: boolean; dp?: number } = {}): string {
  if (!known(n)) return DASH;
  const dp = opts.dp ?? (Math.abs(n) >= 100 ? 0 : Math.abs(n) >= 10 ? 1 : 2);
  const lim = Math.pow(10, -dp);
  if (n !== 0 && Math.abs(n) < lim) return `${n < 0 ? ">-" : "<"}${lim}%`;
  const body = say(Math.abs(n), { minimumFractionDigits: 0, maximumFractionDigits: dp });
  return `${n < 0 ? "-" : opts.sign && n > 0 ? "+" : ""}${body}%`;
}

/** Basis points as a percent: 50 -> "0.5%", 250 -> "2.5%". */
export function fmtBps(bps: number | null | undefined): string {
  return known(bps) ? fmtPct(bps / 100, { dp: 2 }) : DASH;
}

/** A length of time in seconds: "45s" / "12m" / "3h 20m" / "4d 6h". */
export function fmtDuration(sec: number): string {
  if (!known(sec) || sec < 0) return DASH;
  if (sec < 60) return `${Math.floor(sec)}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) { const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60); return m ? `${h}h ${m}m` : `${h}h`; }
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600);
  return h ? `${d}d ${h}h` : `${d}d`;
}

/** A calendar date from unix seconds, ms or a Date: "Oct 28, 2026" (`time` adds ", 14:05"). */
export function fmtDate(t: number | Date | null | undefined, opts: { time?: boolean } = {}): string {
  if (t == null) return DASH;
  const ms = t instanceof Date ? t.getTime() : t < 1e12 ? t * 1000 : t;
  if (!known(ms) || ms <= 0) return DASH;
  const f = (dates[opts.time ? "time" : "day"] ??= new Intl.DateTimeFormat(LOCALE, {
    month: "short", day: "numeric", year: "numeric",
    ...(opts.time ? { hour: "2-digit", minute: "2-digit", hour12: false } : {}),
  }));
  try { return f.format(ms); } catch { return "Invalid Date"; } // (what toLocaleString says of a time no calendar has)
}

/** The string a "Max" / "50%" button puts in an amount field, from the EXACT base-unit
 *  balance: plain decimal (no exponent), truncated - never rounded up - to `sig` significant
 *  digits. Rounding down is what makes it safe: the full 18-decimal string
 *  ("1999.991317148602499684") is ugly AND, once parsed through a JS number, comes back above
 *  the real balance about half the time, so the trade is refused. The dust left behind is
 *  under 1e-8 of the amount. */
export function unitsToInput(wei: bigint, decimals: number, sig = 8): string {
  if (wei <= 0n) return "0";
  const s = wei.toString().padStart(decimals + 1, "0");
  const int = s.slice(0, s.length - decimals);
  let frac = s.slice(s.length - decimals);
  const intDigits = int === "0" ? 0 : int.length;
  const lead = intDigits ? 0 : frac.length - frac.replace(/^0+/, "").length;
  frac = frac.slice(0, Math.max(0, intDigits >= sig ? 0 : lead + sig - intDigits)).replace(/0+$/, "");
  return frac ? `${int}.${frac}` : int;
}

/** A token amount from exact base units (wei / lamports / mist): `fmtAmount`'s sizing and
 *  round-down, without ever printing the 18-decimal string itself. */
export function fmtWei(wei: bigint | null | undefined, decimals: number, symbol?: string): string {
  if (wei == null) return DASH;
  return fmtAmount(Number(unitsToInput(wei < 0n ? -wei : wei, decimals, 17)) * (wei < 0n ? -1 : 1), symbol);
}

/** `unitsToInput` for a balance that only exists as a JS number: truncated to `sig`
 *  significant digits, which also drops the float's own last-digit noise. */
export function numberToInput(n: number, sig = 8): string {
  if (!known(n) || n <= 0) return "";
  const s = say(n, { useGrouping: false, maximumSignificantDigits: 17 });
  const [i, fr = ""] = s.split(".");
  const intDigits = i === "0" ? 0 : i.length;
  const lead = intDigits ? 0 : fr.length - fr.replace(/^0+/, "").length;
  const out = fr.slice(0, Math.max(0, intDigits >= sig ? 0 : lead + sig - intDigits)).replace(/0+$/, "");
  return out ? `${i}.${out}` : i;
}

/** Deterministic hue pair from an address, for avatars / accents. */
export function addrHues(a: string): [number, number] {
  let h = 0;
  for (let i = 2; i < a.length; i++) h = (h * 31 + a.charCodeAt(i)) % 360;
  return [h, (h + 60) % 360];
}

/** An exact whole number of base units (a u128 decimal string, a bigint or a safe integer), digits grouped by
 *  threes: "1000000000000000" -> "1,000,000,000,000,000". Never through a JS float, so no digit is lost. Anything
 *  else (null, "", "1.5", "-3", NaN) is the unknown mark. Used where a chain defines no decimals (Starknet L1). */
export function fmtInt(v: string | bigint | number | null | undefined): string {
  let s: string;
  if (typeof v === "bigint") s = v < 0n ? "" : v.toString();
  else if (typeof v === "number") s = Number.isSafeInteger(v) && v >= 0 ? String(v) : "";
  else s = typeof v === "string" && /^(?:0|[1-9][0-9]*)$/.test(v) ? v : "";
  return s ? s.replace(/\B(?=(\d{3})+(?!\d))/g, ",") : DASH;
}
