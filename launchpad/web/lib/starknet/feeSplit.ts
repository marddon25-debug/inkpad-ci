// STARKPad v7 per-launch fee split (client-safe: no server imports, no env, no JSON). The creator picks how the
// launch's BASE fee (after the platform fee and any creator tax) is split into four buckets, in bps summing to 10000.
// The same rules are enforced on-chain by cairo/starkpad/src/buyback_locker.cairo (SPLIT_* constants) and server-side
// by lib/server/starknet/launch.ts; the split is fixed forever once the launch lands (no setter, owner included).

export type FeeSplit = {
  /** Dividends streamed to holders. */
  holdersBps: number;
  /** Buyback-and-burn (also gets the rounding dust on-chain). */
  buybackBps: number;
  /** Paid to `marketingWallet`. */
  marketingBps: number;
  /** Paid to the creator. */
  creatorBps: number;
  /** Starknet address (0x felt). Required non-zero when marketingBps > 0; must be zero / empty when marketingBps = 0. */
  marketingWallet: string;
};

/** Caps (mirrors the contract): creator + marketing <= 70% of the base, holders + buyback >= 30%. */
export const SPLIT_CAPS = {
  totalBps: 10000,
  maxCreatorPlusMarketingBps: 7000,
  minHoldersPlusBuybackBps: 3000,
} as const;

export const ZERO_WALLET = "0x0";

export type SplitPreset = { id: string; label: string; split: Omit<FeeSplit, "marketingWallet"> };
/** UI presets (holders / buyback / marketing / creator). Growth needs a marketing wallet. */
export const PRESETS: readonly SplitPreset[] = [
  { id: "balanced", label: "Balanced", split: { holdersBps: 3000, buybackBps: 3000, marketingBps: 0, creatorBps: 4000 } },
  { id: "community", label: "Community", split: { holdersBps: 5000, buybackBps: 3000, marketingBps: 0, creatorBps: 2000 } },
  { id: "burn", label: "Burn", split: { holdersBps: 2000, buybackBps: 6000, marketingBps: 0, creatorBps: 2000 } },
  { id: "growth", label: "Growth", split: { holdersBps: 2500, buybackBps: 2500, marketingBps: 2000, creatorBps: 3000 } },
] as const;

/** The v7 default (what a launch gets when no split is given): Balanced 30/30/0/40. */
export const DEFAULT_FEE_SPLIT: FeeSplit = { ...PRESETS[0].split, marketingWallet: ZERO_WALLET };

const FELT_MAX = (1n << 251n) + 17n * (1n << 192n); // Starknet prime P; felts are < P
function feltOf(v: unknown): bigint | null {
  if (v === undefined || v === null || v === "") return 0n;
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(v.trim())) return null;
  const n = BigInt(v.trim());
  return n < FELT_MAX ? n : null;
}

export type SplitCheck = { ok: true; split: FeeSplit; errors: [] } | { ok: false; split: null; errors: string[] };

/** The contract's buyback floor: a launch with a buyback share needs a pool fee of at least 1%. */
export const MIN_BUYBACK_POOL_FEE_BPS = 100;

/** Validate a split exactly as the contract does. Returns the normalized split (marketingWallet as 0x-hex, "0x0" when
 *  marketing is 0) or every error found. Optional extra checks (both also enforced on chain):
 *  - `forbiddenWallets`: addresses the marketing wallet must not be (the server passes the token, quote, locker and
 *    the protocol addresses: Ekubo core / positions / router, AVNU, vault, 0xdead);
 *  - `pool`: the launch's pool fee and creator tax (bps of every trade): a buyback share needs a pool fee >= 1% and a
 *    buyback big enough to move the price at all (contract safe_impact_sqrt_bps > 0 with the platform fee at 0). */
export function validateSplit(
  input: Partial<FeeSplit> | null | undefined,
  opts: { forbiddenWallets?: string[]; pool?: { poolFeeBps: number; taxBps: number } } = {},
): SplitCheck {
  const errors: string[] = [];
  if (!input || typeof input !== "object") return { ok: false, split: null, errors: ["split missing"] };
  const keys = ["holdersBps", "buybackBps", "marketingBps", "creatorBps"] as const;
  const v: Record<(typeof keys)[number], number> = { holdersBps: 0, buybackBps: 0, marketingBps: 0, creatorBps: 0 };
  for (const k of keys) {
    const x = input[k];
    if (typeof x !== "number" || !Number.isInteger(x) || x < 0 || x > SPLIT_CAPS.totalBps) errors.push(`${k} must be an integer 0..${SPLIT_CAPS.totalBps}`);
    else v[k] = x;
  }
  if (errors.length) return { ok: false, split: null, errors };
  const sum = v.holdersBps + v.buybackBps + v.marketingBps + v.creatorBps;
  if (sum !== SPLIT_CAPS.totalBps) errors.push(`buckets must sum to ${SPLIT_CAPS.totalBps} bps (got ${sum})`);
  if (v.creatorBps + v.marketingBps > SPLIT_CAPS.maxCreatorPlusMarketingBps) errors.push(`creator + marketing must be at most ${SPLIT_CAPS.maxCreatorPlusMarketingBps / 100}%`);
  if (v.holdersBps + v.buybackBps < SPLIT_CAPS.minHoldersPlusBuybackBps) errors.push(`holders + buyback must be at least ${SPLIT_CAPS.minHoldersPlusBuybackBps / 100}%`);
  const w = feltOf(input.marketingWallet);
  let wallet = ZERO_WALLET;
  if (w === null) errors.push("marketingWallet is not a valid Starknet address");
  else if (v.marketingBps > 0) {
    if (w === 0n) errors.push("marketing > 0 needs a marketing wallet");
    else {
      wallet = "0x" + w.toString(16);
      for (const f of opts.forbiddenWallets ?? []) {
        const fb = feltOf(f);
        if (fb && fb === w) errors.push("marketing wallet cannot be the token, pool or locker");
      }
    }
  } else if (w !== 0n) errors.push("marketing wallet must be empty when marketing is 0");
  if (opts.pool && v.buybackBps > 0) {
    const { poolFeeBps, taxBps } = opts.pool;
    if (poolFeeBps < MIN_BUYBACK_POOL_FEE_BPS) errors.push("buyback needs a pool fee of at least 1% (set buyback to 0, or pick the 1% tier)");
    // contract: floor((pool - tax) * buyback * 3 / 8 / 10000) > 0 (H-3; platform fee counted as 0, it can be lowered)
    else if (Math.floor(((poolFeeBps - taxBps) * v.buybackBps * 3) / 8 / 10000) <= 0) errors.push("buyback share too small for this pool fee (raise it, or set it to 0)");
  }
  if (errors.length) return { ok: false, split: null, errors };
  return { ok: true, split: { ...v, marketingWallet: wallet }, errors: [] };
}

/** Split an amount of the base fee's QUOTE side the way the contract does: floor marketing / creator (and holders
 *  when there is a buyback); the rounding dust goes to the buyback, or to the holders when buyback is 0 (nothing
 *  could ever spend it). Token side on chain: marketing / creator floored, the rest burned. Pure; bigint in and out. */
export function splitAmount(amount: bigint, s: Pick<FeeSplit, "holdersBps" | "buybackBps" | "marketingBps" | "creatorBps">) {
  const t = BigInt(SPLIT_CAPS.totalBps);
  const marketing = (amount * BigInt(s.marketingBps)) / t;
  const creator = (amount * BigInt(s.creatorBps)) / t;
  if (s.buybackBps <= 0) return { holders: amount - marketing - creator, marketing, creator, buyback: 0n };
  const holders = (amount * BigInt(s.holdersBps)) / t;
  return { holders, marketing, creator, buyback: amount - holders - marketing - creator };
}
