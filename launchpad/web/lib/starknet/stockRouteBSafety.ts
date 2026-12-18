// STARKPad stock route B, the safety layer's PURE rules ("stage 0", launchpad/docs/audit/STOCKS_AUDIT_*.md): validator
// freshness (Starknet audit H1), region and staged access (web audit M8), the price sanity band and US market hours (web
// audit M7). No network, no store, no env: the server half is lib/server/starknet/stockRouteBGuard.ts. Tested in
// scripts/stock-route-b-safety.test.mjs.
import { encodePacked, getAddress, keccak256, recoverMessageAddress, type Address } from "viem";
import type { SignedCheckpoint } from "../multichain/starknetRelay";

// ───────────────────────────── validator freshness (Starknet audit H1) ─────────────────────────────
//
// The S- mint on Starknet needs 3 signatures of the 4 PINNED Robinhood validators, for ever (the module has no setter).
// A message they never sign locks its value in the collateral router with no way back, so the keeper must not dispatch
// one while that set looks stalled or rotated. A validator publishes one signed checkpoint per merkle index, so:
//   FRESH = the validator's own signature (recovered, not a counter it publishes) exists for index R, where
//   R = max(count - 1 - FRESH_LAG_MAX, settled - 1), count = the origin merkle tree's leaf count now and settled = the
//   largest count this process first saw at least FRESH_SIGN_GRACE_MS ago.
// In words: it has signed every message older than 3 minutes and is never more than 2 messages behind the head.
// The lane is fresh when at least `need` validators are (3 of 4 Robinhood -> Starknet, 2 of 3 Starknet -> Robinhood).
// What this cannot see: a set that stopped signing while no message at all was dispatched since. The first FRESH_LAG_MAX
// + 1 messages after such a silent stop are still sent before the rule trips (bounded by the per-order caps).

export type LaneId = "rhsn" | "snrh";
/** A validator may be this many indexes behind the tree's head (messages still inside the signing delay). */
export const FRESH_LAG_MAX = 2;
/** A message older than this must be signed. Audit round 2 M-4: 90 s (was 3 minutes), and once this process has a
 *  count that old the age rule alone decides (unrelated bursts at the head can't hold the lane shut); the lag rule
 *  (2 behind the head) is only the fallback before that. Signing latency was not measured live: a slower set only
 *  holds (fail closed). */
export const FRESH_SIGN_GRACE_MS = 90_000;
/** Signatures needed per lane (SnRhIsm's threshold; Robinhood's default ISM for Starknet-origin messages). */
export const FRESH_NEED: Record<LaneId, number> = { rhsn: 3, snrh: 2 };
export const LANE_NAME: Record<LaneId, string> = { rhsn: "to-Starknet", snrh: "from-Starknet" };
/** Starknet mainnet's merkle tree hook (the mailbox's required hook; `count` read 2026-12-11). */
export const SN_MERKLE_HOOK = "0x03ef761dcfda2295d2f5e7b698df51d380162cbe1cfa5b1f48fba963808f51f1";

/** The index every fresh validator must have signed; null = the tree is empty (nothing proves the set alive). */
export function requiredIndex(count: number, settled: number | null, atLeast?: number | null): number | null {
  if (!Number.isSafeInteger(count) || count <= 0) return null;
  const byLag = count - 1 - FRESH_LAG_MAX, byAge = settled !== null && settled > 0 ? Math.min(settled, count) - 1 : -1;
  // audit round 2 M-4: the age rule once there is history; else the lag rule. `atLeast`: our own previous message
  // (one outstanding at a time): it must be signed too
  const base = byAge >= 0 ? byAge : Math.max(0, byLag);
  return atLeast !== undefined && atLeast !== null && atLeast > base ? atLeast : base;
}

/** Who signed `c`, if it is a checkpoint of `e.domain`'s merkle hook `e.hook` at exactly `e.index`; else null. The
 *  signature is over the checkpoint's own root and message id (Hyperlane's checkpoint digest), so a published file
 *  can't claim a signature its key never made. */
export async function checkpointSignedBy(c: SignedCheckpoint | null | undefined, e: { domain: number; hook: string; index: number }): Promise<Address | null> {
  try {
    const cp = c?.value?.checkpoint;
    if (!c || !cp || cp.mailbox_domain !== e.domain || cp.index !== e.index || BigInt(cp.merkle_tree_hook_address) !== BigInt(e.hook)) return null;
    const domainHash = keccak256(encodePacked(["uint32", "bytes32", "string"], [cp.mailbox_domain, cp.merkle_tree_hook_address, "HYPERLANE"]));
    const digest = keccak256(encodePacked(["bytes32", "bytes32", "uint32", "bytes32"], [domainHash, cp.root, cp.index, c.value.message_id]));
    return getAddress(await recoverMessageAddress({ message: { raw: digest }, signature: c.serialized_signature }));
  } catch {
    return null;
  }
}

/** One lane as the keeper, the API and the page see it. `ok` false = HOLD. `reason`: why (absent when fresh). */
export interface LaneView {
  lane: LaneId; ok: boolean; signed: number | null; of: number; need: number; required: number | null; count: number | null; at: number;
  reason?: "read" | "stale" | "empty";
}
export function laneVerdict(p: { lane: LaneId; count: number; required: number | null; signed: readonly boolean[]; at: number }): LaneView {
  const need = FRESH_NEED[p.lane], n = p.signed.filter(Boolean).length;
  const base = { lane: p.lane, signed: n, of: p.signed.length, need, required: p.required, count: p.count, at: p.at };
  if (p.required === null) return { ...base, ok: false, reason: "empty" };
  return n >= need ? { ...base, ok: true } : { ...base, ok: false, reason: "stale" };
}
/** A lane nobody could read: held (fail closed). */
export const laneUnread = (lane: LaneId, of: number, at: number): LaneView => ({ lane, ok: false, signed: null, of, need: FRESH_NEED[lane], required: null, count: null, at, reason: "read" });

/** The status line the page shows: "-" when unknown, plain words when held. */
export function laneText(v: LaneView | null | undefined): string {
  if (!v) return "-";
  if (v.ok) return `Signing: ${v.signed} of ${v.of} validators are up to date.`;
  if (v.reason === "read") return `Held: STARKPad couldn't read the ${LANE_NAME[v.lane]} validators, so nothing is sent that way until it can.`;
  if (v.reason === "empty") return `Held: no ${LANE_NAME[v.lane]} message exists yet to check the validators against.`;
  return `Held: only ${v.signed} of ${v.of} ${LANE_NAME[v.lane]} validators have signed the latest messages (${v.need} are needed). Nothing is sent that way until they catch up.`;
}
/** The keeper's note on an order it holds for a lane. */
export const laneHoldNote = (v: LaneView) =>
  `${laneText(v)} Your order waits where it is; a rescue stays open to you.`;
/** A status older than this is not trusted (the API then reads the lane itself, or holds). */
export const LANE_STATUS_MAX_AGE_MS = 30_000;

// ───────────────────────────── region (web audit M8) ─────────────────────────────

/** THE list for the owner and counsel to edit: ISO 3166-1 alpha-2 codes that may not use route B.
 *  United States and its territories (the issuer bars US persons), then the comprehensively sanctioned jurisdictions.
 *  Cloudflare reports the Crimea, Donetsk and Luhansk regions as UA: a country header can't tell them apart, so they
 *  are NOT covered here (a region-level rule belongs in Cloudflare's firewall). XX = Cloudflare couldn't tell,
 *  T1 = Tor: both refused. */
export const REGION_BLOCKLIST: readonly string[] = [
  "US", "PR", "GU", "VI", "AS", "MP", "UM",
  "CU", "IR", "KP", "SY",
  "XX", "T1",
];
export const REGION_BLOCKED_TEXT = "Stock tokens on STARKPad aren't available in your country or region.";
export const REGION_UNKNOWN_TEXT = "STARKPad couldn't tell which country you are connecting from, so stock trading is closed for this connection.";
export interface RegionVerdict { ok: boolean; country: string | null; reason?: string }
/** `country`: the trusted request header (null = absent). `local`: a development or localhost request, where the
 *  header doesn't exist: allowed. In production an absent header is refused (fail closed). */
export function regionVerdict(country: string | null | undefined, o: { local: boolean; blocklist?: readonly string[] }): RegionVerdict {
  const c = (country ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9]{2}$/.test(c)) return o.local ? { ok: true, country: null } : { ok: false, country: null, reason: REGION_UNKNOWN_TEXT };
  return (o.blocklist ?? REGION_BLOCKLIST).includes(c) ? { ok: false, country: c, reason: REGION_BLOCKED_TEXT } : { ok: true, country: c };
}

// ───────────────────────────── staged access (web audit M8, go sheet item 5) ─────────────────────────────

export type AccessStage = "owner" | "holders" | "public";
/** Anything but the three exact words is "owner" (the tightest): a typo never opens the route. */
export const parseStage = (raw: string | undefined | null): AccessStage => {
  const s = (raw ?? "").trim().toLowerCase();
  return s === "public" || s === "holders" ? s : "owner";
};
/** The S- stocks are PUBLIC only with the build flag NEXT_PUBLIC_STARKNET_STOCKS_B=1 AND STOCK_ROUTE_B_STAGE=public.
 *  Until then (go-live phase A: owner stage, flag off) nothing public names them: not the token list aggregators
 *  read, not GET /config. Callers pass process.env.NAME literally (Next inlines NEXT_PUBLIC_ values only so). */
export const stocksPublic = (flag: string | undefined | null, stage: string | undefined | null): boolean =>
  (flag ?? "").trim() === "1" && parseStage(stage) === "public";
/** Comma or space separated Starknet addresses; anything that isn't one is dropped. Keys: 0x + hex, no padding. */
export function parseAllowlist(raw: string | undefined | null): string[] {
  const out = new Set<string>();
  for (const p of (raw ?? "").split(/[\s,]+/)) {
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(p)) continue;
    const v = BigInt(p);
    if (v > 0n && v < 2n ** 251n) out.add("0x" + v.toString(16));
  }
  return [...out];
}
export const STAGE_OWNER_TEXT = "Stock trading on STARKPad is in private testing: only the owner's wallets can place orders for now.";
export const stageHoldersText = (tokens: string) => `Stock trading on STARKPad is open to $STARKPAD holders first: your wallet needs at least ${tokens} $STARKPAD.`;
export const STAGE_READ_TEXT = "STARKPad couldn't read your $STARKPAD balance: try again shortly.";
export interface StageVerdict { ok: boolean; stage: AccessStage; reason?: string }
/** `balance`: the wallet's raw $STARKPAD read on chain now (null = the read failed: refused). */
export function stageVerdict(p: { stage: AccessStage; account: string | null; allowlist: readonly string[]; balance?: bigint | null; thresholdRaw: bigint; thresholdLabel: string }): StageVerdict {
  if (p.stage === "public") return { ok: true, stage: p.stage };
  let key = "";
  try { key = p.account ? "0x" + BigInt(p.account).toString(16) : ""; } catch { key = ""; }
  if (key && p.allowlist.includes(key)) return { ok: true, stage: p.stage };
  if (p.stage === "owner") return { ok: false, stage: p.stage, reason: STAGE_OWNER_TEXT };
  if (!key) return { ok: false, stage: p.stage, reason: stageHoldersText(p.thresholdLabel) };
  if (p.balance === null || p.balance === undefined) return { ok: false, stage: p.stage, reason: STAGE_READ_TEXT };
  return p.balance >= p.thresholdRaw ? { ok: true, stage: p.stage } : { ok: false, stage: p.stage, reason: stageHoldersText(p.thresholdLabel) };
}

// ───────────────────────────── price sanity (web audit M7) ─────────────────────────────

/** The execution price may differ from the reference by at most this (bps), in regular US market hours. */
export const PRICE_BAND_BPS = 200;
/** The band when extended hours are allowed (the reference is then the last close or an extended-hours print). */
export const PRICE_BAND_CLOSED_BPS = 500;
/** 24/7 trading (owner 2026-12-15): with no live print (nights, weekends) the reference is the LAST print, so the band
 *  is wider and one order is capped: a real overnight move past the band stops that stock until prints return. */
export const PRICE_BAND_LAST_PRINT_BPS = 800;
export const LAST_PRINT_MAX_USD6 = 500_000_000n;
/** NYSE full-day closures and 13:00 early closes, by New York date. A year outside this table counts as CLOSED (the
 *  table must be extended, never guessed). Check it against NYSE's published calendar when extending. */
export const US_MARKET_HOLIDAYS: Readonly<Record<number, readonly string[]>> = {
  2026: ["01-01", "01-19", "02-16", "04-03", "05-25", "06-19", "07-03", "09-07", "11-26", "12-25"],
  2027: ["01-01", "01-18", "02-15", "03-26", "05-31", "06-18", "07-05", "09-06", "11-25", "12-24"],
  2028: ["01-17", "02-21", "04-14", "05-29", "06-19", "07-04", "09-04", "11-23", "12-25"],
};
export const US_MARKET_EARLY_CLOSE: Readonly<Record<number, readonly string[]>> = {
  2026: ["11-27", "12-24"],
  2027: ["11-26"],
  2028: ["07-03", "11-24"],
};
const NY = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
/** The regular US session (09:30 to 16:00 New York, Monday to Friday, less holidays; 13:00 on early-close days). */
export function usMarketOpen(nowMs: number): boolean {
  const p = Object.fromEntries(NY.formatToParts(new Date(nowMs)).map((x) => [x.type, x.value]));
  const year = Number(p.year), md = `${p.month}-${p.day}`, mins = Number(p.hour) * 60 + Number(p.minute);
  if (p.weekday === "Sat" || p.weekday === "Sun") return false;
  const hol = US_MARKET_HOLIDAYS[year];
  if (!hol || hol.includes(md)) return false;
  const close = (US_MARKET_EARLY_CLOSE[year] ?? []).includes(md) ? 13 * 60 : 16 * 60;
  return mins >= 9 * 60 + 30 && mins < close;
}

// 24/7 "like the tokenized asset itself" (owner 2026-12-15): the stock token trades around the clock on its own chain,
// so out of hours the reference is that on-chain price: the median of the keeper's own samples (one small quote every
// POOL_SAMPLE_EVERY_MS). A pushed pool differs from its own recent median; a real weekend move does not. The exchange's
// last print is only a wide circuit breaker.
export const POOL_SAMPLE_EVERY_MS = 300_000;
export const POOL_REF_WINDOW_MS = 45 * 60_000;
export const POOL_REF_NEWEST_MS = 12 * 60_000;
export const POOL_REF_MIN_SAMPLES = 3;
/** An order may fill at most this far (bps) from the pool's recent median: its own price impact plus the pool fee. */
export const POOL_REF_BAND_BPS = 250;
/** The pool's median may be at most this far (bps) from the exchange's last print. */
export const POOL_REF_BREAKER_BPS = 2000;
export interface PoolSample { at: number; px: number }
/** The pool's reference price at `now`: the median of the samples in the window; null when there are too few, the
 *  newest is old, or any is not a real price. Pure (tested). */
export function poolMedian(samples: readonly PoolSample[] | null | undefined, now: number): number | null {
  const ok = (samples ?? []).filter((s) => s && Number.isFinite(s.px) && s.px > 0 && Number.isFinite(s.at) && s.at <= now + 60_000 && now - s.at <= POOL_REF_WINDOW_MS);
  if (ok.length < POOL_REF_MIN_SAMPLES || now - Math.max(...ok.map((s) => s.at)) > POOL_REF_NEWEST_MS) return null;
  const v = ok.map((s) => s.px).sort((a, b) => a - b), m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}
/** The out-of-hours verdict against the pool's own reference. `lastUsd` is the exchange's last print per token (the
 *  breaker): unknown = refused. Pure (tested). */
export function poolVerdict(p: { usdg: bigint; tokens: bigint; decimals: number; poolRef: number; lastUsd: number | null }): PriceVerdict {
  const base = { execUsd: null as number | null, refUsd: p.poolRef, diffBps: null as number | null, marketOpen: false };
  if (p.lastUsd === null || !Number.isFinite(p.lastUsd) || p.lastUsd <= 0 || !Number.isFinite(p.poolRef) || p.poolRef <= 0) return { ...base, ok: false, note: "Checking the market price: retrying." };
  if (p.usdg <= 0n || p.tokens <= 0n) return { ...base, ok: false, note: "The route has no price to check." };
  if (Math.abs(Math.round((p.poolRef / p.lastUsd - 1) * 10_000)) > POOL_REF_BREAKER_BPS) {
    return { ...base, ok: false, note: `This stock's on-chain price (${usd(p.poolRef)}) is more than ${POOL_REF_BREAKER_BPS / 100}% from its last market price (${usd(p.lastUsd)}): STARKPad pauses it until the market reopens.` };
  }
  const execUsd = Number((p.usdg * 10n ** BigInt(p.decimals)) / p.tokens) / 1e6;
  const diffBps = Math.round((execUsd / p.poolRef - 1) * 10_000);
  const out = { execUsd, refUsd: p.poolRef, diffBps, marketOpen: false };
  if (!Number.isFinite(diffBps) || Math.abs(diffBps) > POOL_REF_BAND_BPS) {
    return { ...out, ok: false, note: `This order would fill more than ${POOL_REF_BAND_BPS / 100}% away from the stock's on-chain price (${usd(p.poolRef)}): try a smaller amount.` };
  }
  return { ...out, ok: true };
}

export interface PriceVerdict { ok: boolean; note?: string; execUsd: number | null; refUsd: number | null; diffBps: number | null; marketOpen: boolean }
const usd = (v: number) => `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** The trade's own price (USDG per whole token, from the route's amounts) against the reference price of one whole
 *  token. Refused: no reference (unknown is never "fine"), the market closed without the extended-hours flag, or the
 *  price outside the band, on either side (a pool moved either way is a pool someone moved). */
export function priceVerdict(p: { usdg: bigint; tokens: bigint; decimals: number; refUsd: number | null; marketOpen: boolean; extendedHours: boolean; bandBps?: number; closedBandBps?: number; lastPrint?: boolean }): PriceVerdict {
  const base = { execUsd: null as number | null, refUsd: p.refUsd, diffBps: null as number | null, marketOpen: p.marketOpen };
  if (!p.marketOpen && !p.extendedHours) return { ...base, ok: false, note: "The US stock market is closed: STARKPad fills stock orders in market hours only (09:30 to 16:00 New York time, Monday to Friday)." };
  if (p.refUsd === null || !Number.isFinite(p.refUsd) || p.refUsd <= 0) return { ...base, ok: false, note: "Checking the market price: retrying." };
  if (p.usdg <= 0n || p.tokens <= 0n) return { ...base, ok: false, note: "The route has no price to check." };
  // USDG (6 dp) per whole token, in micro-dollars, in bigint; the ratio to the reference in floating point (bps only)
  const execMicro = (p.usdg * 10n ** BigInt(p.decimals)) / p.tokens;
  const execUsd = Number(execMicro) / 1e6;
  const diffBps = Math.round((execUsd / p.refUsd - 1) * 10_000);
  const band = p.lastPrint ? PRICE_BAND_LAST_PRINT_BPS : p.marketOpen ? (p.bandBps ?? PRICE_BAND_BPS) : (p.closedBandBps ?? PRICE_BAND_CLOSED_BPS);
  const out = { execUsd, refUsd: p.refUsd, diffBps, marketOpen: p.marketOpen };
  if (p.lastPrint && p.usdg > LAST_PRINT_MAX_USD6) return { ...out, ok: false, note: `The US market is closed: orders are up to $${Number(LAST_PRINT_MAX_USD6 / 1_000_000n)} each until it reopens.` };
  if (!Number.isFinite(diffBps) || Math.abs(diffBps) > band) {
    return { ...out, ok: false, note: `The pool's price (${usd(execUsd)}) is more than ${band / 100}% away from the market price (${usd(p.refUsd)}): STARKPad doesn't trade at it.` };
  }
  return { ...out, ok: true };
}
