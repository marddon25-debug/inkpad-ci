import "server-only";
// STARKPad stock route B, the safety layer's server half ("stage 0"; pure rules: lib/starknet/stockRouteBSafety.ts).
//   - validator freshness (Starknet audit H1): the live reader behind every keeper send that dispatches a Hyperlane
//     message, and behind new quotes and orders. Fail closed: a read error is a hold.
//   - region and staged access (web audit M8): the country Cloudflare saw, and the access stage read at run time.
//   - price sanity (web audit M7): the route's own price against the real-market price (lib/server/stockQuotes.ts,
//     CNBC, the feed the site's stock pages already use) times the token's on-chain uiMultiplier.
//   - the rows the keeper worker, the watchdog and the web process share: heartbeat, kill switch, order hold.
// Never imports lib/server/starknet/stockRouteB.ts (that module imports this one).
// Env (names only): STOCK_ROUTE_B_STAGE (owner | holders | public; default owner), STOCK_ROUTE_B_OWNER_ACCOUNTS (the
// owner stage's Starknet addresses, comma separated), STARKPAD_TEK_MIN_BPS (the holders bar, shared with TEK),
// STOCK_ROUTE_B_EXTENDED_HOURS=1 (fill outside the regular US session), STOCK_ROUTE_B_ROLE (keeper | web; audit round 2
// M-7: anything but the exact word "keeper", unset included, is "web": a process sends only when told it is the keeper).
import { parseAbi, type Address } from "viem";
import fs from "node:fs";
import path from "node:path";
import { kvRead, kvSave } from "../kv";
import { isCloudflareIp } from "../apiError";
import { freshStockQuotes, lastPrintUsable, lastStockPrints, printFresh, type TimedQuote } from "../stockQuotes";
import { snCall } from "./rpc";
import { rhClient } from "./stockRouteBRelay";
import type { SignedCheckpoint } from "../../multichain/starknetRelay";
import { STARKPAD_TOKEN } from "../../starknet/holder";
import { tekMinBps, tekThresholdRaw, wholeTokensLabel } from "../../starknet/tek";
import { RH_CHAIN_ID, RH_MERKLE_HOOK, RH_VALIDATORS, SN_DOMAIN, SN_VALIDATORS, checkpointUrl, type RouteBConfig } from "../../starknet/stockRouteB";
import {
  FRESH_SIGN_GRACE_MS, SN_MERKLE_HOOK, checkpointSignedBy, laneUnread, laneVerdict, parseAllowlist, parseStage, poolVerdict, priceVerdict, regionVerdict, requiredIndex,
  stageVerdict, usMarketOpen, type AccessStage, type LaneId, type LaneView, type PriceVerdict, type RegionVerdict, type StageVerdict,
} from "../../starknet/stockRouteBSafety";

// ───────────────────────────── validator freshness ─────────────────────────────

export interface FreshValidator { name: string; address: string; bucket: string | null }
/** What the reader reads (tests: a fake tree count and fake buckets). */
export interface FreshDeps {
  now(): number;
  /** The origin merkle tree's leaf count (Robinhood's MerkleTreeHook.count(), Starknet's merkle hook `count`). */
  count(lane: LaneId): Promise<number>;
  /** A validator's published checkpoint file, as the relays read it (null = not there). */
  checkpoint(url: string): Promise<SignedCheckpoint | null>;
  validators(lane: LaneId): readonly FreshValidator[];
}
/** One read answers every caller for this long (a keeper pass over many orders reads each lane once). */
export const FRESH_READ_TTL_MS = 3_000;
const LANE: Record<LaneId, { domain: number; hook: string }> = { rhsn: { domain: RH_CHAIN_ID, hook: RH_MERKLE_HOOK }, snrh: { domain: SN_DOMAIN, hook: SN_MERKLE_HOOK } };
const sameHex = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };

/** The freshness reader. It remembers when it first saw each tree count (the "older than 3 minutes" half of the rule)
 *  and every signature it already verified (a signed index stays signed). */
export function makeLaneReader(deps: FreshDeps) {
  const seen: Record<LaneId, { count: number; at: number }[]> = { rhsn: [], snrh: [] };
  const signed = new Set<string>();
  const last: Partial<Record<LaneId, { at: number; v: Promise<LaneView> }>> = {};
  const read = async (lane: LaneId, atLeast?: number | null): Promise<LaneView> => {
    const now = deps.now(), vals = deps.validators(lane);
    try {
      const count = await deps.count(lane);
      if (!Number.isSafeInteger(count) || count < 0) throw new Error("bad count");
      const s = seen[lane];
      if (!s.length || s[s.length - 1].count < count) s.push({ count, at: now });
      const old = s.filter((x) => now - x.at >= FRESH_SIGN_GRACE_MS);
      const settled = old.length ? old[old.length - 1].count : null;
      if (old.length > 1) s.splice(0, old.length - 1); // keep the newest settled entry and everything after it
      const req0 = requiredIndex(count, settled, atLeast);
      // audit round 2 M-4: our previous message isn't in the tree yet: nothing proves it will be signed (hold)
      const req = req0 !== null && req0 > count - 1 ? null : req0;
      if (req0 !== null && req === null) return { ...laneVerdict({ lane, count, required: req0, signed: vals.map(() => false), at: now }), ok: false, reason: "stale" as const };
      const got = req === null ? vals.map(() => false) : await Promise.all(vals.map(async (x) => {
        const key = `${lane}:${x.address.toLowerCase()}:${req}`;
        if (signed.has(key)) return true;
        if (!x.bucket) return false;
        const by = await checkpointSignedBy(await deps.checkpoint(checkpointUrl(x.bucket, req)).catch(() => null), { ...LANE[lane], index: req });
        const ok = !!by && sameHex(by, x.address);
        if (ok) { signed.add(key); if (signed.size > 5_000) signed.clear(); }
        return ok;
      }));
      return laneVerdict({ lane, count, required: req, signed: got, at: now });
    } catch {
      return laneUnread(lane, vals.length, now); // fail closed
    }
  };
  return {
    /** `fresh`: past the 3 s cache (audit round 2 M-4: every dispatching send); `atLeast`: an index that must be signed. */
    read(lane: LaneId, o: { fresh?: boolean; atLeast?: number | null } = {}): Promise<LaneView> {
      const now = deps.now(), hit = last[lane];
      if (o.fresh || (o.atLeast ?? null) !== null) return read(lane, o.atLeast);
      if (hit && now >= hit.at && now - hit.at < FRESH_READ_TTL_MS) return hit.v;
      const v = read(lane);
      last[lane] = { at: now, v };
      return v;
    },
  };
}
export type LaneReader = ReturnType<typeof makeLaneReader>;

const merkleAbi = parseAbi(["function count() view returns (uint32)"]);
/** The pinned sets: Robinhood -> Starknet is the config's SnRhIsm validators (their announced buckets from
 *  RH_VALIDATORS; one with no known bucket counts as unsigned); Starknet -> Robinhood is SN_VALIDATORS. */
export function liveFreshDeps(c: Pick<RouteBConfig, "snIsmValidators">): FreshDeps {
  const rh: FreshValidator[] = c.snIsmValidators.map((a) => {
    const v = RH_VALIDATORS.find((x) => sameHex(x.address, a));
    return { name: v?.name ?? "-", address: a, bucket: v?.bucket ?? null };
  });
  return {
    now: () => Date.now(),
    count: async (lane) => lane === "rhsn"
      ? Number(await rhClient().readContract({ address: RH_MERKLE_HOOK, abi: merkleAbi, functionName: "count" }))
      : Number(BigInt((await snCall(SN_MERKLE_HOOK, "count"))[0])),
    checkpoint: (url) => readCheckpoint(url, {
      get: (u, ms) => fetch(u, { cache: "no-store", signal: AbortSignal.timeout(ms) }),
      now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    }),
    validators: (lane) => (lane === "rhsn" ? rh : SN_VALIDATORS),
  };
}
/** One validator store read. Measured 2026-12-15: from this host the stores' names sometimes fail to resolve, and each
 *  failed read counted as "not signed" and paused orders. Only a read that FAILED (no answer, 429, 5xx) is tried again,
 *  inside the same 3 s the single read had; a store that answers (200, or 403/404 = not signed) is final at once, and
 *  after the tries it is null as before (unsigned: fail closed). The freshness rule itself is untouched. */
export const CHECKPOINT_TRIES = 3, CHECKPOINT_BUDGET_MS = 3_000;
export interface CheckpointGet { get(url: string, timeoutMs: number): Promise<{ status: number; json(): Promise<unknown> }>; now(): number; sleep(ms: number): Promise<void> }
export async function readCheckpoint(url: string, d: CheckpointGet): Promise<SignedCheckpoint | null> {
  const t0 = d.now();
  for (let i = 0; i < CHECKPOINT_TRIES; i++) {
    const left = CHECKPOINT_BUDGET_MS - (d.now() - t0);
    if (left <= 0) break;
    try {
      const r = await d.get(url, left);
      if (r.status === 200) return ((await r.json().catch(() => null)) as SignedCheckpoint | null);
      if (r.status !== 429 && r.status < 500) return null; // the store answered: not signed
    } catch { /* no answer: try again */ }
    if (i < CHECKPOINT_TRIES - 1) await d.sleep(150 * (i + 1));
  }
  return null;
}
let liveReader: { key: string; r: LaneReader } | null = null;
/** This process's reader for the deployed route (one per config). */
export function laneReader(c: Pick<RouteBConfig, "snIsmValidators">): LaneReader {
  const key = c.snIsmValidators.join(",").toLowerCase();
  if (!liveReader || liveReader.key !== key) liveReader = { key, r: makeLaneReader(liveFreshDeps(c)) };
  return liveReader.r;
}

// ───────────────────────────── region ─────────────────────────────

export interface HeadersLike { get(name: string): string | null }
/** CF-IPCountry, trusted the way callerIp trusts Cloudflare's headers: the self-host is reachable only through
 *  Cloudflare; on Fly the header counts only when the hop Fly saw is a Cloudflare edge. null = none to trust. */
export function requestCountry(h: HeadersLike): string | null {
  const c = h.get("cf-ipcountry")?.trim().toUpperCase();
  if (!c) return null;
  // audit round 2 M-12: a request through Cloudflare always carries CF-Ray and CF-Connecting-IP with the country; a
  // country header alone was typed by the client (the self-host trusted it). Residual: a client can type all three if
  // it reaches the origin directly, so the origin must be reachable only through Cloudflare, and the country list is
  // also a Cloudflare rule (docs/audit/STOCKS_AUDIT_ROUND2.md, round 2 fix status)
  if (!h.get("cf-ray")?.trim() || !h.get("cf-connecting-ip")?.trim()) return null;
  if (process.env.FLY_APP_NAME) {
    const fly = h.get("fly-client-ip")?.trim();
    if (!fly || !isCloudflareIp(fly)) return null;
  }
  return c;
}
/** A development process, or a request made on this machine past Cloudflare: no Cloudflare header of any kind (a
 *  request through Cloudflare always carries CF-Ray and CF-Connecting-IP, whatever the client sent), not on Fly, and
 *  the Host is localhost. Only then is a missing country allowed. */
export function requestIsLocal(h: HeadersLike): boolean {
  if (process.env.NODE_ENV !== "production") return true;
  if (process.env.FLY_APP_NAME || h.get("cf-ray") || h.get("cf-connecting-ip") || h.get("cf-ipcountry")) return false;
  const host = (h.get("host") ?? "").trim().toLowerCase().replace(/:\d+$/, "");
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}
export const requestRegion = (h: HeadersLike): RegionVerdict => regionVerdict(requestCountry(h), { local: requestIsLocal(h) });

// ───────────────────────────── staged access ─────────────────────────────

export const accessStage = (): AccessStage => parseStage(process.env.STOCK_ROUTE_B_STAGE);
const holdersBar = () => tekThresholdRaw(tekMinBps(process.env.STARKPAD_TEK_MIN_BPS));
export interface StageDeps { stage(): AccessStage; allowlist(): string[]; balance(account: string): Promise<bigint | null>; thresholdRaw(): bigint }
const liveStageDeps: StageDeps = {
  stage: accessStage,
  allowlist: () => parseAllowlist(process.env.STOCK_ROUTE_B_OWNER_ACCOUNTS),
  // read on chain at order time (block "latest"), not through the holder tier's 60 s cache
  balance: async (account) => {
    try {
      const r = await snCall(STARKPAD_TOKEN, "balance_of", [account], "latest");
      return Array.isArray(r) && r.length >= 1 ? BigInt(r[0]) + (BigInt(r[1] ?? "0x0") << 128n) : null;
    } catch { return null; }
  },
  thresholdRaw: holdersBar,
};
/** May `account` create orders at the current stage? The allowlist passes at every stage. */
export async function stageOf(account: string | null, deps: StageDeps = liveStageDeps): Promise<StageVerdict> {
  const stage = deps.stage(), allowlist = deps.allowlist(), thresholdRaw = deps.thresholdRaw();
  let key = "";
  try { key = account ? "0x" + BigInt(account).toString(16) : ""; } catch { key = ""; }
  const needRead = stage === "holders" && !!key && !allowlist.includes(key);
  return stageVerdict({ stage, account: key || null, allowlist, balance: needRead ? await deps.balance(key) : undefined, thresholdRaw, thresholdLabel: wholeTokensLabel(thresholdRaw) });
}
/** What the page and the API say about one caller: the region, the stage, and the first plain reason it is closed. */
export async function routeBAccess(h: HeadersLike, account: string | null, deps: StageDeps = liveStageDeps) {
  const region = requestRegion(h);
  const stage = region.ok ? await stageOf(account, deps) : { ok: false, stage: deps.stage() } as StageVerdict;
  return { ok: region.ok && stage.ok, region: region.ok, stage: stage.stage, reason: region.reason ?? stage.reason ?? null };
}
const refused = (m: string) => Object.assign(new Error(m), { status: 403, expose: true });
/** Throws the 403 with the plain reason. `ack`: the order must carry the not-a-US-person acknowledgement. */
export async function assertRouteBAccess(h: HeadersLike, account: string | null, o: { ack?: unknown; needAck?: boolean } = {}, deps: StageDeps = liveStageDeps): Promise<void> {
  const a = await routeBAccess(h, account, deps);
  if (!a.ok) throw refused(a.reason ?? "Stock trading isn't open to you on STARKPad.");
  if (o.needAck && o.ack !== true) throw refused("Confirm the notice first: these tokens are not offered to US persons or residents of restricted countries.");
}

// ───────────────────────────── price sanity ─────────────────────────────

export const extendedHours = () => process.env.STOCK_ROUTE_B_EXTENDED_HOURS === "1";
/** Owner 2026-12-15 "24/7": with no live print (nights, weekends) check against the last print (wider band, capped
 *  order). Implies extended hours. */
export const alwaysOpen = () => process.env.STOCK_ROUTE_B_ALWAYS_OPEN === "1";
/** What the page says about hours: "regular" | "extended" | "always". */
export const tradingHours = () => (alwaysOpen() ? "always" : extendedHours() ? "extended" : "regular");
export interface PriceDeps {
  now(): number;
  /** Real-market price per SHARE in USD by ticker (missing = unknown). A timed quote (the live feed) is used only
   *  while it is fresh by the feed's own time (audit round 2 M-2: a dead feed is unknown, never fresh). */
  prices(tickers: string[]): Promise<Map<string, number | TimedQuote>>;
  /** The token's uiMultiplier, 1e18 = one share per token (null = unreadable). */
  multiplier(token: Address): Promise<bigint | null>;
  extendedHours(): boolean;
  /** 24/7 mode (absent = off) and its reference: the feed's last print with its own time, whatever the hour. */
  alwaysOpen?(): boolean;
  lastPrints?(tickers: string[]): Promise<Map<string, TimedQuote>>;
}
const multAbi = parseAbi(["function uiMultiplier() view returns (uint256)"]);
const multCache = new Map<string, { at: number; v: bigint }>();
export const livePriceDeps: PriceDeps = {
  now: () => Date.now(),
  // audit round 2 M-2: the feed's own print time, max age STOCK_PRICE_MAX_AGE_MS; a failed fetch is unknown
  // 2026-12-14 live: one failed read (the quote feed or the chain) held a buy ~2 min; each read retries once
  prices: async (t) => {
    const m = await freshStockQuotes(t);
    return t.every((x) => m.has(x.toUpperCase())) ? m : freshStockQuotes(t, Date.now() + 10_001).then((r) => (r.size ? r : m), () => m);
  },
  multiplier: async (token) => {
    const k = token.toLowerCase(), hit = multCache.get(k);
    if (hit && Date.now() - hit.at < 600_000) return hit.v;
    const read = () => rhClient().readContract({ address: token, abi: multAbi, functionName: "uiMultiplier" });
    const v = await read().catch(() => read()).catch(() => null);
    if (v === null || v <= 0n) return null;
    multCache.set(k, { at: Date.now(), v });
    return v;
  },
  extendedHours,
  alwaysOpen,
  lastPrints: async (t) => {
    const m = await lastStockPrints(t);
    return t.every((x) => m.has(x.toUpperCase())) ? m : lastStockPrints(t, Date.now() + 60_001).then((r) => (r.size ? r : m), () => m);
  },
};
export const NO_OFF_HOURS_PRICE = "There is no recent market price for this stock while the US market is closed: it trades again when the market reopens.";
/** Is there a reference the price gate would use right now (the same choice priceGate makes)? Fetching it also warms
 *  the feed and multiplier caches, so a quote's own gate is then only arithmetic. false = quotes are being refused;
 *  null = the market is closed and STARKPad does not trade out of hours (refused by design, not a fault). */
export async function referenceReady(ticker: string, token: Address, deps: PriceDeps = livePriceDeps): Promise<boolean | null> {
  const always = deps.alwaysOpen?.() === true, marketOpen = usMarketOpen(deps.now()), ext = deps.extendedHours() || always;
  if (!marketOpen && !ext) return null;
  if ((await referenceUsd(ticker, token, deps).catch(() => null)) !== null) return true;
  if (!(always && !marketOpen && deps.lastPrints)) return false;
  const T = ticker.toUpperCase();
  const [q, mult] = await Promise.all([deps.lastPrints([T]).then((m) => m.get(T) ?? null, () => null), deps.multiplier(token).catch(() => null)]);
  return !!q && mult !== null && lastPrintUsable(q, deps.now()) && q.px > 0;
}
/** One whole token's reference price: the share price times the token's multiplier. null = unknown. */
export async function referenceUsd(ticker: string, token: Address, deps: PriceDeps = livePriceDeps): Promise<number | null> {
  const [q, mult] = await Promise.all([deps.prices([ticker.toUpperCase()]).then((m) => m.get(ticker.toUpperCase()) ?? null, () => null), deps.multiplier(token).catch(() => null)]);
  // a timed quote counts only while fresh at the gate's own clock (fail closed)
  const px = q === null ? null : typeof q === "number" ? q : printFresh(q, deps.now()) ? q.px : null;
  if (px === null || mult === null || !(px > 0)) return null;
  return px * (Number(mult) / 1e18);
}
/** The gate before a buy or a sale is sent (and at quote and confirm): `usdg` and `tokens` are the route's two
 *  amounts, whichever way the trade goes. Never throws: an unreadable feed is a refusal. */
export async function priceGate(p: { ticker: string; token: Address; decimals: number; usdg: bigint; tokens: bigint; /** the pool's own recent median, USD per token (24/7 mode, out of hours; absent = the last-print rule) */ poolRef?: number | null }, deps: PriceDeps = livePriceDeps): Promise<PriceVerdict> {
  const always = deps.alwaysOpen?.() === true;
  const marketOpen = usMarketOpen(deps.now()), ext = deps.extendedHours() || always;
  const refUsd = !marketOpen && !ext ? null : await referenceUsd(p.ticker, p.token, deps).catch(() => null);
  // 24/7: the market is closed and no live print exists (night, weekend): the last print, wider band, capped order
  if (always && !marketOpen && refUsd === null && deps.lastPrints) {
    const T = p.ticker.toUpperCase();
    const [q, mult] = await Promise.all([deps.lastPrints([T]).then((m) => m.get(T) ?? null, () => null), deps.multiplier(p.token).catch(() => null)]);
    const last = q && mult !== null && lastPrintUsable(q, deps.now()) && q.px > 0 ? q.px * (Number(mult) / 1e18) : null;
    // 2026-12-19: no usable last price out of hours is a plain refusal at once, not "retrying" (the page retried for
    // seconds and then showed nothing). Still a refusal: nothing is priced without a reference.
    if (last === null) return { ok: false, note: NO_OFF_HOURS_PRICE, execUsd: null, refUsd: null, diffBps: null, marketOpen };
    // the tokenized asset's own on-chain price, when the keeper has sampled it: the last print is only the breaker
    if (typeof p.poolRef === "number" && p.poolRef > 0) return poolVerdict({ usdg: p.usdg, tokens: p.tokens, decimals: p.decimals, poolRef: p.poolRef, lastUsd: last });
    return priceVerdict({ usdg: p.usdg, tokens: p.tokens, decimals: p.decimals, refUsd: last, marketOpen, extendedHours: true, lastPrint: true });
  }
  return priceVerdict({ usdg: p.usdg, tokens: p.tokens, decimals: p.decimals, refUsd, marketOpen, extendedHours: ext });
}

// ───────────────────────────── the shared rows: role, heartbeat, kill switch, hold ─────────────────────────────

export type RouteBRole = "keeper" | "web";
/** keeper = the worker (the only process that steps orders and holds the key); web = serves pages, never steps or
 *  sends, and needs the worker's heartbeat. Audit round 2 M-7: the default (unset, a typo, anything else) is web. */
export const routeBRole = (): RouteBRole => ((process.env.STOCK_ROUTE_B_ROLE ?? "").trim().toLowerCase() === "keeper" ? "keeper" : "web");
export const BEAT_KEY = "snb:keeper:beat", KILL_KEY = "snb:keeper:kill", HOLD_KEY = "snb:hold", WATCH_BEAT_KEY = "snb:watch:beat";
/** The web process treats the keeper as gone when its heartbeat is older than this. */
export const BEAT_STALE_MS = 15_000;
export interface KeeperBeat {
  at: number; by: string; pass: number; passMs: number | null; pending: number | null;
  /** Gas: the keeper's ETH on Robinhood Chain (wei) and the Starknet relayer's STRK (raw); null = unread. */
  ethWei: string | null; strkRaw: string | null;
  /** The two gas payers' addresses (public), so the watchdog can read their balances itself. */
  rhKeeper: string | null; snRelayer: string | null;
  lanes: { rhsn: LaneView | null; snrh: LaneView | null };
  /** The kill switch as the keeper last read it (null = off), and the back-off it is in (ms, 0 = none). */
  killed: string | null; backoffMs: number;
}
export interface KillRow { reason: string; at: number }
export interface HoldRow { reason: string; at: number; by: string }
/** The store rows as the app reads them; `read` false = the store didn't answer (callers fail closed). */
export const readBeat = () => kvRead<KeeperBeat | null>(BEAT_KEY, null);
export const readKill = () => kvRead<KillRow | null>(KILL_KEY, null);
export const readHold = () => kvRead<HoldRow | null>(HOLD_KEY, null);
export const writeBeat = (b: KeeperBeat) => kvSave(BEAT_KEY, b, 3_600);
export const setKill = (reason: string | null, now = Date.now()) => kvSave<KillRow | null>(KILL_KEY, reason ? { reason: reason.slice(0, 200), at: now } : null);
export const setHold = (reason: string | null, by: string, now = Date.now()) => kvSave<HoldRow | null>(HOLD_KEY, reason ? { reason: reason.slice(0, 300), at: now, by } : null);

/** The kill file's path (STOCK_ROUTE_B_KILL_FILE, else .data/stock-route-b.KILL). */
export const killFile = () => (process.env.STOCK_ROUTE_B_KILL_FILE || "").trim() || path.join(process.cwd(), ".data", "stock-route-b.KILL");
/** The three kill switches: the env flag, the kill file, the store row (snb:keeper:kill). A row the store can't read
 *  throws (callers treat a throw as killed: fail closed). */
export async function liveKilled(): Promise<string | null> {
  if (process.env.STOCK_ROUTE_B_KEEPER_KILL === "1") return "STOCK_ROUTE_B_KEEPER_KILL is set";
  if (fs.existsSync(killFile())) return "the kill file exists";
  const row = await readKill();
  if (!row.read) throw new Error("kill row unread");
  return row.v ? row.v.reason || "killed" : null;
}
/** Audit round 2 M-7: may this process send ANY transaction from a route B key right now? Only the keeper role, and
 *  only while every kill switch is off (read at the moment of the send; unreadable = no). null = yes, else why not.
 *  Used by every sender: the box actions, the relays' expectRelease / process on Robinhood and process on Starknet. */
export async function sendRefused(): Promise<string | null> {
  if (routeBRole() !== "keeper") return "this process is not the keeper (STOCK_ROUTE_B_ROLE is not keeper)";
  try { const k = await liveKilled(); return k ? `the keeper's kill switch is on (${k})` : null; } catch { return "the kill switch couldn't be read"; }
}


// ───────────────────────────── the watchdog's own silence (dead-man check) ─────────────────────────────
// The watchdog alarms on a stale keeper; nothing alarmed when the WATCHDOG itself stopped. The keeper worker (every
// pass) and the web process (a timer of its own, started with the first route B request) each read the watchdog's
// heartbeat row and alarm when it is older than WATCH_SILENT_MS. They share no code path with the watchdog's loop.

/** What the watchdog writes after every pass (stockRouteBWorker.ts runWatchdog). */
export interface WatchBeat { at: number; alarms: number; unread: number; paused: boolean; hold: string | null }
export const readWatchBeat = () => kvRead<WatchBeat | null>(WATCH_BEAT_KEY, null);
/** The watchdog passes once a minute: three missed passes = silent. */
export const WATCH_SILENT_MS = 180_000;
/** The same silence is alarmed again only after this long. */
export const WATCH_SILENT_REALARM_MS = 30 * 60_000;
export interface SilenceAlarm { key: string; level: "page" | "warn"; text: string }
/** Pure: is the watchdog silent? null = it wrote a heartbeat inside WATCH_SILENT_MS. An unreadable row is a warning
 *  (the store's problem, not proof of silence); no row at all, or an old one, pages. */
export function watchdogSilent(b: { v: Pick<WatchBeat, "at"> | null; read: boolean }, now: number): SilenceAlarm | null {
  if (!b.read) return { key: "watchdog:unread", level: "warn", text: "The watchdog's heartbeat couldn't be read from the store." };
  if (!b.v || !Number.isFinite(b.v.at)) return { key: "watchdog:none", level: "page", text: "The watchdog has never written a heartbeat: it isn't running. Nothing is checking backing, rescues or the config." };
  const age = now - b.v.at;
  if (age <= WATCH_SILENT_MS) return null;
  return { key: "watchdog:silent", level: "page", text: `The watchdog's last heartbeat is ${Math.round(age / 1000)} s old (over ${WATCH_SILENT_MS / 1000} s): it has stopped. Nothing is checking backing, rescues or the config.` };
}
export interface DeadManDeps { beat(): Promise<{ v: Pick<WatchBeat, "at"> | null; read: boolean }>; now(): number; notify(who: string, a: SilenceAlarm): Promise<void> }
/** Log, plus the optional webhook (STOCK_ROUTE_B_ALERT_URL, POST {text}; the URL is never logged). */
export async function notifySilence(who: string, a: SilenceAlarm): Promise<void> {
  console.log(`${new Date().toISOString().slice(0, 19)} [route-b ${who}] ${a.level.toUpperCase()} ${a.text}`);
  const url = (process.env.STOCK_ROUTE_B_ALERT_URL || "").trim();
  if (!/^https:\/\//.test(url)) return;
  await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: `[STARKPad stocks] ${a.level.toUpperCase()} (from the ${who}): ${a.text}` }), signal: AbortSignal.timeout(5_000) }).catch(() => {});
}
export const liveDeadManDeps: DeadManDeps = { beat: readWatchBeat, now: () => Date.now(), notify: notifySilence };
/** One dead-man check by `who` ("keeper" or "web"): alarms when the watchdog is silent, at most once per
 *  WATCH_SILENT_REALARM_MS per kind of silence in this process. `seen` is the caller's own memory (key -> last alarm).
 *  Never throws. Returns the alarm it found (sent or not), or null. */
export async function deadManCheck(who: string, seen: Map<string, number>, d: DeadManDeps = liveDeadManDeps): Promise<SilenceAlarm | null> {
  const now = d.now();
  const a = watchdogSilent(await d.beat().catch(() => ({ v: null, read: false })), now);
  if (!a) { seen.clear(); return null; }
  const last = seen.get(a.key);
  if (last === undefined || now - last >= WATCH_SILENT_REALARM_MS) {
    seen.set(a.key, now);
    await d.notify(who, a).catch(() => {});
  }
  return a;
}
/** The web process's own timer (started once, with the first route B request while the route is live; unref'd, so it
 *  never keeps the process up): one dead-man check a minute. A web-role process that IS the keeper needs none. */
export const WEB_DEADMAN_EVERY_MS = 60_000;
let webDeadMan: ReturnType<typeof setInterval> | null = null;
const webSeen = new Map<string, number>();
export function startWebDeadMan(d: DeadManDeps = liveDeadManDeps): boolean {
  if (webDeadMan) return false;
  webDeadMan = setInterval(() => { void deadManCheck("web", webSeen, d); }, WEB_DEADMAN_EVERY_MS);
  (webDeadMan as { unref?: () => void }).unref?.();
  void deadManCheck("web", webSeen, d);
  return true;
}
export const stopWebDeadMan = () => { if (webDeadMan) clearInterval(webDeadMan); webDeadMan = null; webSeen.clear(); };

export const ORDERS_HELD_TEXT = "STARKPad has paused new stock orders for a safety check. Orders already placed still finish or refund.";
export const KEEPER_AWAY_TEXT = "Stock trading on Starknet is paused right now.";
export interface OrderGateDeps { hold(): Promise<{ v: HoldRow | null; read: boolean }>; lane(lane: LaneId): Promise<LaneView>; beat?(): Promise<{ v: KeeperBeat | null; read: boolean }>; role(): RouteBRole; now(): number }
/** May a NEW order be quoted or made? Not while the watchdog holds orders, not while the lane the order depends on
 *  isn't fresh (a buy: Robinhood -> Starknet, where its S- is minted; a sale: Starknet -> Robinhood for the release and
 *  Robinhood -> Starknet for a return), and in the web role not without the keeper's heartbeat. null = open; else the
 *  plain reason. Every unreadable input is a refusal. */
export async function newOrdersProblem(side: "buy" | "sell", d: OrderGateDeps): Promise<string | null> {
  const hold = await d.hold().catch(() => ({ v: null, read: false }));
  if (!hold.read || hold.v) return ORDERS_HELD_TEXT;
  if (d.role() === "web" && d.beat) {
    const b = await d.beat().catch(() => ({ v: null, read: false }));
    if (!b.read || !b.v || d.now() - b.v.at > BEAT_STALE_MS || b.v.killed) return KEEPER_AWAY_TEXT;
  }
  for (const lane of (side === "buy" ? ["rhsn"] : ["snrh", "rhsn"]) as LaneId[]) {
    const v = await d.lane(lane).catch(() => null);
    if (!v || !v.ok) return side === "buy"
      ? "Stock buys are paused: the validators that deliver stocks to Starknet aren't up to date. Try again in a few minutes."
      : "Stock sales are paused: the validators between Starknet and the stock chain aren't up to date. Try again in a few minutes.";
  }
  return null;
}
export const liveOrderGate = (c: Pick<RouteBConfig, "snIsmValidators">): OrderGateDeps => ({ hold: readHold, lane: (l) => laneReader(c).read(l), beat: readBeat, role: routeBRole, now: () => Date.now() });
