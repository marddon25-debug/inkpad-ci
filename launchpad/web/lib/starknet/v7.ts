// STARKPad v7 (cairo/starkpad/src/buyback_locker.cairo + token_v7.cairo): holder rewards + buyback-and-burn on
// every launch, early buy for $STARKPAD holders. NOT deployed: lib/starknet/v7.json is written by the owner's run
// of cairo/scripts/deploy-v7.mjs. The UI shows the split only with NEXT_PUBLIC_STARKPAD_BUYBACK=1 (default off).
import V7JSON from "./v7.json";

export type V7Config = { locker: string; lockerClass: string; tokenClass: string; earlySigner: string; minBps: number; maxBps: number; defaultBps?: number };
/** UI + server flag (default off). With it off, or the v7 addresses unset, everything behaves exactly as v6. */
export const BUYBACK_UI_ON = process.env.NEXT_PUBLIC_STARKPAD_BUYBACK === "1";

const nonZeroFelt = (v: unknown) => {
  try {
    return typeof v === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(v) && BigInt(v) > 0n;
  } catch {
    return false;
  }
};
/** v7 is active only when the flag is on AND v7.json names a non-zero locker, locker class and token class. Pure. */
export function v7Active(cfg: Partial<V7Config> | null | undefined, flag: boolean): V7Config | null {
  if (!flag || !cfg) return null;
  if (!nonZeroFelt(cfg.locker) || !nonZeroFelt(cfg.lockerClass) || !nonZeroFelt(cfg.tokenClass)) return null;
  return { locker: cfg.locker!, lockerClass: cfg.lockerClass!, tokenClass: cfg.tokenClass!, earlySigner: nonZeroFelt(cfg.earlySigner) ? cfg.earlySigner! : "", minBps: Number(cfg.minBps ?? 100), maxBps: Number(cfg.maxBps ?? 600), defaultBps: Number(cfg.defaultBps ?? 100) };
}
/** The active v7 config, or null (flag off / addresses unset): every caller then keeps v6 behaviour. */
export const V7: V7Config | null = v7Active(V7JSON as Partial<V7Config>, BUYBACK_UI_ON);
export const isV7Locker = (a: string | undefined | null) => {
  if (!a || !V7) return false;
  try { return BigInt(a) === BigInt(V7.locker); } catch { return false; }
};
export const isV7TokenClass = (c: string | undefined | null) => {
  if (!c || !V7) return false;
  try { return BigInt(c) === BigInt(V7.tokenClass); } catch { return false; }
};

/** Hard caps in StarkPadTokenV7 / the v7 locker (audit M-1): per launch <= 1% of supply, per wallet <= 0.5%, <= 600 s. */
export const EARLY_HARD_CAPS = { secs: 600, capBps: 100, walletBps: 50 } as const;
/** Early window every v7 launch gets when the early signer is configured: 2 min before the public window, each
 *  permit wallet up to 0.5% of supply, all early buys together up to 1% (the contract's hard caps). (The registry
 *  accepts exactly these or off.) */
export const EARLY_PRESET = { secs: 120, capBps: 100, walletBps: 50 } as const;
export type EarlyOptions = { secs: number; signer: string; capBps: number; walletBps: number };
export const earlyFor = (cfg: V7Config | null): EarlyOptions =>
  cfg?.earlySigner ? { secs: EARLY_PRESET.secs, signer: cfg.earlySigner, capBps: EARLY_PRESET.capBps, walletBps: EARLY_PRESET.walletBps } : { secs: 0, signer: "0x0", capBps: 0, walletBps: 0 };

/** The buyback share for a launch (bps of the base): the default, but never past 100% with the holders' share, and
 *  0 when the pool fee is under the contract's 1% floor for buybacks. */
export function buybackBpsFor(holdersBps: number, poolFeeBps: number, asked?: number): number {
  if (poolFeeBps < 100) return 0;
  const want = asked === undefined || !Number.isFinite(asked) ? DEFAULT_SPLIT.buybackBps : Math.round(asked);
  return Math.max(0, Math.min(want, 10000 - holdersBps));
}

/** $STARKPAD (Starknet mainnet; starkpad-token-kit/token-facts.md). */
export const STARKPAD_TOKEN = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
export const STARKPAD_SUPPLY_RAW = 1_000_000_000n * 10n ** 18n;
/** Early buy needs >= 0.1% of $STARKPAD's supply (1,000,000 STARKPAD), at the snapshot AND now. */
export const EARLY_MIN_HOLD_RAW = STARKPAD_SUPPLY_RAW / 1000n;

/** Default split of the BASE fee (bps of the base, after the platform fee and any creator tax). */
export const DEFAULT_SPLIT = { holdersBps: 3000, buybackBps: 3000 } as const;
/** Buyback guards (constants in the contract). */
export const BUYBACK_GUARDS = { minIntervalSec: 900, bandPricePct: 5.06, maxImpactPricePct: 0.98, minPoolFeeBps: 100, obsGapSec: 60 } as const;
/** H-3 (contract safe_impact_sqrt_bps): the most one buyback moves the sqrt price, in bps: 3/8 of the fee no sandwicher
 *  gets back (base x buyback share; the platform fee is recoverable by the platform recipient, audit 2026-12-07 D-2),
 *  capped at 49. Price impact ~ 2x. */
export function safeImpactSqrtBps(poolFeeBps: number, platformBps: number, taxBps: number, buybackBps: number): number {
  const base = poolFeeBps - platformBps - taxBps;
  if (base <= 0) return 0;
  return Math.min(49, Math.floor((base * buybackBps * 3) / 8 / 10000));
}

/** The base fee split into holders / buyback / creator, in bps of the whole trade. */
export function splitBps(baseBps: number, holdersBps: number, buybackBps: number) {
  const h = Math.floor((baseBps * holdersBps) / 10000), b = Math.floor((baseBps * buybackBps) / 10000);
  return { holders: h, buyback: b, creator: baseBps - h - b };
}

/** "Run buyback" button state (pure): the call is collect + buyback(id), so it can run when quote is already kept for the
 *  buyback OR the pool holds quote fees to collect, and MIN_INTERVAL has passed since the last run (the contract refuses
 *  'nothing' / 'too soon' otherwise). `wait` = seconds until the next allowed run (0 = now). */
export function buybackButton(b: { pending: string; nextAt: number } | null | undefined, poolQuoteFees: string | bigint, now: number) {
  if (!b) return { show: false, ready: false, wait: 0, reason: "" };
  const wait = Math.max(0, b.nextAt - now);
  const has = BigInt(b.pending || "0") > 0n || BigInt(poolQuoteFees || 0) > 0n;
  return { show: true, ready: wait === 0 && has, wait, reason: wait > 0 ? "too soon" : has ? "" : "nothing to buy back yet" };
}
/** m:ss / h:mm:ss for the wait. */
export const fmtWait = (s: number) => {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(x).padStart(2, "0")}` : `${m}:${String(x).padStart(2, "0")}`;
};

/** Whether the keeper should send buyback(id) for a v7 launch (pure; snap12 audit L2): only when the kept quote is
 *  worth at least `minUsd` (the keeper's $100 rule, as for collects) and the 15-minute interval has passed. Never on
 *  dust: an out-of-band buyback spends nothing but still costs the keeper gas. */
export function keeperBuybackDue(b: { pending: string; nextAt: number } | null | undefined, quoteUsd: number, quoteDecimals: number, now: number, minUsd: number): boolean {
  if (!b || !(quoteUsd > 0)) return false;
  let pending = 0n;
  try { pending = BigInt(b.pending || "0"); } catch { return false; }
  if (pending <= 0n || now < b.nextAt) return false;
  return (Number(pending) / 10 ** quoteDecimals) * quoteUsd >= minUsd;
}

/** What a landed "Run buyback" did (pure; snap12 audit L4): buyback() succeeds WITHOUT buying when the price is outside
 *  the band (BuybackArmed) or nothing was kept; only a real buy moves last_at / total_spent. "unknown" = no fresh read. */
export function buybackOutcome(before: { lastAt: number; totalSpent: string }, after: { lastAt: number; totalSpent: string } | null | undefined): "bought" | "nothing" | "unknown" {
  if (!after) return "unknown";
  let spentUp = false;
  try { spentUp = BigInt(after.totalSpent || "0") > BigInt(before.totalSpent || "0"); } catch { /* */ }
  return spentUp || after.lastAt > before.lastAt ? "bought" : "nothing";
}
