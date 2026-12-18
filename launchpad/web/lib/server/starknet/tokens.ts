import "server-only";
import { hiddenLaunches } from "./launchStage";
import { onlyListed } from "../../starknet/launchStage";
import { hash } from "starknet";
import { CORE_TOKENS, EKUBO, EXTRA_QUOTES, type SnToken } from "../../starknet/constants";
import { LAUNCH_PAIRS } from "../../starknet/launchPairs";
import { poolKeyFelts } from "../../starknet/ekubo";
import { decodeString, fromU256, hexFelt, sameAddress, snAddress } from "../../starknet/encode";
import { selector, snCall, snRpc, StarknetRpcError } from "./rpc";
import { getLaunch, launchIndex } from "./launches";
import { STARKPAD_TOKEN } from "../../starknet/featuredScrub";
import { quoteUsd } from "./prices";
import { starknetTokens } from "./router";

/** Token metadata (cached): the known list first, else read on chain (ByteArray or short string). */
// Bounded (any address can be asked about), and "not a token" is remembered for 10 minutes: a
// non-token re-asked on every balances read cost three chain calls each time.
// 2026-12-14 (u92 staging, a network blip on a cold server): every failed read answered 400 "that address is not a
// Starknet token" and a garbled node answer was REMEMBERED as one, so STRK -> STARKPAD stayed unquotable after the blip.
// Now only the chain's own proof (snNotTokenProof) answers or caches "not a token"; anything else is a retryable 503,
// and the tokens STARKPad knows (core, launch quotes, $STARKPAD, its own launches) never depend on that read.
const meta = new Map<string, SnToken>();
const notToken = new Map<string, number>();
const META_MAX = 5_000;
const bounded = <V>(m: Map<string, V>, k: string, v: V) => {
  m.set(k, v);
  if (m.size > META_MAX) m.delete(m.keys().next().value!);
};
/** Tokens known without a chain read: the core tokens, every launch quote and $STARKPAD. */
export const KNOWN_TOKENS: SnToken[] = [...CORE_TOKENS, ...EXTRA_QUOTES, starkpadKnown()];
function starkpadKnown(): SnToken { return { address: snAddress(STARKPAD_TOKEN), symbol: "STARKPAD", name: "STARKPad", decimals: 18 }; }
/** How long the chain's proof of "not a token" is remembered: a missing contract only briefly (a node behind the chain
 *  answers "not found" for a token deployed seconds ago), a contract without decimals/symbol for 10 minutes. */
export function snNotTokenProof(e: unknown): number {
  if (!(e instanceof StarknetRpcError)) return 0;
  if (e.code === 20) return 60_000; // CONTRACT_NOT_FOUND
  if (e.code === 21 || e.code === 40 || (e.code === 0 && e.message === "bad decimals")) return 600_000; // no such entry point / reverted / not ERC-20 decimals
  return 0; // any other code (block not found, internal error...) says nothing about the address
}
/** The error for a metadata read that could not be done right now: retryable (swapRescue plans once more on a 503). */
const unreadToken = (cause: unknown) => Object.assign(new Error("couldn't read that token on Starknet right now - try again"), { status: 503, expose: true, retryable: true, cause });
/** For tests: drop the remembered answers. */
export function resetTokenMetaForTests(): void { meta.clear(); notToken.clear(); }
export async function tokenMeta(address: string, deps: { launch?: (a: string) => Promise<{ symbol: string; name: string } | null> } = {}): Promise<SnToken> {
  const a = snAddress(address);
  if (!a) throw Object.assign(new Error("not a Starknet token address"), { status: 400 });
  const known = KNOWN_TOKENS.find((t) => sameAddress(t.address, a));
  if (known) return { ...known, address: a };
  const hit = meta.get(a);
  if (hit) return hit;
  const no = notToken.get(a);
  if (no && Date.now() < no) throw Object.assign(new Error("that address is not a Starknet token"), { status: 400 });
  let t: SnToken;
  try {
    const [dec, sym, name] = await Promise.all([snCall(a, "decimals"), snCall(a, "symbol"), snCall(a, "name").catch(() => [] as string[])]);
    t = { address: a, decimals: Number(BigInt(dec[0])), symbol: decodeString(sym).slice(0, 16) || "?", name: decodeString(name).slice(0, 64) };
    if (!(t.decimals >= 0 && t.decimals <= 36)) throw new StarknetRpcError(0, "bad decimals");
  } catch (e) {
    const proofMs = snNotTokenProof(e);
    if (proofMs) {
      bounded(notToken, a, Date.now() + proofMs);
      throw Object.assign(new Error("that address is not a Starknet token"), { status: 400 });
    }
    // No proof (no node answered, a garbled answer): a STARKPad launch is still known from its own record (its tokens
    // have 18 decimals, as launches.ts prices them); anything else is a retryable 503, never "not a token".
    const l = await Promise.race([(deps.launch ?? getLaunch)(a).catch(() => null), new Promise<null>((ok) => setTimeout(() => ok(null), 1_500))]);
    if (l) {
      const lt: SnToken = { address: a, decimals: 18, symbol: String(l.symbol || "?").slice(0, 16), name: String(l.name || "").slice(0, 64) };
      bounded(meta, a, lt);
      return lt;
    }
    throw unreadToken(e);
  }
  bounded(meta, a, t);
  return t;
}

/** Cairo 1 multicall on mainnet: aggregate(calls) -> [block, n, (len, ...ret)*]. */
const MULTICALL = "0x01a33330996310a1e3fa1df5b16c1e07f0491fdd20c441126e02613b948f0225";

export interface Holding extends SnToken {
  logo?: string;
  raw: string;
  amount: number;
  usd?: number;
  launched?: boolean;
}

/** Other pads' board tokens (Launchy, Qubyt) read per wallet at most. */
export const LISTED_MAX = 150;
/** $STARKPAD as read on chain 2026-12-06 (a checked ERC-20: it rides in the main aggregate with the core tokens). */
export const STARKPAD_HOLDING: SnToken = { address: snAddress(STARKPAD_TOKEN), symbol: "STARKPAD", name: "STARKPad", decimals: 18 };
/** The board's list is never awaited past this (a cold list is a fetch from another site): $STARKPAD is read regardless. */
const LISTED_WAIT_MS = 1_500;

/** The whole balances read answers within this (2026-12-07 audit M1: 40-75 s answers left the trade box on "Reading
 *  balance…" with no Max). What is not in by then is left unknown: no `usd` / logo ("-"), `partial` set. */
export const BALANCES_MS = 6_000;
/** Answers kept per owner (+ extras) this long: the trade box, the wallet and Max share one read. */
export const BALANCES_CACHE_MS = 5_000;
/** A read that misses BALANCES_MS serves the owner's last answer up to this old (marked `stale`), else a 504. */
const BALANCES_STALE_MS = 30_000;
/** how long a `partial` answer counts as fresh */
const PARTIAL_KEEP_MS = 1_500;
export type Balances = {
  block: number;
  holdings: Holding[];
  /** some reads missed the deadline or failed: not every held token may be listed, `unknown` lists the ones known to be missing */
  partial?: boolean;
  /** tokens whose balance is unknown in this answer (show "-", never 0) */
  unknown?: string[];
  /** the owner's last answer, served because a fresh read missed the deadline */
  stale?: boolean;
};

/** `p`, or `fallback` once `deadline` (ms epoch) passes (the read itself keeps running and fills its caches). */
export function until<T>(p: Promise<T>, deadline: number, fallback: T): Promise<T> {
  const ms = deadline - Date.now();
  if (ms <= 0) { p.catch(() => {}); return Promise.resolve(fallback); }
  // No deadline (Infinity): just the read. setTimeout(Infinity) fires after 1 ms (TimeoutOverflowWarning), which
  // answered every wait with its fallback at once (2026-12-07 perf audit).
  if (!Number.isFinite(ms) || ms > 2_147_483_647) return p.catch(() => fallback);
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p.catch(() => fallback), new Promise<T>((ok) => { t = setTimeout(() => ok(fallback), ms); })]).finally(() => clearTimeout(t));
}
const MISS = Symbol("miss");

const balCache = new Map<string, { at: number; v: Balances }>();
const balFlight = new Map<string, { p: Promise<Balances>; err?: unknown }>();
/** balancesOf for the route: one read per owner (+ extras) at a time, kept BALANCES_CACHE_MS, answered within
 *  `ms`. A read that misses it keeps running (its answer is cached for the next ask) and this call answers with the
 *  owner's last answer (`stale`), else a 504 the client retries ("Balance unavailable, retrying…"). */
export async function balancesCached(owner: string, extra: string[] = [], ms = BALANCES_MS): Promise<Balances> {
  const o = snAddress(owner);
  if (!o) throw Object.assign(new Error("not a Starknet address"), { status: 400 });
  const ex = [...new Set(extra.slice(0, 20).map((x) => snAddress(x)).filter(Boolean))].sort();
  const k = `${o}|${ex.join(",")}`;
  const hit = balCache.get(k);
  if (hit && Date.now() - hit.at < BALANCES_CACHE_MS) return hit.v;
  const deadline = Date.now() + ms;
  let f = balFlight.get(k);
  if (!f) {
    const flight: { p: Promise<Balances>; err?: unknown } = {
      p: balancesOf(o, ex, { deadline })
        .then((v) => {
          // a partial answer is kept only briefly (the next ask soon reads again), and still serves as the last copy
          balCache.delete(k);
          balCache.set(k, { at: v.partial ? Date.now() - (BALANCES_CACHE_MS - PARTIAL_KEEP_MS) : Date.now(), v });
          if (balCache.size > 2_000) balCache.delete(balCache.keys().next().value!);
          return v;
        })
        .finally(() => balFlight.delete(k)),
    };
    flight.p.catch((e) => { flight.err = e ?? new Error("balances failed"); });
    balFlight.set(k, flight);
    f = flight;
  }
  const got = await until<Balances | typeof MISS>(f.p, deadline, MISS);
  if (got !== MISS) return got;
  // the read failed or is late: the last answer if recent, else unknown (never a zero balance)
  if (hit && Date.now() - hit.at < BALANCES_STALE_MS) return { ...hit.v, stale: true };
  const st = (f.err as { status?: number } | undefined)?.status;
  if (f.err && st && st < 500) throw f.err;
  throw Object.assign(new Error("balances are slow to read right now - retrying"), { status: 504, expose: true });
}

/** Last launch / curve index read (a slow store or node past the deadline falls back to it). */
let lastIndex: Awaited<ReturnType<typeof launchIndex>> | null = null;
let lastCurveIdx: { token: string; symbol: string; name: string }[] | null = null;

/** Balances of the core tokens, every UniPad launch, the board's other tokens ($STARKPAD, other pads': only held ones
 *  are returned) and any `extra` tokens, in one read. With `deadline`, the reads around the balances (indexes,
 *  metadata, logos, USD) wait at most until then; what missed it is unknown and the answer says `partial`. */
export async function balancesOf(owner: string, extra: string[] = [], opts: { deadline?: number } = {}): Promise<Balances> {
  const o = snAddress(owner);
  if (!o) throw Object.assign(new Error("not a Starknet address"), { status: 400 });
  const deadline = opts.deadline ?? Infinity;
  /** what the balances multicall itself needs left once the indexes are in */
  const before = deadline - 2_500;
  /** the extras (metadata, logos, USD) stop here, so the answer is out before the route's own cut-off */
  const soft = deadline - 300;
  let partial = false;
  // Everything the multicall does not need starts now, side by side (one after another, their waits added up past
  // any deadline): the board's other-pad list and the logo list.
  const boardP = import("./external").then((m) => m.externalTokens());
  const logosP = starknetTokens();
  boardP.catch(() => {});
  logosP.catch(() => {});
  const curveMod = await import("./curve");
  const [indexGot, curveGot] = await Promise.all([
    until<Awaited<ReturnType<typeof launchIndex>> | typeof MISS>(launchIndex().then((v) => (lastIndex = v)), before, MISS),
    until<{ token: string; symbol: string; name: string }[] | typeof MISS>(curveMod.curveIndex().then((v) => (lastCurveIdx = v)), before, MISS),
  ]);
  if ((indexGot === MISS && !lastIndex) || (curveGot === MISS && !lastCurveIdx)) partial = true;
  // staged launch access: launches not yet open to everyone are on no shared token list
  const stagedHidden = await hiddenLaunches().catch(() => new Set<string>());
  const index = onlyListed(indexGot === MISS ? lastIndex ?? [] : indexGot, stagedHidden);
  const tokens: (SnToken & { launched?: boolean; curve?: boolean })[] = [...CORE_TOKENS.map((t) => ({ ...t, address: snAddress(t.address) }))];
  // A Set of normalised addresses, not tokens.some(sameAddress): ~800 tokens made that ~300k BigInt compares per request.
  const seen = new Set<string>(tokens.map((t) => snAddress(t.address)));
  const fresh = (a: string) => { const k = snAddress(a); if (!k || seen.has(k)) return false; seen.add(k); return true; };
  // $STARKPAD always, with its metadata as read on chain (2026-12-06: decimals 18, symbol STARKPAD): never through a
  // live tokenMeta read, which a rate-limited node failed silently and the token (and Max) vanished from the wallet
  if (fresh(STARKPAD_TOKEN)) tokens.push(STARKPAD_HOLDING);
  for (const l of index.slice(0, 500)) if (fresh(l.token)) tokens.push({ address: l.token, symbol: l.symbol, name: l.name, decimals: 18, launched: true });
  // STARKPad bonding-curve launches (6 decimals), priced at their curve until they graduate.
  const curveIdx = onlyListed(curveGot === MISS ? lastCurveIdx ?? [] : curveGot, stagedHidden);
  for (const c of curveIdx.slice(0, 300)) if (fresh(c.token)) tokens.push({ address: c.token, symbol: c.symbol, name: c.name, decimals: 6, launched: true, curve: true });
  // The board's other tokens, other pads' (Launchy, Qubyt): before 2026-12-06 neither they nor $STARKPAD were read, so a
  // top holder's balances came back as STRK only and Max had nothing to sell. Odd contracts are
  // possible, so they ride in the tail with the extras; their decimals are read only for the ones actually held.
  const board = await Promise.race([
    boardP,
    new Promise<never[]>((r) => setTimeout(() => r([]), Math.max(0, Math.min(LISTED_WAIT_MS, before - Date.now())))),
  ]).catch(() => [] as { token: string; symbol: string; name: string }[]);
  const listed: (SnToken & { listed: true })[] = [];
  for (const t of board) {
    if (listed.length >= LISTED_MAX) break;
    if (fresh(t.token)) listed.push({ address: snAddress(t.token), symbol: t.symbol, name: t.name, decimals: -1, listed: true });
  }
  // Extras last (see the aggregate's fallback below), each asked about once.
  const extras = [...new Set(extra.slice(0, 20).map((x) => snAddress(x)).filter((a) => a && !seen.has(a)))];
  // (metadata is kept across requests in `meta`: a read that misses the deadline still lands there for the next ask)
  // (a refused one is not a token and is dropped; a late one is unknown in this answer)
  const extraGot = await Promise.all(extras.map((a) => until<SnToken | null | typeof MISS>(tokenMeta(a).catch(() => null), before, MISS)));
  const extraMeta = extraGot.filter((t): t is SnToken => !!t && t !== MISS);
  const unknown: string[] = extras.filter((_, i) => extraGot[i] === MISS);
  if (unknown.length) partial = true;
  tokens.push(...listed, ...extraMeta);
  const tailCount = listed.length + extraMeta.length;
  const list = tokens.filter(Boolean);
  const sel = selector("balance_of");
  const aggregate = async (ts: SnToken[]) => {
    const calldata = [hexFelt(ts.length), ...ts.flatMap((t) => [hexFelt(BigInt(t.address)), sel, "0x1", hexFelt(BigInt(o))])];
    const r = await snRpc<string[]>("starknet_call", { request: { contract_address: MULTICALL, entry_point_selector: hash.getSelectorFromName("aggregate"), calldata }, block_id: "latest" });
    const n = Number(BigInt(r[1]));
    let i = 2;
    const out: bigint[] = [];
    for (let k = 0; k < n; k++) {
      const len = Number(BigInt(r[i]));
      const ret = r.slice(i + 1, i + 1 + len);
      i += 1 + len;
      out.push(ret.length >= 2 ? fromU256(ret[0], ret[1]) : ret.length ? BigInt(ret[0]) : 0n);
    }
    return { block: Number(BigInt(r[0])), raws: out };
  };
  const single = (t: SnToken) => snCall(t.address, "balance_of", [o]).then((r) => fromU256(r[0], r[1] ?? "0x0")).catch(() => null);
  // The tail (board tokens + extras) read in halves when a token in it reverts the aggregate: the bad one ends up alone
  // (a few aggregates, never one call per token), and it alone reads as unknown.
  const split = async (ts: SnToken[]): Promise<(bigint | null)[]> => {
    if (ts.length <= 2) return Promise.all(ts.map(single));
    try {
      return (await aggregate(ts)).raws;
    } catch (e) {
      if (!(e instanceof StarknetRpcError)) throw e;
      const h = ts.length >> 1;
      return [...(await split(ts.slice(0, h))), ...(await split(ts.slice(h)))];
    }
  };
  let block = 0;
  let raws: (bigint | null)[];
  try {
    ({ block, raws } = await aggregate(list));
  } catch (e) {
    if (!(e instanceof StarknetRpcError)) throw e;
    // One failing token reverts the whole aggregate. Only the tail can hold one that fails (core tokens and
    // STARKPad's own launches are checked ERC-20s): read the rest in one aggregate again and the tail in halves.
    const n = list.length - tailCount;
    const base = list.slice(0, n);
    try {
      const a = await aggregate(base);
      block = a.block;
      raws = [...a.raws, ...(await split(list.slice(n)))];
    } catch (e2) {
      if (!(e2 instanceof StarknetRpcError)) throw e2;
      raws = await Promise.all(list.map(single));
    }
  }
  // Board tokens: only the held ones are returned, with their real decimals (a zero row per board token is noise).
  const listedMeta = new Map<string, SnToken>();
  await Promise.all(list.map(async (t, k) => {
    const raw = raws[k];
    if (!("listed" in t) || raw === null || raw <= 0n) return;
    const m = await until(tokenMeta(t.address).then((x): SnToken | null => x), soft, null);
    if (m) listedMeta.set(t.address, m);
    else partial = true; // held, but its decimals are not in yet: left out of this answer, read again next time
  }));
  const holdings: Holding[] = [];
  list.forEach((t, k) => {
    const raw = raws[k];
    if (raw === null) { if (!("listed" in t)) (partial = true), unknown.push(snAddress(t.address)); return; }
    if ("listed" in t) {
      const m = listedMeta.get(t.address);
      if (!m || raw <= 0n) return;
      const { listed: _l, ...base } = t as SnToken & { listed: true };
      void _l;
      holdings.push({ ...base, symbol: m.symbol || base.symbol, name: m.name || base.name, decimals: m.decimals, raw: String(raw), amount: Number(raw) / 10 ** m.decimals });
      return;
    }
    holdings.push({ ...t, raw: String(raw), amount: Number(raw) / 10 ** t.decimals });
  });
  // USD for what is actually held (AVNU executable price), best-effort.
  // Full launch records only for the launch tokens actually held (pool key, logo).
  const heldLaunches = await Promise.all(holdings.filter((h) => h.launched && BigInt(h.raw) > 0n).map((h) => until(getLaunch(h.address), soft, null)));
  const launches = heldLaunches.filter((l): l is NonNullable<typeof l> => !!l);
  // Logos: the Starknet token list (AVNU), or a launch's creator-set logo.
  // (time-boxed: a stale AVNU list re-read can take ~60 s; logos are decoration, never worth the wait)
  const logos = new Map((await until(logosP, Math.min(soft, Date.now() + LISTED_WAIT_MS), [])).map((t) => [t.address, t.logo]));
  for (const h of holdings) {
    const a = snAddress(h.address);
    h.logo = logos.get(a) || launches.find((l) => sameAddress(l.token, a))?.profile?.image || "";
    if (!h.logo && a === STARKPAD_HOLDING.address) h.logo = "/starkpad-512.png";
  }
  // Launches at their pool's MID price, the board's and the token page's number (a 1-token fill
  // carried the pool fee + tax: a taxed launch read 7% under the page). Other tokens: marketUsd (majors at
  // their quote, the rest at their main Ekubo pool's mid). Each price waits at most until the deadline.
  const { launchStatus } = await import("./tape");
  await Promise.all(
    holdings.filter((h) => BigInt(h.raw) > 0n).map((h) => until(priceHolding(h), soft, undefined)),
  );
  return { block, holdings, ...(partial ? { partial, unknown } : {}) };

  /** Sets `h.usd` (best-effort; left unset = "-"). */
  async function priceHolding(h: Holding): Promise<void> {
    try {
      if (h.launched && curveIdx.some((c) => sameAddress(c.token, h.address))) {
        const r = await curveMod.readCurve(h.address);
        if (r && !r.curve.migrated) {
          const strkUsd = await quoteUsd(CORE_TOKENS[0].address, 18).catch(() => 0);
          const spot = Number(r.curve.virtualQuoteReserves) / 1e18 / (Number(r.curve.virtualTokenReserves) / 1e6);
          if (spot > 0 && strkUsd > 0) h.usd = h.amount * spot * strkUsd;
          return;
        }
        const usd = await poolMidUsd(h.address, h.decimals);
        if (usd > 0) h.usd = h.amount * usd;
        return;
      }
      const l = h.launched ? launches.find((x) => sameAddress(x.token, h.address)) : undefined;
      if (l) {
        const st = await launchStatus(l);
        if (st && st.priceUsd > 0) h.usd = h.amount * st.priceUsd;
        return;
      }
      if (/^USD/.test(h.symbol)) { h.usd = h.amount; return; }
      const usd = await marketUsd(h.address, h.decimals);
      if (usd > 0) h.usd = h.amount * usd;
    } catch {
      /* unpriced */
    }
  }
}

/**
 * A token's USD price as the token page shows it. Majors (the core tokens): their quote price. Any other token
 * ($STARKPAD, other pads' tokens): its main pool's mid, the terminal's number, and the quote only when no pool reads.
 * 2026-12-07 audit H1, re-measured after the STRK price fix: one whole $STARKPAD quoted into USDC returns 45 raw
 * units ($0.000045, a thin direct route, 2% per unit of rounding) while the pool and the terminal read $0.0000575:
 * the creator-fee card and the wallet valued it 22% low.
 */
export async function marketUsd(token: string, decimals: number): Promise<number> {
  if (CORE_TOKENS.some((t) => sameAddress(t.address, token))) return quoteUsd(token, decimals).catch(() => 0);
  const mid = await poolMidUsd(token, decimals).catch(() => 0);
  return mid > 0 ? mid : quoteUsd(token, decimals).catch(() => 0);
}

/** A token's USD price at its main Ekubo pool's mid (get_pool_price), via the pool's quote token. */
export async function poolMidUsd(token: string, decimals: number): Promise<number> {
  const { tokenPool } = await import("./market");
  const mp = await tokenPool(token).catch(() => null);
  if (!mp) return 0;
  const q = [...CORE_TOKENS, ...LAUNCH_PAIRS, ...EXTRA_QUOTES].find((t) => sameAddress(t.address, mp.quote)); // (LAUNCH_PAIRS: + $STARKPAD)
  if (!q) return 0;
  const qUsd = /^USD/.test(q.symbol) ? 1 : await quoteUsd(q.address, q.decimals).catch(() => 0);
  if (!(qUsd > 0)) return 0;
  const pp = await snCall(EKUBO.core, "get_pool_price", poolKeyFelts(mp.pool));
  const sqrt = Number(fromU256(pp[0], pp[1])) / 2 ** 128;
  if (!(sqrt > 0)) return 0;
  const r = sqrt * sqrt; // token1 raw per token0 raw
  const quotePerToken = (sameAddress(mp.pool.token0, token) ? r : 1 / r) * 10 ** (decimals - q.decimals);
  return Number.isFinite(quotePerToken) ? quotePerToken * qUsd : 0;
}

const TRANSFER = BigInt(selector("Transfer"));

/**
 * Holders of an UniPad launch, from its Transfer events since the launch block (both layouts), about `maxEvents`
 * per pass: a token with more transfers is read over several passes (each saved, each continuing the last), and
 * `complete` stays false until a pass reaches the head (a partial count, never final). Pools and the lock address
 * are labelled, not hidden.
 */
type HolderScan = { holders: { address: string; raw: string }[]; count: number; events: number; complete: boolean; toBlock: number };
// Incremental: the balances read so far stay in memory per token (and start block), and a re-read scans only
// the blocks since (pages re-read holders about 1 s after every trade). Concurrent reads share one scan.
const holderState = new Map<string, { toBlock: number; bal: Map<string, bigint>; events: number }>();
const holderFlight = new Map<string, Promise<HolderScan>>();
/** `limit`: how many holders to return (largest first). Pages show the top 100; the dividend keeper asks for all
 *  (Infinity), or it only ever paid the top 100 (2026-12-07 fix). `count` is always the full count. */
export function scanHolders(token: string, fromBlock: number, maxEvents = 20_000, limit = 100): Promise<HolderScan> {
  const k = `${snAddress(token)}|${fromBlock}|${maxEvents}|${limit}`;
  const f = holderFlight.get(k);
  if (f) return f;
  const p = scanHoldersOnce(token, fromBlock, maxEvents, limit).finally(() => holderFlight.delete(k));
  holderFlight.set(k, p);
  return p;
}
/** Settled depth: only balances up to head - SAFE_LAG are saved to build on (a node that lags the one that gave
 *  the head may not have the newest blocks yet); the newest blocks are re-read on every call. */
const SAFE_LAG = 10;
/**
 * Applies the Transfer events of blocks [from, to] to `bal`, at most about `budget` of them. Events are applied a
 * whole block at a time: `through` is the last block fully applied, so a pass that stops on its budget can be saved
 * and the next pass resumes at through + 1 (2026-12-07 audit M2: a first pass past 20,000 transfers saved nothing
 * and every rescan re-read the same 20 oldest pages, the count frozen on the oldest 20k transfers).
 */
async function scanRange(t: string, from: number, to: number, bal: Map<string, bigint>, budget: number): Promise<{ events: number; complete: boolean; through: number }> {
  let continuation: string | undefined, events = 0, through = from - 1;
  if (from > to) return { events, complete: true, through: to };
  // the newest block's events, held back until a later block (or the range's end) shows it was read whole
  let cur: number | undefined, buf: [string, string, bigint][] = [];
  const flush = () => {
    for (const [fa, ta, amt] of buf) {
      if (fa !== "0x0") bal.set(fa, (bal.get(fa) ?? 0n) - amt);
      if (ta !== "0x0") bal.set(ta, (bal.get(ta) ?? 0n) + amt);
    }
    events += buf.length;
    buf = [];
  };
  do {
    const page = await snRpc<{ events: { keys: string[]; data: string[]; block_number?: number }[]; continuation_token?: string }>("starknet_getEvents", {
      filter: { address: t, keys: [[hexFelt(TRANSFER)]], from_block: { block_number: Math.max(0, from) }, to_block: { block_number: to }, chunk_size: 1000, ...(continuation ? { continuation_token: continuation } : {}) },
    });
    for (const e of page.events) {
      // no block number: the block being built (only in the unsaved head range), after every numbered block
      const bn = typeof e.block_number === "number" ? e.block_number : Infinity;
      if (cur !== undefined && bn !== cur) {
        flush();
        if (Number.isFinite(cur)) through = cur;
      }
      cur = bn;
      let f: string, tt: string, lo: string, hi: string;
      if (e.keys.length === 3 && e.data.length === 2) [f, tt, lo, hi] = [e.keys[1], e.keys[2], e.data[0], e.data[1]];
      else if (e.keys.length === 1 && e.data.length === 4) [f, tt, lo, hi] = [e.data[0], e.data[1], e.data[2], e.data[3]];
      else continue;
      buf.push([snAddress(f) || "0x0", snAddress(tt) || "0x0", fromU256(lo, hi)]);
    }
    continuation = page.continuation_token;
    // stop on the budget only once at least one whole block is in (a pass always moves forward)
    if (events + buf.length >= budget && continuation && through >= from) return { events, complete: false, through };
  } while (continuation);
  flush();
  return { events, complete: true, through: to };
}
async function scanHoldersOnce(token: string, fromBlock: number, maxEvents: number, limit = 100): Promise<HolderScan> {
  const t = snAddress(token);
  const key = `${t}|${fromBlock}`;
  const prev = holderState.get(key);
  const head = Number(await snRpc<number>("starknet_blockNumber", []));
  const safe = Math.max(fromBlock - 1, head - SAFE_LAG);
  // settled part: from where the saved state ends to head - SAFE_LAG, saved through its last whole block even when
  // the pass stopped on its budget (the next pass continues from there)
  const settled = new Map<string, bigint>(prev?.bal ?? []);
  const a = await scanRange(t, prev ? prev.toBlock + 1 : fromBlock, safe, settled, maxEvents);
  let events = (prev?.events ?? 0) + a.events;
  const savedTo = a.complete ? Math.max(safe, prev?.toBlock ?? -1) : a.through;
  if (!prev || savedTo > prev.toBlock) {
    holderState.delete(key);
    holderState.set(key, { toBlock: savedTo, bal: settled, events });
    if (holderState.size > 300) holderState.delete(holderState.keys().next().value!);
  }
  // not at the head yet: a partial count (complete: false), never shown as final
  if (!a.complete) return holderResult(settled, events, false, head, limit);
  // the newest blocks, on top of a copy (never saved)
  const fresh = new Map(settled);
  const b = await scanRange(t, Math.max(safe + 1, prev ? prev.toBlock + 1 : fromBlock), head, fresh, Math.max(1, maxEvents - a.events));
  events += b.events;
  return holderResult(fresh, events, b.complete, head, limit);
}
function holderResult(bal: Map<string, bigint>, events: number, complete: boolean, head: number, limit = 100): HolderScan {
  const holders = [...bal.entries()].filter(([, v]) => v > 0n).sort((a, b) => (b[1] > a[1] ? 1 : -1)).map(([address, v]) => ({ address, raw: String(v) }));
  return { holders: holders.slice(0, limit), count: holders.length, events, complete, toBlock: head };
}
