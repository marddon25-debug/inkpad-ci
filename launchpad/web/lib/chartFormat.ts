// The chart's number labels (axis, crosshair, last-price tag, tooltip): never exponent notation ("3.76e-5"). Small
// prices use the site's subscript-zero form ("$0.0₄376", as lib/format.ts fmtPrice), market caps the compact form
// ("$17.3K"). Pure; scripts/chart-format.test.mjs sweeps 1e-12 .. 1e9 through every mode.

const SUBS = "₀₁₂₃₄₅₆₇₈₉";
/** fmtPrice's leading-zero subscript (0.0₈21), but at a caller-chosen precision. */
export function fmtSig(n: number, sig: number, usd: boolean): string {
  const pre = usd ? "$" : "";
  if (!Number.isFinite(n) || n <= 1e-15) return `${pre}0`; // float noise on an axis near zero
  if (n >= 0.001) return pre + n.toLocaleString("en-US", { maximumSignificantDigits: sig });
  const exp = Math.floor(Math.log10(n));
  let zeros = -exp - 1;
  let digits = Math.round(n / Math.pow(10, exp - (sig - 1)));
  if (digits >= Math.pow(10, sig)) {
    // rounded up a decade (9.99e-9 -> 1000): carry it instead of printing a 10x error
    digits = Math.round(digits / 10);
    zeros -= 1;
  }
  if (zeros < 0) return pre + n.toLocaleString("en-US", { maximumSignificantDigits: sig });
  return `${pre}0.0${String(zeros).split("").map((d) => SUBS[+d]).join("")}${digits}`;
}

/** 4,481 -> "4.481K" at `sig` significant digits (trailing zeros dropped); below 1, the subscript form, never "e-". */
export function compactSig(n: number, sig: number): string {
  if (!Number.isFinite(n)) return "-";
  if (n < 0) return `-${compactSig(-n, sig)}`;
  const units: [number, string][] = [[1e15, "Q"], [1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]];
  for (const [d, u] of units) if (n >= d) return `${(n / d).toLocaleString("en-US", { maximumSignificantDigits: sig, useGrouping: false })}${u}`;
  if (n >= 1) return n.toLocaleString("en-US", { maximumSignificantDigits: sig, useGrouping: false });
  return fmtSig(n, sig, false);
}

/** A price-axis / readout label: market cap compact ("$1.2M", or "1.2M STRK" in the quote asset), a price at the
 *  precision the visible range needs. */
export function axisLabel(p: number, v: { usd: boolean; digits: number; mcap: boolean; sym: string }): string {
  if (!(p >= 0)) return "";
  // axis ticks are round numbers: "$8K", "$1.5K", never "$8.00K" - but as many digits as the visible
  // range needs ($4.481K, $4.484K), or a flat chart printed "$4.48K" on every line.
  // (a market-cap tick next to 0 is float noise like 2.3e-10: "0", which used to print as "$2.3e-10")
  if (v.mcap) {
    const c = p < 1e-6 ? "0" : compactSig(p, Math.min(5, Math.max(3, v.digits)));
    return v.sym ? `${c} ${v.sym}` : `$${c}`;
  }
  return fmtSig(p, v.digits, v.usd);
}

/** Significant digits needed for the axis to stop printing the same label twice: a 1-in-1000 price range needs more
 *  precision than a 10x one. */
export function sigFor(lo: number, hi: number): number {
  if (!(hi > 0) || !(lo > 0) || hi <= lo) return 4;
  return Math.max(3, Math.min(8, Math.ceil(Math.log10(hi / (hi - lo))) + 3));
}
