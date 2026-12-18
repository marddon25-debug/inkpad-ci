// STARKPad launcher v8: the rules the launch flow and the creator dashboard apply, mirroring the contracts' bounds
// exactly (cairo/starkpad_v8/src: token_v8 constructor, locker_v8 `_check_launch` / `launch`).
// Every LIMIT a creator sees comes from the on-chain platform config (`Limits`, read at page load); the class's hard
// caps below are only the ceiling the config itself can never pass (pinned to the Cairo constants by
// scripts/starknet-launcher-v8.test.mjs). Problems are i18n keys (English source) + values. Pure: no env, no network.
import { launchFeeKey, type LaunchTier } from "../constants";
import { snAddress } from "../encode";
import { startTier, tierRowsProblem, tiersFromUsd, txBpsOf, type TierRow, type TierRowUsd } from "../maxWallet";
import type { BuyTax, BuybackState, DefaultTier, LaunchTerms, Owed, PlatformConfig, ReserveDrop, SnipeTax, Split4, MaxWalletStatus } from "./abi";

// ---- class hard caps (Cairo constants) ---------------------------------------------------------------------------
export const HARD = {
  maxBuyTaxBps: 500, maxTotalCostBps: 1000, maxReserveBps: 2000, maxReserveDrops: 50, maxOpeningBps: 1000, maxOpeningLegs: 100,
  maxSnipeBps: 9000, maxSnipeSecs: 300, maxWhitelist: 50, splitTotal: 10000, splitMaxCreatorMarketing: 7000,
  splitMinHoldersBuyback: 3000, minBuybackPoolFeeBps: 100, minBaseFeeBps: 30, maxPlatformFeeBps: 600, impactCap: 49,
  maxTiers: 4, minTierBps: 50, maxShareBps: 2000, buybackIntervalSecs: 900, utilityTaxCapBps: 600,
} as const;
/** The burn address the locker refuses as a recipient (`_protocol`). */
export const DEAD = "0xdead";
export const DAY = 86_400;
const Q128 = 1n << 128n;

/** Everything a launch is bounded by, as read from chain at page load. `quoteAllowed` false = the owner has not opened
 *  STRK launches yet (`set_quote(STRK, true)`): every launch would revert, so the form shows "not open yet". */
export interface Limits {
  config: PlatformConfig;
  defaultTiers: DefaultTier[];
  feeMinBps: number; feeMaxBps: number; platformRecipient: string;
  /** the locker's own address and its protocol hops (a marketing wallet / whitelist / leg may not be one) */
  locker: string; protocol: string[];
  quoteAllowed: boolean;
}

/** The bound in force: the platform config, never above the class cap. */
export const caps = (l: Limits) => ({
  buyTaxBps: Math.min(l.config.buyTaxCapBps, HARD.maxBuyTaxBps),
  totalCostBps: Math.min(l.config.totalCostCapBps, HARD.maxTotalCostBps),
  reserveBps: Math.min(l.config.reserveCapBps, HARD.maxReserveBps),
  openingBps: Math.min(l.config.openingCapBps, HARD.maxOpeningBps),
  feeMinBps: l.feeMinBps, feeMaxBps: Math.min(l.feeMaxBps, HARD.maxPlatformFeeBps),
});

/** The launch form's state (also the POST body of the planner). */
export interface Draft {
  name: string; symbol: string; supplyTokens: number; startMcapUsd: number; tier: LaunchTier;
  /** the reserve airdrop, pasted: one "address, amount" line per send ("1.5" or "1.5%" = % of supply, "2500000 tokens") */
  airdrop: string;
  /** the fixed creator tax inside the pool fee (buy and sell); only without a buy fee */
  poolTaxBps: number;
  buyTaxBps: number; buyTaxMaxBps: number; buyTaxMktBps: number;
  split: Split4; marketingWallet: string;
  snipeBps: number; snipeSecs: number; whitelist: string[];
  tiersOn: boolean; tiersUsd: TierRowUsd[];
  bundle: { to: string; quoteIn: string }[];
}
export interface Problem { field: string; key: string; vars?: Record<string, string | number> }

/** The form's starting state: everything optional off, split 50 holders / 50 creator (spec 5), tiers = the
 *  platform's default rows (2% to $10K, 1.5% to $50K, open above on the live config). */
export function defaultDraft(l: Limits): Draft {
  return {
    name: "", symbol: "", supplyTokens: 1_000_000_000, startMcapUsd: 5_000, tier: "1",
    airdrop: "", poolTaxBps: 0, buyTaxBps: 0, buyTaxMaxBps: 0, buyTaxMktBps: 0,
    split: { holdersBps: 5000, buybackBps: 0, marketingBps: 0, creatorBps: 5000 }, marketingWallet: "",
    snipeBps: 0, snipeSecs: 0, whitelist: [], tiersOn: l.defaultTiers.length > 0, tiersUsd: tiersUsdOf(l.defaultTiers), bundle: [],
  };
}
export const tiersUsdOf = (rows: readonly DefaultTier[]): TierRowUsd[] =>
  rows.map((r) => ({ fromUsd: r.mcapUsd, pct: r.maxWalletBps / 100, ...(r.maxTxBps ? { txPct: r.maxTxBps / 100 } : {}) }));

// ---- money math ----------------------------------------------------------------------------------------------------
export const parseStrk = (s: string): bigint | null => {
  const t = String(s ?? "").trim();
  if (!/^\d+(\.\d{0,18})?$/.test(t)) return null;
  const [i, f = ""] = t.split(".");
  return BigInt(i) * 10n ** 18n + BigInt((f + "0".repeat(18)).slice(0, 18) || "0");
};
export const supplyRawOf = (tokens: number) => BigInt(Math.floor(tokens)) * 10n ** 18n;
/** floor(supply * bps / 10000), the contracts' rounding. */
export const bpsOf = (x: bigint, bps: number) => (x * BigInt(bps)) / 10_000n;

/** One pasted airdrop line, parsed: `amount` in token base units (null = unreadable), `to` "" when not an address. */
export interface AirdropLine { line: number; raw: string; to: string; amount: bigint | null }
/** The paste box: "address, 1.5" / "address, 1.5%" (% of supply, up to 6 decimals) or "address, 2500000 tokens". */
export function parseAirdrop(text: string, supplyRaw: bigint): AirdropLine[] {
  const out: AirdropLine[] = [];
  String(text ?? "").split(/\r?\n/).forEach((l, i) => {
    const raw = l.trim();
    if (!raw) return;
    const m = raw.match(/^(\S+?)[\s,;\t]+([0-9]+(?:\.[0-9]+)?)\s*(%|tokens?)?$/i);
    if (!m) { out.push({ line: i + 1, raw, to: snAddress(raw.split(/[\s,;\t]+/)[0]) || "", amount: null }); return; }
    const to = snAddress(m[1]) || "";
    const [ip, fp = ""] = m[2].split(".");
    let amount: bigint | null;
    if (m[3] && /^tok/i.test(m[3])) amount = fp.length > 18 ? null : BigInt(ip) * 10n ** 18n + BigInt((fp + "0".repeat(18)).slice(0, 18) || "0");
    else amount = fp.length > 6 ? null : (supplyRaw * (BigInt(ip) * 1_000_000n + BigInt((fp + "000000").slice(0, 6) || "0"))) / 100_000_000n;
    out.push({ line: i + 1, raw, to, amount });
  });
  return out;
}
/** The drops in launch order (lines that parsed) and each recipient's total (duplicates add up, as on chain). */
export function airdropDrops(lines: readonly AirdropLine[]): { drops: ReserveDrop[]; total: bigint; per: Map<string, bigint> } {
  const drops = lines.filter((x) => x.to && x.amount !== null && x.amount > 0n).map((x) => ({ to: x.to, amount: x.amount as bigint }));
  const per = new Map<string, bigint>();
  for (const d of drops) per.set(d.to, (per.get(d.to) ?? 0n) + d.amount);
  return { drops, total: drops.reduce((a, d) => a + d.amount, 0n), per };
}
/** The tier row (USD form) the launch opens in: the last row starting at or below the starting market cap. */
export function startRowUsd(d: Pick<Draft, "tiersOn" | "tiersUsd" | "startMcapUsd">): TierRowUsd | null {
  if (!d.tiersOn || !d.tiersUsd.length) return null;
  let k = 0;
  d.tiersUsd.forEach((r, i) => { if (i === 0 || r.fromUsd <= d.startMcapUsd) k = i; });
  return d.tiersUsd[k];
}
/** The strictest max a wallet can hold before the open tier, bps (null = no rows or none below 100%). */
export function strictestHoldBps(d: Pick<Draft, "tiersOn" | "tiersUsd">): number | null {
  if (!d.tiersOn) return null;
  const xs = d.tiersUsd.map((r) => Math.round(r.pct * 100)).filter((b) => b > 0 && b < 10_000);
  return xs.length ? Math.min(...xs) : null;
}

/** The pool key's fee (u128, X128) and its bps as the locker reads it back (`pool_fee_bps`, rounded up). */
export function poolFee(tier: LaunchTier, platformBps: number, taxBps = 0): { fee: bigint; tickSpacing: number; bps: number } {
  const k = launchFeeKey(tier, taxBps, platformBps);
  return { fee: k.fee, tickSpacing: k.tickSpacing, bps: Number((k.fee * 10_000n + Q128 - 1n) / Q128) };
}
/** locker_v8 `safe_impact_sqrt_bps(fee, 0, tax, buyback)`: > 0 is required for a buyback share. */
export function safeImpactSqrtBps(feeQ128: bigint, platBps: number, taxBps: number, buybackBps: number): number {
  const poolBps = (feeQ128 * 10_000n + Q128 - 1n) / Q128;
  const fixed = BigInt(platBps + taxBps);
  if (poolBps <= fixed) return 0;
  const s = ((poolBps - fixed) * BigInt(buybackBps) * 3n) / 8n / 10_000n;
  return Number(s > BigInt(HARD.impactCap) ? BigInt(HARD.impactCap) : s);
}

/** locker_v8 `split_v8`, wei-exact: one collect of `quote` / `token` fees. Parts sum to the inputs. */
export function splitV8(quoteAmt: bigint, tokenAmt: bigint, poolFeeQ128: bigint, platBps: number, taxBps: number, s: Split4, shareBps: number) {
  const q = (bps: number) => (BigInt(bps) * Q128) / 10_000n;
  const cut = (x: bigint, bps: number) => (x * BigInt(bps)) / 10_000n;
  const pq = q(platBps), xq = q(taxBps);
  const qSlice = (quoteAmt * pq) / poolFeeQ128, tSlice = (tokenAmt * pq) / poolFeeQ128;
  const qTaxG = (quoteAmt * xq) / poolFeeQ128, tTaxG = (tokenAmt * xq) / poolFeeQ128;
  const qb = quoteAmt - qSlice - qTaxG;
  const qMktG = cut(qb, s.marketingBps), qCreG = cut(qb, s.creatorBps);
  let qHolders: bigint, qBuyback: bigint;
  if (s.buybackBps > 0) { qHolders = cut(qb, s.holdersBps); qBuyback = qb - qHolders - qMktG - qCreG; } else { qHolders = qb - qMktG - qCreG; qBuyback = 0n; }
  const tb = tokenAmt - tSlice - tTaxG;
  const tMktG = cut(tb, s.marketingBps), tCreG = cut(tb, s.creatorBps);
  const tTreasury = tb - tMktG - tCreG;
  const [qc1, qc2, qc3] = [cut(qTaxG, shareBps), cut(qMktG, shareBps), cut(qCreG, shareBps)];
  const [tc1, tc2, tc3] = [cut(tTaxG, shareBps), cut(tMktG, shareBps), cut(tCreG, shareBps)];
  return {
    qPlatform: qSlice + qc1 + qc2 + qc3, qTax: qTaxG - qc1, qHolders, qBuyback, qMarketing: qMktG - qc2, qCreator: qCreG - qc3,
    tPlatform: tSlice + tc1 + tc2 + tc3, tTax: tTaxG - tc1, tTreasury, tMarketing: tMktG - tc2, tCreator: tCreG - tc3,
  };
}
/** token_v8 `_split`: the accrued buy tax at the launch's platform share. */
export function buyTaxSplit(amount: bigint, shareBps: number, mktBps: number) {
  const platform = (amount * BigInt(shareBps)) / 10_000n;
  const rest = amount - platform;
  const marketing = (rest * BigInt(mktBps)) / 10_000n;
  return { platform, marketing, creator: rest - marketing };
}
/** token_v8 `_tax`: one anti-snipe part split platform / creator / community (sums to the wei). */
export function snipeSplit(snipe: bigint, platformBps: number, creatorBps: number) {
  const platform = (snipe * BigInt(platformBps)) / 10_000n;
  const creator = ((snipe - platform) * BigInt(creatorBps)) / 10_000n;
  return { platform, creator, community: snipe - platform - creator };
}

/**
 * Who gets what of one trade, in bps of the trade's size (exact rationals, so "0.2% + 10% of 0.4%" reads 0.24%).
 * Pool fee rows apply to buys and sells; the buy tax rows to buys only. Platform = its slice + `shareBps` of the
 * creator and marketing buckets (+ of the fixed pool tax and the buy tax); holders / buyback are never cut (spec 8.2).
 * `poolTaxBps`: the creator's fixed tax inside the pool fee (both sides), paid to the tax receiver less the share.
 */
export function feeBreakdown(p: { poolFeeBps: number; platformFeeBps: number; poolTaxBps?: number; split: Split4; shareBps: number; buyTaxBps: number; buyTaxMktBps: number }) {
  const ptax = p.poolTaxBps ?? 0;
  const base = p.poolFeeBps - p.platformFeeBps - ptax;
  const part = (bps: number) => (base * bps) / 10_000;
  const cre = part(p.split.creatorBps), mkt = part(p.split.marketingBps);
  const sh = p.shareBps / 10_000;
  const taxPlat = p.buyTaxBps * sh, taxRest = p.buyTaxBps - taxPlat;
  const taxMkt = (taxRest * p.buyTaxMktBps) / 10_000;
  return {
    pool: {
      total: p.poolFeeBps, platformSlice: p.platformFeeBps, platformFromCreator: (cre + mkt + ptax) * sh, poolTax: ptax * (1 - sh),
      holders: part(p.split.holdersBps), buyback: part(p.split.buybackBps), marketing: mkt * (1 - sh), creator: cre * (1 - sh),
    },
    buyTax: { total: p.buyTaxBps, platform: taxPlat, marketing: taxMkt, creator: taxRest - taxMkt },
    /** what the platform takes of a buy / a sell, bps of the trade */
    platformBuy: p.platformFeeBps + (cre + mkt + ptax) * sh + taxPlat,
    platformSell: p.platformFeeBps + (cre + mkt + ptax) * sh,
  };
}

// ---- validation ------------------------------------------------------------------------------------------------------
const addrList = (xs: readonly string[]) => xs.map((x) => ({ raw: x, a: snAddress(x) }));
export interface CheckCtx { creator: string; token?: string; quote: string; platformFeeBps: number; strkUsd: number }

/** The draft's tier rows in the token's units (thresholds in quote wei), or null without a STRK price. */
export function tierRowsOf(d: Draft, strkUsd: number): TierRow[] | null {
  if (!d.tiersOn) return [];
  return tiersFromUsd(d.tiersUsd.map((r, i) => (i === 0 ? { ...r, fromUsd: 0 } : r)), strkUsd);
}
/** Tokens (raw) a wallet may hold at `bps`; null = no limit. */
export const capTokens = (supplyRaw: bigint, bps: number): bigint | null => (bps >= 10_000 ? null : bpsOf(supplyRaw, bps));

/** Every reason the contracts (or the app's own launch rules, marked "web") would refuse this draft. [] = fine. */
export function checkDraft(d: Draft, l: Limits, c: CheckCtx): Problem[] {
  const out: Problem[] = [];
  const cp = caps(l);
  const p = (field: string, key: string, vars?: Problem["vars"]) => out.push({ field, key, ...(vars ? { vars } : {}) });
  const int = (v: number) => Number.isInteger(v) && v >= 0;
  // basics
  if (!d.name.trim() || d.name.length > 31) p("name", "Name: 1 to 31 characters");
  if (!/^[A-Za-z0-9]{1,11}$/.test(d.symbol)) p("symbol", "Ticker: 1 to 11 letters or digits");
  if (!(Number.isInteger(d.supplyTokens) && d.supplyTokens >= 1_000 && d.supplyTokens <= 1e15)) p("supply", "Supply: a whole number from 1,000 to 1,000,000,000,000,000");
  if (!(d.startMcapUsd > 0) || !Number.isFinite(d.startMcapUsd)) p("startMcap", "Starting market cap: enter an amount");
  // supply: the reserve airdrop (locker `_check_launch`: <= 50 sends, each > 0 to an ordinary wallet, sum <= the cap)
  const supply = Number.isInteger(d.supplyTokens) && d.supplyTokens > 0 ? supplyRawOf(d.supplyTokens) : 0n;
  const air = parseAirdrop(d.airdrop, supply);
  const ad = airdropDrops(air);
  if (air.length > HARD.maxReserveDrops) p("airdrop", "Airdrop: at most {n} lines", { n: HARD.maxReserveDrops });
  const unread = air.filter((x) => !x.to || x.amount === null).map((x) => x.line);
  if (unread.length) p("airdrop", "Airdrop: lines {list} need an address, then a % of supply or a token amount", { list: unread.slice(0, 5).join(", ") });
  const zero = air.filter((x) => x.to && x.amount === 0n).map((x) => x.line);
  if (zero.length) p("airdrop", "Airdrop: lines {list} send nothing", { list: zero.slice(0, 5).join(", ") });
  const sys = air.filter((x) => x.to && (same(x.to, c.quote) || (c.token && same(x.to, c.token)) || same(x.to, l.locker) || same(x.to, DEAD) || l.protocol.some((y) => same(y, x.to)))).map((x) => x.line);
  if (sys.length) p("airdrop", "Airdrop: lines {list} go to a token, pool or STARKPad contract", { list: sys.slice(0, 5).join(", ") });
  if (supply > 0n && ad.total * 10_000n > supply * BigInt(cp.reserveBps)) p("airdrop", "Airdrop: at most {pct} of supply in total", { pct: bpsPct(cp.reserveBps) });
  // web rule: a recipient over the max a wallet can hold at launch could never receive more until the open tier
  const r0 = startRowUsd(d);
  if (r0 && supply > 0n && r0.pct < 100) {
    const cap = (supply * BigInt(Math.round(r0.pct * 100))) / 10_000n;
    const over = [...ad.per].filter(([, v]) => v > cap).map(([a]) => air.find((x) => x.to === a)?.line ?? 0);
    if (over.length) p("airdrop", "Airdrop: lines {list} are over the max a wallet can hold at launch ({pct}); those wallets couldn't receive anything more until the open tier", { list: over.slice(0, 5).join(", "), pct: `${r0.pct}%` });
  }
  // fees
  const pf = poolFee(d.tier, c.platformFeeBps, d.poolTaxBps);
  if (!int(d.poolTaxBps) || d.poolTaxBps > HARD.utilityTaxCapBps) p("poolTax", "Pool tax: at most {pct}", { pct: bpsPct(HARD.utilityTaxCapBps) });
  if (d.poolTaxBps > 0 && d.buyTaxMaxBps > 0) p("poolTax", "Choose one creator fee: a fixed pool tax or a buy fee, not both");
  if (c.platformFeeBps < cp.feeMinBps || c.platformFeeBps > cp.feeMaxBps) p("platformFee", "Platform fee outside the platform's range");
  if (!int(d.buyTaxMaxBps) || d.buyTaxMaxBps > cp.buyTaxBps) p("buyTaxMax", "Buy fee ceiling: at most {pct}", { pct: bpsPct(cp.buyTaxBps) });
  if (!int(d.buyTaxBps) || d.buyTaxBps > d.buyTaxMaxBps) p("buyTax", "Buy fee now: at most the ceiling");
  if (!int(d.buyTaxMktBps) || d.buyTaxMktBps > 10_000 || (d.buyTaxMaxBps === 0 && d.buyTaxMktBps > 0)) p("buyTaxMkt", "Marketing part of the buy fee: 0 to 100%, and only with a buy fee");
  if (pf.bps > cp.totalCostBps || pf.bps + d.buyTaxMaxBps > cp.totalCostBps) p("buyTaxMax", "Pool fee plus buy fee ceiling: at most {pct} per trade", { pct: bpsPct(cp.totalCostBps) });
  const s = d.split;
  const sum = s.holdersBps + s.buybackBps + s.marketingBps + s.creatorBps;
  if (![s.holdersBps, s.buybackBps, s.marketingBps, s.creatorBps].every(int) || sum !== HARD.splitTotal) p("split", "Split: the four parts must add up to 100%");
  else if (s.creatorBps + s.marketingBps > HARD.splitMaxCreatorMarketing) p("split", "Split: creator and marketing together at most 70%");
  else if (s.holdersBps + s.buybackBps < HARD.splitMinHoldersBuyback) p("split", "Split: holder rewards and buyback together at least 30%");
  if (s.buybackBps > 0 && (pf.bps < HARD.minBuybackPoolFeeBps || safeImpactSqrtBps(pf.fee, 0, d.poolTaxBps, s.buybackBps) <= 0)) p("split", "Buyback needs a pool fee of at least 1% and a larger buyback share");
  const mw = d.marketingWallet.trim() ? snAddress(d.marketingWallet) : "";
  const needsWallet = s.marketingBps > 0 || d.buyTaxMktBps > 0;
  if (d.marketingWallet.trim() && !mw) p("marketingWallet", "Marketing wallet: not a Starknet address");
  else if (needsWallet && !mw) p("marketingWallet", "Marketing wallet: needed for a marketing share");
  else if (mw && (same(mw, c.quote) || (c.token && same(mw, c.token)) || l.protocol.some((x) => same(x, mw)) || same(mw, l.locker) || same(mw, DEAD))) p("marketingWallet", "Marketing wallet: can't be a token, pool or STARKPad contract");
  // protection: anti-snipe tax (token constructor)
  if (!int(d.snipeBps) || d.snipeBps > HARD.maxSnipeBps || !int(d.snipeSecs) || d.snipeSecs > HARD.maxSnipeSecs || (d.snipeBps === 0) !== (d.snipeSecs === 0)) p("snipe", "Anti-snipe tax: up to 90% for up to 5 minutes, both set or both off");
  const wl = addrList(d.whitelist.filter((x) => x.trim()));
  if (wl.length > HARD.maxWhitelist) p("whitelist", "Up to 50 addresses: remove {n}", { n: wl.length - HARD.maxWhitelist });
  if (wl.length && d.snipeBps === 0) p("whitelist", "The tax-free list needs the anti-snipe tax");
  const bad = wl.filter((x) => !x.a).map((x) => x.raw);
  if (bad.length) p("whitelist", "Not Starknet addresses: {list}", { list: bad.slice(0, 3).join(", ") });
  const seen = new Set<string>(), dup: string[] = [];
  for (const x of wl) if (x.a) { if (seen.has(x.a)) dup.push(x.raw); seen.add(x.a); }
  if (dup.length) p("whitelist", "Listed more than once: {list}", { list: dup.slice(0, 3).join(", ") });
  if (wl.some((x) => x.a && same(x.a, c.creator))) p("whitelist", "Your own wallet can't be on the tax-free list");
  if (mw && wl.some((x) => x.a && same(x.a, mw))) p("whitelist", "The marketing wallet can't be on the tax-free list");
  if (wl.some((x) => x.a && (l.protocol.some((y) => same(y, x.a)) || same(x.a, l.locker)))) p("whitelist", "A STARKPad or pool contract can't be on the tax-free list");
  // protection: max wallet / max tx tiers
  if (d.tiersOn) {
    const r = tierRowsOf(d, c.strkUsd);
    if (!r) p("tiers", "No STRK price right now, so the thresholds can't be set. Try again in a moment.");
    else { const pr = tierRowsProblem(r); if (pr) p("tiers", pr); }
    if (!d.tiersUsd.length) p("tiers", "Max a wallet can hold: add a row or turn it off");
  }
  // bundle (opening buys inside the launch)
  if (d.bundle.length > HARD.maxOpeningLegs) p("bundle", "Opening buys: at most {n} wallets", { n: HARD.maxOpeningLegs });
  const legSeen = new Set<string>();
  d.bundle.forEach((b, i) => {
    const to = snAddress(b.to), q = parseStrk(b.quoteIn);
    if (!to) p("bundle", "Opening buy {n}: not a Starknet address", { n: i + 1 });
    else if (legSeen.has(to)) p("bundle", "Opening buy {n}: that wallet is already in the list", { n: i + 1 });
    else if ((mw && same(to, mw)) || same(to, c.quote) || (c.token && same(to, c.token)) || same(to, l.locker) || same(to, DEAD) || l.protocol.some((x) => same(x, to))) p("bundle", "Opening buy {n}: can't go to the marketing wallet or a STARKPad contract", { n: i + 1 });
    else if (wl.some((x) => x.a && same(x.a, to))) p("bundle", "Opening buy {n}: a tax-free wallet can't get an opening buy", { n: i + 1 });
    if (to) legSeen.add(to);
    if (q === null || q <= 0n || q >= 1n << 128n) p("bundle", "Opening buy {n}: enter a STRK amount", { n: i + 1 });
  });
  return out;
}

/**
 * The opening buys' estimated tokens against the bundle cap (of supply) and the tier the launch starts in (each wallet's
 * total and each single buy, as the token checks every arrival). `legs`: in launch order, gross tokens out. `held`: what
 * the reserve airdrop already put in each wallet (sent first, so it counts toward the wallet's balance at the check).
 */
export function openingProblems(legs: readonly { to: string; tokens: bigint }[], supplyRaw: bigint, openingCapBps: number, rows: readonly TierRow[], mcap0: bigint, held: ReadonlyMap<string, bigint> = new Map()): Problem[] {
  const out: Problem[] = [];
  const all = legs.reduce((s, x) => s + x.tokens, 0n);
  if (all * 10_000n > supplyRaw * BigInt(openingCapBps)) out.push({ field: "bundle", key: "Opening buys together: at most {pct} of supply", vars: { pct: bpsPct(openingCapBps) } });
  if (rows.length) {
    const r = rows[startTier(rows, mcap0)];
    const cap = capTokens(supplyRaw, r.maxBps), tx = capTokens(supplyRaw, txBpsOf(r));
    const per = new Map<string, bigint>();
    const had = new Map([...held].map(([a, v]) => [snAddress(a), v] as const));
    legs.forEach((x, i) => {
      const k = snAddress(x.to);
      if (tx !== null && x.tokens > tx) out.push({ field: "bundle", key: "Opening buy {n}: over the max per buy at launch", vars: { n: i + 1 } });
      per.set(k, (per.get(k) ?? had.get(k) ?? 0n) + x.tokens);
      if (cap !== null && (per.get(k) ?? 0n) > cap) out.push({ field: "bundle", key: "Opening buy {n}: over the max a wallet can hold at launch", vars: { n: i + 1 } });
    });
  }
  return out;
}

// ---- disclosures -------------------------------------------------------------------------------------------------
export interface Line { key: string; vars?: Record<string, string | number> }
const bpsPct = (bps: number) => `${Math.round(bps) / 100}%`;
const hours = (secs: number) => (secs % DAY === 0 ? `${secs / DAY} d` : `${Math.round(secs / 3600)} h`);

/** What the creator CAN and CANNOT change after launch, in plain words, from the draft and the stamped terms; plus
 *  what buyers should know about supply the creator placed at launch (`placed`). */
export function disclosures(d: Pick<Draft, "buyTaxBps" | "buyTaxMaxBps" | "poolTaxBps" | "split" | "marketingWallet" | "snipeBps" | "tiersOn">, cfg: Pick<PlatformConfig, "creatorDelay" | "platformDelay" | "creatorShareBps" | "creatorShareCapBps">, airdrop: { wallets: number; bps: number } = { wallets: 0, bps: 0 }): { can: Line[]; cannot: Line[]; placed: Line[] } {
  const delay = hours(cfg.creatorDelay);
  const can: Line[] = [];
  if (d.buyTaxMaxBps > 0) {
    can.push({ key: "Lower the buy fee at any time, effective at once." });
    can.push({ key: "Raise the buy fee up to {max}, only after an announced wait of {delay}, one raise at a time, cancellable.", vars: { max: bpsPct(d.buyTaxMaxBps), delay } });
  }
  can.push({ key: "Move fee shares toward holder rewards or buyback at once; any other split change waits {delay}.", vars: { delay } });
  can.push({ key: "Change the marketing wallet after an announced wait of {delay}; what the old wallet earned stays its own.", vars: { delay } });
  if (d.tiersOn) can.push({ key: "Remove the max a wallet can hold early (it can never be tightened again)." });
  if (d.split.buybackBps > 0) can.push({ key: "Switch buyback between burn and keep." });
  can.push({ key: "Hand creator rights to another wallet." });
  const cannot: Line[] = [
    d.buyTaxMaxBps > 0
      ? { key: "Raise the buy fee above {max} or without the {delay} wait.", vars: { max: bpsPct(d.buyTaxMaxBps), delay } }
      : { key: "Add a buy fee: this launch has none, and that is fixed." },
    d.poolTaxBps > 0 ? { key: "Change the pool tax ({pct}): it is part of the pool fee, fixed for good.", vars: { pct: bpsPct(d.poolTaxBps) } } : { key: "Add a pool tax: the pool fee is fixed for good." },
    { key: "Tax sells: the sell side is the fixed pool fee." },
    { key: "Change the anti-snipe tax, its timer or the tax-free list after launch." },
    { key: "Tighten the max a wallet can hold or the max per buy." },
    { key: "Move or remove the pool's liquidity: it is locked for good." },
    { key: "Pause, freeze, blocklist, mint or upgrade: these functions do not exist." },
    { key: "STARKPad can't raise this launch's pool fee; its share of creator fees ({share}) can only rise to {cap}, after {pdelay}.", vars: { share: bpsPct(cfg.creatorShareBps), cap: bpsPct(cfg.creatorShareCapBps), pdelay: hours(cfg.platformDelay) } },
  ];
  const placed: Line[] = airdrop.wallets > 0
    ? [{ key: "Airdrop at launch: {pct} of supply to {n} wallets the creator chose, before trading opens.", vars: { pct: bpsPct(airdrop.bps), n: airdrop.wallets } }]
    : [{ key: "No airdrop at launch." }];
  return { can, cannot, placed };
}

// ---- dashboard -----------------------------------------------------------------------------------------------------
/** One launched token as the dashboard reads it (all on-chain reads; null = unread). */
export interface LaunchView {
  token: string; id: string; creator: string; taxReceiver: string; marketingWallet: string; supply: bigint;
  terms: LaunchTerms; split: Split4; pendingSplit: { split: Split4; effectiveAt: number }; pendingMarketing: { wallet: string; effectiveAt: number };
  buyback: BuybackState; platformFeeBps: number; shareBps: number; poolFeeBps: number; poolQuoteFees: bigint;
  buyTax: BuyTax; owed: Owed; snipe: SnipeTax; whitelist: string[]; marketingOwed: [bigint, bigint];
  maxWallet: MaxWalletStatus | null; maxWalletRows: TierRow[];
  /** the reserve airdrop at launch: total (reserve_of) and the sends (ReserveSent events; null = unread) */
  reserve: { total: bigint; sends: { to: string; amount: bigint }[] | null };
  opening: { recipient: string; quoteIn: bigint; tokens: bigint }[] | null;
  chainNow: number;
}
export type ActionId =
  | "claim" | "payMarketing" | "buyback" | "burnTreasury" | "setBurn" | "lowerTax" | "raiseTax" | "cancelTax"
  | "openMaxWallet" | "proposeSplit" | "applySplit" | "cancelSplit" | "proposeMarketing" | "applyMarketing" | "cancelMarketing"
  | "flushSnipe";
export const ACTION_IDS: readonly ActionId[] = ["claim", "payMarketing", "buyback", "burnTreasury", "setBurn", "lowerTax", "raiseTax", "cancelTax", "openMaxWallet", "proposeSplit", "applySplit", "cancelSplit", "proposeMarketing", "applyMarketing", "cancelMarketing", "flushSnipe"];
/** Actions only the launch's current creator may send (the contracts check `creator_of`). */
export const CREATOR_ONLY: ReadonlySet<ActionId> = new Set(["setBurn", "lowerTax", "raiseTax", "cancelTax", "openMaxWallet", "proposeSplit", "cancelSplit", "proposeMarketing", "cancelMarketing"]);
export interface ActionState { id: ActionId; available: boolean; reason: string }
/** Each action this launch HAS, with whether `account` may send it now, mirroring the contracts' asserts. Actions a
 *  launch can never use (a buy fee it doesn't have, buyback without a buyback share, no max-wallet rows) are left out,
 *  so the dashboard shows no dead controls. Reasons are i18n keys. */
export function dashActions(v: LaunchView, account: string | null | undefined, now: number): ActionState[] {
  const mine = !!account && same(account, v.creator);
  const st = (id: ActionId, ok: boolean, why: string): ActionState => ({ id, available: ok && (!CREATOR_ONLY.has(id) || mine), reason: ok ? (CREATOR_ONLY.has(id) && !mine ? "Only the creator wallet can do this. Connect it." : "") : why });
  const t = v.buyTax, bb = v.buyback;
  const bbWait = bb.lastAt === 0 ? 0 : Math.max(0, bb.lastAt + HARD.buybackIntervalSecs - now);
  return [
    st("claim", v.poolQuoteFees > 0n || v.owed.accrued > 0n || v.owed.creator > 0n || v.owed.platform > 0n || v.owed.marketing > 0n, "Nothing to claim yet."),
    st("payMarketing", v.marketingOwed[0] > 0n || v.marketingOwed[1] > 0n, "Nothing owed to the marketing wallet."),
    st("buyback", v.split.buybackBps > 0 && (bb.pending > 0n || v.poolQuoteFees > 0n) && bbWait === 0, v.split.buybackBps === 0 ? "This launch has no buyback share." : bbWait > 0 ? "Next buyback possible in {wait}." : "Nothing to buy back yet."),
    st("burnTreasury", bb.burn && bb.treasury > 0n, !bb.burn ? "Buyback is set to keep, so the treasury can't be burned." : "The treasury is empty."),
    st("setBurn", true, ""),
    st("lowerTax", t.nowBps > 0, "The buy fee is already 0%."),
    st("raiseTax", t.pendingAt === 0 && t.nowBps < t.maxBps, t.pendingAt !== 0 ? "A raise is already pending." : "The buy fee is at its ceiling."),
    st("cancelTax", t.pendingAt !== 0, "No raise is pending."),
    st("openMaxWallet", !!v.maxWallet && v.maxWallet.tiers > 0 && !v.maxWallet.removed, "This token has no max a wallet can hold."),
    st("proposeSplit", v.pendingSplit.effectiveAt === 0, "A split change is already pending."),
    st("applySplit", v.pendingSplit.effectiveAt !== 0 && now >= v.pendingSplit.effectiveAt, v.pendingSplit.effectiveAt === 0 ? "No split change is pending." : "The announced wait isn't over."),
    st("cancelSplit", v.pendingSplit.effectiveAt !== 0, "No split change is pending."),
    st("proposeMarketing", v.pendingMarketing.effectiveAt === 0, "A wallet change is already pending."),
    st("applyMarketing", v.pendingMarketing.effectiveAt !== 0 && now >= v.pendingMarketing.effectiveAt, v.pendingMarketing.effectiveAt === 0 ? "No wallet change is pending." : "The announced wait isn't over."),
    st("cancelMarketing", v.pendingMarketing.effectiveAt !== 0, "No wallet change is pending."),
    st("flushSnipe", v.owed.community > 0n, "No anti-snipe proceeds to send."),
  ].filter((a) => !(HIDE[a.id]?.(v) ?? false));
}
const HIDE: Partial<Record<ActionId, (v: LaunchView) => boolean>> = {
  lowerTax: (v) => v.buyTax.maxBps === 0, raiseTax: (v) => v.buyTax.maxBps === 0, cancelTax: (v) => v.buyTax.maxBps === 0,
  buyback: (v) => v.split.buybackBps === 0 && v.buyback.totalSpent === 0n, setBurn: (v) => v.split.buybackBps === 0 && v.buyback.totalSpent === 0n,
  burnTreasury: (v) => v.split.buybackBps === 0 && v.buyback.treasury === 0n,
  openMaxWallet: (v) => !v.maxWallet || v.maxWallet.tiers === 0 || v.maxWallet.removed,
  flushSnipe: (v) => v.snipe.bps === 0 && v.owed.community === 0n,
};
/** A proposed split: instant when only holders / buyback grow (the locker applies it at once), else after the wait. */
export const splitIsInstant = (cur: Split4, next: Split4) => next.creatorBps <= cur.creatorBps && next.marketingBps <= cur.marketingBps;

/** The buyer-facing notices on the token page (all from chain; "-" for unread is the component's job). */
export function buyerNotices(v: Pick<LaunchView, "buyTax" | "snipe" | "chainNow">) {
  const now = v.chainNow;
  const snipeLeft = v.snipe.bps > 0 && v.snipe.opensAt > 0 && now < v.snipe.endsAt ? v.snipe.endsAt - now : 0;
  const snipeNow = snipeLeft > 0 && now >= v.snipe.opensAt ? Math.floor((v.snipe.bps * (v.snipe.endsAt - now)) / v.snipe.secs) : 0;
  return {
    buyTaxNow: v.buyTax.nowBps, buyTaxMax: v.buyTax.maxBps,
    pendingRaise: v.buyTax.pendingAt > now ? { bps: v.buyTax.pendingBps, at: v.buyTax.pendingAt } : null,
    snipeLeft, snipeNow,
  };
}

const same = (x: string, y: string) => { try { return BigInt(x) === BigInt(y); } catch { return false; } };
export { bpsPct };

/** The JSON form of a LaunchView back to bigints (the fields the server sent as decimal strings). */
const BIG_KEYS = new Set(["supply", "amount", "reserveTokens", "openingTokens", "openingQuote", "pending", "refSqrt", "totalSpent", "totalBurned", "obsSqrt", "treasury", "totalKept", "poolQuoteFees", "accrued", "platform", "creator", "marketing", "community", "marketingOwed", "maxTokens", "mcap", "pendingMaxTokens", "maxTxTokens", "pendingMaxTxTokens", "fromMcap", "base", "total", "launch", "topped", "released", "totalAmount", "totalWeight", "quoteIn", "tokens"]);
export function launchViewFromWire(w: unknown): LaunchView {
  const rev = (k: string, v: unknown): unknown => {
    if (Array.isArray(v)) return v.map((x) => (k === "marketingOwed" ? BigInt(String(x)) : rev("", x)));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([kk, vv]) => [kk, rev(kk, vv)]));
    if (BIG_KEYS.has(k) && typeof v === "string" && /^\d+$/.test(v)) return BigInt(v);
    return v;
  };
  return rev("", w) as LaunchView;
}

/** locker_v8 `check_split` + the buyback pool-fee checks, for a live launch's proposed split (pool fee as stored, X128). */
export function splitProblem(s: Split4, poolFeeQ128: bigint, taxBps: number, hasWallet: boolean): string | null {
  const int = (v: number) => Number.isInteger(v) && v >= 0;
  if (![s.holdersBps, s.buybackBps, s.marketingBps, s.creatorBps].every(int) || s.holdersBps + s.buybackBps + s.marketingBps + s.creatorBps !== HARD.splitTotal) return "Split: the four parts must add up to 100%";
  if (s.creatorBps + s.marketingBps > HARD.splitMaxCreatorMarketing) return "Split: creator and marketing together at most 70%";
  if (s.holdersBps + s.buybackBps < HARD.splitMinHoldersBuyback) return "Split: holder rewards and buyback together at least 30%";
  if (s.marketingBps > 0 && !hasWallet) return "Marketing wallet: needed for a marketing share";
  if (s.buybackBps > 0 && (poolFeeQ128 * 10_000n < BigInt(HARD.minBuybackPoolFeeBps) * Q128 || safeImpactSqrtBps(poolFeeQ128, 0, taxBps, s.buybackBps) <= 0)) return "Buyback needs a pool fee of at least 1% and a larger buyback share";
  return null;
}
