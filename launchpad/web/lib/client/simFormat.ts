/**
 * Display formatting shared by the two simulator dashboards.
 *
 * ONE implementation, deliberately, and the reason is the same one the simulator itself
 * exists for. Both pages render wei that a forge script measured on a forked chain, and a
 * second copy of `fmtUnits` that rounded differently would make the same measured number
 * read as two different amounts on two tabs of the same page. That is a smaller version of
 * exactly the failure this repository keeps getting bitten by.
 *
 * NOTHING HERE COMPUTES ANYTHING ABOUT A LAUNCH. It is wei to decimal string, bps to
 * percent and seconds to a duration. No tax, no price, no split, no fee is derived here or
 * anywhere else in the client.
 */
import { fmtBps } from "@/lib/format";

/** Parse a decimal STRING into a bigint without touching a float. Every wei-denominated
 *  field in both reports is a string on purpose: JSON numbers go through a double and
 *  1e27 wei does not survive the trip. */
export function big(v: unknown): bigint {
  try {
    const s = String(v ?? "0").trim();
    return s === "" ? 0n : BigInt(s);
  } catch {
    return 0n;
  }
}

/** wei -> grouped decimal string. `maxFrac` is the normal precision; when the whole part
 *  is zero we keep going until four significant digits so dust is still readable. */
export function fmtUnits(wei: unknown, decimals: number, maxFrac = 4): string {
  let v = big(wei);
  const neg = v < 0n;
  if (neg) v = -v;
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  let frac = (v % base).toString().padStart(decimals, "0");
  if (whole === 0n) {
    const firstSig = frac.search(/[1-9]/);
    const keep = firstSig < 0 ? maxFrac : Math.min(decimals, firstSig + 4);
    frac = frac.slice(0, Math.max(maxFrac, keep));
  } else {
    frac = frac.slice(0, maxFrac);
  }
  frac = frac.replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
}

/** A price, as quote units per whole token. Fixed significant digits and NO trailing-zero
 *  trim, so a before/after pair lines up character for character and a move is visible
 *  rather than inferred from two differently-shaped strings. */
export function fmtPriceWad(wad: unknown, decimals: number, sig = 6): string {
  const v = big(wad);
  if (v === 0n) return "0";
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  if (whole > 0n) return `${whole.toLocaleString("en-US")}.${(v % base).toString().padStart(decimals, "0").slice(0, sig)}`;
  const frac = (v % base).toString().padStart(decimals, "0");
  const firstSig = frac.search(/[1-9]/);
  return `0.${frac.slice(0, Math.min(decimals, (firstSig < 0 ? 0 : firstSig) + sig))}`;
}

/** Basis points as a percent, no padded zeros: 3000 -> "30%", 25 -> "0.25%". */
export const pct = (bps: number | string): string => fmtBps(Number(bps));

export function fmtDur(s: number): string {
  if (!Number.isFinite(s) || s < 0) return "-";
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) {
    const h = Math.floor(s / 3600);
    const m = Math.round((s % 3600) / 60);
    return m ? `${h}h ${m}m` : `${h}h`;
  }
  const d = Math.floor(s / 86400);
  const h = Math.round((s % 86400) / 3600);
  return h ? `${d}d ${h}h` : `${d}d`;
}

export const short = (a: string): string => (a && a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a || "-");

/**
 * A wei ratio as a float, for CHART GEOMETRY ONLY.
 *
 * Plotting needs a number, and a bigint cannot be an SVG coordinate. This is the one place a
 * measured wei value is allowed near a float, and it is safe for exactly one reason: the
 * result is a pixel position and is never shown to anyone or compared with anything. Every
 * figure a creator READS on either page goes through `fmtUnits` or `fmtPriceWad` above, which
 * stay in bigint the whole way. Scaling first (by `unit`) keeps the division inside double
 * precision instead of overflowing on a 1e27 numerator.
 */
export function ratio(v: unknown, max: bigint): number {
  const m = max <= 0n ? 1n : max;
  const x = big(v);
  if (x <= 0n) return 0;
  if (x >= m) return 1;
  const unit = m / 1_000_000n || 1n;
  return Number(x / unit) / Number(m / unit);
}
