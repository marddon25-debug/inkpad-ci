// $STARKPAD holder tier (2026-12-07): an account holding at least 0.1% of $STARKPAD's supply pays a
// lower app swap fee on STARKPad and gets the "Holder" badge and perks. Pure and dependency-free
// (the browser, the server and scripts/starknet-holder.test.mjs share it). The server half,
// lib/server/starknet/holder.ts, wires the balance read; the FEE IS ALWAYS DECIDED THERE.
//
// Rules pinned by the tests:
//   - threshold math in BigInt raw units (supply x 10^decimals), never floats; "at least" = >=;
//   - the discount goes only to the account that signs the transaction (the calls' sender);
//   - any failure (bad address, RPC error, junk balance) is "not a holder": the normal fee.

/** $STARKPAD on Starknet mainnet (starkpad-token-kit/token-facts.md, read on chain 2026-12-06). */
export const STARKPAD_TOKEN = "0x39db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
export const STARKPAD_DECIMALS = 18;
/** Total supply in whole tokens (on-chain total_supply() = 0x33b2e3c9fd0803ce8000000 raw). */
export const STARKPAD_SUPPLY_TOKENS = "1000000000";
/** Holder threshold, bps of supply: 10 = 0.1%. */
export const HOLDER_MIN_BPS_DEFAULT = 10;
/** Holder discount on the app swap fee, % off: 50 (30 bps -> 15 bps). */
export const HOLDER_DISCOUNT_PCT_DEFAULT = 50;
/** Balance cache per address (the brief: at most 60 s). */
export const HOLDER_CACHE_MS = 60_000;
/** Vetted early preview: holders see a vet mark this long before everyone else. */
export const HOLDER_PREVIEW_HOURS_DEFAULT = 24;

const FELT_MAX = 1n << 251n;

/** A Starknet address as one canonical felt string ("0x" + lowercase hex, no padding), or "" when
 *  it is not one (empty, zero, junk, out of range). Two spellings of one account compare equal. */
export function holderKey(a: unknown): string {
  if (typeof a !== "string" && typeof a !== "bigint") return "";
  try {
    const s = typeof a === "string" ? a.trim() : a;
    if (typeof s === "string" && !/^0x[0-9a-fA-F]{1,64}$/.test(s)) return "";
    const v = BigInt(s);
    return v > 0n && v < FELT_MAX ? "0x" + v.toString(16) : "";
  } catch {
    return "";
  }
}

/** A whole-token amount ("1000000000" or "1000.5") to raw units, BigInt only. null when malformed
 *  or when it has more fractional digits than the token has decimals. */
export function toRaw(amount: string, decimals: number): bigint | null {
  const s = String(amount ?? "").trim();
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 77) return null;
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return null;
  const frac = m[2] ?? "";
  if (frac.length > decimals) return null;
  return BigInt(m[1]) * 10n ** BigInt(decimals) + (frac ? BigInt(frac.padEnd(decimals, "0")) : 0n);
}

/** The raw supply: 1,000,000,000 x 10^18 = 10^27. */
export const STARKPAD_SUPPLY_RAW: bigint = toRaw(STARKPAD_SUPPLY_TOKENS, STARKPAD_DECIMALS)!;

/** The smallest raw balance that counts as a holder: ceil(supplyRaw x minBps / 10,000). Rounded UP,
 *  so "at least 0.1%" never admits a balance a wei short of it. */
export function holderThresholdRaw(supplyRaw: bigint = STARKPAD_SUPPLY_RAW, minBps: number = HOLDER_MIN_BPS_DEFAULT): bigint {
  if (typeof supplyRaw !== "bigint" || supplyRaw <= 0n) throw new Error("holder threshold: supply must be a positive raw amount");
  if (!Number.isInteger(minBps) || minBps <= 0 || minBps > 10_000) throw new Error("holder threshold: bps must be 1-10000");
  const n = supplyRaw * BigInt(minBps);
  return (n + 9_999n) / 10_000n;
}

/** Holder iff balance >= threshold. Anything that isn't a non-negative bigint is not a holder. */
export function meetsThreshold(balanceRaw: unknown, thresholdRaw: bigint = holderThresholdRaw()): boolean {
  return typeof balanceRaw === "bigint" && balanceRaw >= 0n && balanceRaw >= thresholdRaw;
}

const intEnv = (raw: string | undefined, min: number, max: number, dflt: number) => {
  const s = (raw ?? "").trim();
  return /^\d{1,5}$/.test(s) ? Math.min(max, Math.max(min, Number(s))) : dflt;
};
/** STARKPAD_HOLDER_DISCOUNT_PCT: whole 0-100, default 50. */
export const holderDiscountPct = (raw: string | undefined) => intEnv(raw, 0, 100, HOLDER_DISCOUNT_PCT_DEFAULT);
/** STARKPAD_HOLDER_MIN_BPS: whole 1-10000 (bps of supply), default 10 (0.1%). */
export const holderMinBps = (raw: string | undefined) => intEnv(raw, 1, 10_000, HOLDER_MIN_BPS_DEFAULT);
/** STARKPAD_HOLDER_PREVIEW_HOURS: whole 0-720, default 24. */
export const holderPreviewHours = (raw: string | undefined) => intEnv(raw, 0, 720, HOLDER_PREVIEW_HOURS_DEFAULT);

/** The holder rate for a normal rate: floor(normal x (100 - pct) / 100). Never above the normal
 *  rate, never below 0; a normal rate of 0 (fee off) stays 0. */
export function holderRateBps(normalBps: number, discountPct: number = HOLDER_DISCOUNT_PCT_DEFAULT): number {
  if (!Number.isInteger(normalBps) || normalBps <= 0) return 0;
  const pct = Number.isInteger(discountPct) ? Math.min(100, Math.max(0, discountPct)) : 0;
  return Math.min(normalBps, Math.floor((normalBps * (100 - pct)) / 100));
}

/**
 * The sender binding. The discount is for the account that SIGNS the transaction: `sender` is the
 * account the server builds the calls for (the plan's taker / payer / creator: its nonce, its
 * approvals, its recipient). `holder` is an optional address the request claims the discount for
 * (a connected wallet the client names); when it is given it must BE the sender. Returns the one
 * address whose balance may decide the fee, or "" (no discount) on any mismatch.
 */
export function boundHolder(sender: unknown, holder?: unknown): string {
  const s = holderKey(sender);
  if (!s) return "";
  if (holder === undefined || holder === null || holder === "") return s;
  return holderKey(holder) === s ? s : "";
}

/** Balance reader: the raw $STARKPAD balance of an address at the latest block. May throw. */
export type BalanceReader = (address: string) => Promise<bigint>;

export interface HolderCheckerOpts {
  read: BalanceReader;
  thresholdRaw?: bigint;
  ttlMs?: number;
  now?: () => number;
  maxEntries?: number;
}

/** A cached holder check: each address's balance is read at most once per ttl (<= 60 s), one read
 *  in flight per address. A failed read is NOT cached and answers false (fail closed). */
export function createHolderChecker(o: HolderCheckerOpts) {
  const ttl = Math.min(HOLDER_CACHE_MS, Math.max(0, o.ttlMs ?? HOLDER_CACHE_MS));
  const now = o.now ?? Date.now;
  const max = o.maxEntries ?? 5_000;
  const threshold = o.thresholdRaw ?? holderThresholdRaw();
  const hits = new Map<string, { at: number; balance: bigint }>();
  const flight = new Map<string, Promise<bigint | null>>();

  async function balanceOf(address: unknown): Promise<bigint | null> {
    const k = holderKey(address);
    if (!k) return null;
    const h = hits.get(k);
    if (h && now() - h.at < ttl) return h.balance;
    let p = flight.get(k);
    if (!p) {
      p = (async () => {
        try {
          const b = await o.read(k);
          if (typeof b !== "bigint" || b < 0n) return null;
          hits.set(k, { at: now(), balance: b });
          if (hits.size > max) hits.delete(hits.keys().next().value!);
          return b;
        } catch {
          return null;
        } finally {
          flight.delete(k);
        }
      })();
      flight.set(k, p);
    }
    return p;
  }

  return {
    threshold,
    balanceOf,
    async isHolder(address: unknown): Promise<boolean> {
      const b = await balanceOf(address).catch(() => null);
      return b !== null && meetsThreshold(b, threshold);
    },
    clear: () => hits.clear(),
  };
}

/** The fee for one plan: the holder rate when the bound sender holds, else the normal rate. Any
 *  error is the normal rate. `holder` true only when the discount applied. */
export async function decideHolderFee(
  normalBps: number,
  sender: unknown,
  check: (address: string) => Promise<boolean>,
  opts: { holder?: unknown; discountPct?: number } = {},
): Promise<{ bps: number; normalBps: number; holder: boolean }> {
  const normal = Number.isInteger(normalBps) && normalBps > 0 ? normalBps : 0;
  const who = boundHolder(sender, opts.holder);
  if (!normal || !who) return { bps: normal, normalBps: normal, holder: false };
  let ok = false;
  try { ok = (await check(who)) === true; } catch { ok = false; }
  const rate = ok ? holderRateBps(normal, opts.discountPct) : normal;
  return { bps: rate, normalBps: normal, holder: ok && rate < normal };
}

/** Vetted early preview: a vet mark set at `at` (ms) is public after the preview window; a holder
 *  sees it at once. Unknown `at` is public (never hide an old mark for want of a date). */
export function vetVisible(at: unknown, holder: boolean, now: number, previewHours: number = HOLDER_PREVIEW_HOURS_DEFAULT): boolean {
  if (holder) return true;
  const t = Number(at);
  if (!Number.isFinite(t) || t <= 0) return true;
  return now - t >= previewHours * 3_600_000;
}
