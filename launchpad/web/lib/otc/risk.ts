// The OTC risk score: pure, so the rule can be read, argued with and tested without a chain.
//
// UNTESTED IS NOT CLEAN. Every check carries a status, and "unknown" (the check did not run: no
// source for this chain, the upstream failed, the read was refused) never adds to the score and
// never counts as passed. The verdict reports how many checks ran; below half, there is no grade.

export type CheckStatus = "ok" | "warn" | "bad" | "unknown";

export type CheckGroup = "contract" | "holders" | "liquidity" | "price" | "vesting" | "nft" | "lp";

export interface RiskCheck {
  key: string;
  group: CheckGroup;
  label: string;
  status: CheckStatus;
  /** Short value, e.g. "62% in top 10". */
  value: string;
  /** Why: the evidence, or why the check did not run. */
  detail: string;
  /** A failing critical check caps the grade at D (bad) / C (warn). */
  critical?: boolean;
}

export type Grade = "A" | "B" | "C" | "D" | "F";

export interface RiskSummary {
  score: number | null; // 0-100 over the checks that ran; null when too few ran
  grade: Grade | null;
  verdict: string;
  ran: number;
  total: number;
  bad: number;
  warn: number;
  notChecked: string[];
}

const PENALTY: Record<CheckStatus, number> = { ok: 0, warn: 15, bad: 40, unknown: 0 };

export function gradeOf(score: number): Grade {
  return score >= 85 ? "A" : score >= 70 ? "B" : score >= 50 ? "C" : score >= 30 ? "D" : "F";
}

const ORDER: Grade[] = ["A", "B", "C", "D", "F"];
const worse = (a: Grade, b: Grade): Grade => (ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b);

export function summarize(checks: RiskCheck[]): RiskSummary {
  const ran = checks.filter((c) => c.status !== "unknown");
  const bad = ran.filter((c) => c.status === "bad").length;
  const warn = ran.filter((c) => c.status === "warn").length;
  const notChecked = checks.filter((c) => c.status === "unknown").map((c) => c.label);
  const base = { ran: ran.length, total: checks.length, bad, warn, notChecked };
  if (!checks.length || ran.length * 2 < checks.length) {
    return {
      ...base,
      score: null,
      grade: null,
      verdict: `Not enough data: ${ran.length} of ${checks.length} checks ran. Treat this as unverified.`,
    };
  }
  const score = Math.max(0, 100 - ran.reduce((s, c) => s + PENALTY[c.status], 0));
  let grade = gradeOf(score);
  for (const c of ran) {
    if (!c.critical) continue;
    if (c.status === "bad") grade = worse(grade, "D");
    else if (c.status === "warn") grade = worse(grade, "C");
  }
  // A critical check that did not run caps the grade at B: nobody gets an A on missing evidence.
  if (checks.some((c) => c.critical && c.status === "unknown")) grade = worse(grade, "B");
  const verdict =
    bad > 0
      ? `${bad} serious issue${bad > 1 ? "s" : ""}${warn ? ` and ${warn} warning${warn > 1 ? "s" : ""}` : ""}. Read every red line before buying.`
      : warn > 0
        ? `${warn} warning${warn > 1 ? "s" : ""}, no serious issues found in the ${ran.length} checks that ran.`
        : `No issues in the ${ran.length} checks that ran.`;
  return { ...base, score, grade, verdict: notChecked.length ? `${verdict} ${notChecked.length} not checked.` : verdict };
}

// ── individual rules, shared by the server reader and the tests ──

/** Share of supply held by the top holders (excluding known escrow / burn addresses upstream). */
export function concentrationCheck(topPct: number | null, n: number, why = "no holder source for this chain"): RiskCheck {
  if (topPct == null || !Number.isFinite(topPct)) return { key: "holders", group: "holders", label: "Holder concentration", status: "unknown", value: "not checked", detail: why };
  const pct = Math.round(topPct * 10) / 10;
  const status: CheckStatus = topPct >= 70 ? "bad" : topPct >= 40 ? "warn" : "ok";
  return { key: "holders", group: "holders", label: "Holder concentration", status, value: `${pct}% in top ${n}`, detail: status === "ok" ? "Supply is spread out." : "A few wallets can move the price; a dump would hit any buyer here." };
}

export function liquidityCheck(usd: number | null, why = "no market found"): RiskCheck {
  if (usd == null) return { key: "liquidity", group: "liquidity", label: "Liquidity depth", status: "unknown", value: "not checked", detail: why };
  const status: CheckStatus = usd < 10_000 ? "bad" : usd < 100_000 ? "warn" : "ok";
  return { key: "liquidity", group: "liquidity", label: "Liquidity depth", status, value: `$${fmtUsd(usd)}`, detail: status === "ok" ? "Enough on-chain liquidity to exit a normal position." : "Thin pools: selling what you buy here may move the price a lot." };
}

/** OTC price vs live market: a premium is the buyer's risk, a deep discount is a red flag too. */
export function fairPriceCheck(otcUnitUsd: number | null, marketUsd: number | null, why = "no live market price"): RiskCheck {
  if (otcUnitUsd == null || marketUsd == null || marketUsd <= 0) return { key: "price", group: "price", label: "Price vs market", status: "unknown", value: "not checked", detail: why };
  const dev = (otcUnitUsd / marketUsd - 1) * 100;
  const r = Math.round(dev * 10) / 10;
  const value = `${r >= 0 ? "+" : ""}${r}% vs market`;
  if (dev > 50) return { key: "price", group: "price", label: "Price vs market", status: "bad", value, detail: `You would pay ${r}% more than the live market price.` };
  if (dev > 15) return { key: "price", group: "price", label: "Price vs market", status: "warn", value, detail: `A ${r}% premium over the live market.` };
  if (dev < -60) return { key: "price", group: "price", label: "Price vs market", status: "warn", value, detail: "Far below market: check that the asset is what it claims to be and can be sold." };
  return { key: "price", group: "price", label: "Price vs market", status: "ok", value, detail: "Close to the live market price." };
}

/** Still-locked supply (this listing's vesting plus vests on the desk) as a share of total supply. */
export function overhangCheck(lockedPct: number | null, why = "supply unknown"): RiskCheck {
  if (lockedPct == null) return { key: "overhang", group: "vesting", label: "Unlock overhang", status: "unknown", value: "not checked", detail: why };
  const p = Math.round(lockedPct * 100) / 100;
  const status: CheckStatus = lockedPct >= 15 ? "bad" : lockedPct >= 5 ? "warn" : "ok";
  return { key: "overhang", group: "vesting", label: "Unlock overhang", status, value: `${p}% of supply still locked`, detail: status === "ok" ? "Little supply waiting to unlock." : "A large share of supply unlocks over time and may be sold into the market." };
}

export function fmtUsd(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, "")}K`;
  if (n >= 1) return n.toFixed(2);
  if (!(n > 0)) return "0";
  // 3 significant digits, fixed-point: "0.000005", never toPrecision's "0.00000500" or "5e-7"
  return n.toLocaleString("en-US", { useGrouping: false, maximumSignificantDigits: 3 });
}

/** Linear-with-cliff vesting, the same rule both escrows run (UniOtc._vested / uni_otc::vested). */
export function vestedAt(total: bigint, start: number, cliff: number, duration: number, t: number): bigint {
  if (t < start + cliff) return 0n;
  if (t >= start + duration || duration <= 0) return total;
  return (total * BigInt(Math.floor(t - start))) / BigInt(duration);
}

/** ceil(amount * price / total): what a fill pays (UniOtc.fill / uni_otc::pay_for). */
export function payFor(amount: bigint, price: bigint, total: bigint): bigint {
  if (total <= 0n) throw new Error("empty listing");
  return (amount * price + total - 1n) / total;
}

export function feeOf(pay: bigint, bps = 50n): bigint {
  return (pay * bps) / 10_000n;
}

/** A fill priced on the RUNNING TOTAL (UniOtc._fillCost / uni_otc::fill_cost): the price and fee of
 *  everything filled after this fill, minus the same before it. Splitting never changes the totals. */
export function fillCost(total: bigint, price: bigint, remaining: bigint, amount: bigint, bps = 50n): { pay: bigint; fee: bigint } {
  const before = total - remaining;
  const c0 = before === 0n ? 0n : payFor(before, price, total);
  const c1 = payFor(before + amount, price, total);
  return { pay: c1 - c0, fee: feeOf(c1, bps) - feeOf(c0, bps) };
}
