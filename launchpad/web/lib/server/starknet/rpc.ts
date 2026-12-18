import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { hash } from "starknet";
import { hexFelt } from "../../starknet/encode";
import { ROUTE, routeBenched } from "../../starknet/routeHealth";

/**
 * Starknet mainnet JSON-RPC, keyless, with failover. STARKNET_RPC_URL (server env) goes first:
 * a keyed node in production, or a local mainnet-fork devnet in development (http://127.0.0.1
 * only outside production). Every felt sent is canonical hex: nodes refuse decimal strings.
 */
const PUBLIC = ["https://starknet-rpc.publicnode.com", "https://starknet-mainnet.g.alchemy.com/starknet/version/rpc/v0_10/demo", "https://api.zan.top/public/starknet-mainnet/rpc/v0_10", "https://starknet.api.onfinality.io/public"];
/** Requests one server keeps in flight per public node (measured 2026-12-06: publicnode refuses the
 *  5th+ concurrent call, and takes ~3 s to say so; Alchemy's demo endpoint took 12 at ~0.25 s; zan 429s
 *  past ~2; OnFinality's public tier past 1). */
const NODE_CAP: Record<string, number> = { "https://starknet-rpc.publicnode.com": 4, "https://starknet-mainnet.g.alchemy.com/starknet/version/rpc/v0_10/demo": 12, "https://api.zan.top/public/starknet-mainnet/rpc/v0_10": 2, "https://starknet.api.onfinality.io/public": 1 };
/** A node that just refused for load is skipped this long (the next node answers at once instead of
 *  every caller paying publicnode's 3 s refusal again). */
const BENCH_MS = 1_500;

function configuredNodes(): string[] {
  const env = process.env.STARKNET_RPC_URL?.trim();
  if (!env) return PUBLIC;
  const local = /^http:\/\/(127\.0\.0\.1|localhost):\d+(\/[\w-]*)?$/.test(env);
  if (local && process.env.NODE_ENV !== "production") return [env]; // a fork: never mix with mainnet
  return /^https:\/\//.test(env) ? [env, ...extraNodes().filter((u) => u !== env), ...PUBLIC] : PUBLIC;
}
/** More nodes of the owner's own (STARKNET_RPC_URLS: https URLs separated by commas or spaces, free-tier accounts at
 *  several providers), read after STARKNET_RPC_URL and before the keyless public ones (owner 2026-12-15: no paid plan;
 *  the free tiers together carry what one cannot). At most 8, each kept to EXTRA_NODE_CAP requests in flight. Only read
 *  when STARKNET_RPC_URL is set (a fork or a bare dev server never mixes them in). */
export const EXTRA_NODE_MAX = 8;
export const EXTRA_NODE_CAP = 6;
export function parseExtraNodes(raw: string | undefined | null): string[] {
  const out: string[] = [];
  for (const u of (raw ?? "").split(/[\s,]+/)) {
    if (!/^https:\/\/[\w.-]+(:\d+)?(\/[^\s"'<>]*)?$/.test(u) || out.includes(u) || PUBLIC.includes(u)) continue;
    out.push(u);
    if (out.length >= EXTRA_NODE_MAX) break;
  }
  return out;
}
let extraMemo: { raw: string; list: string[] } | null = null;
function extraNodes(): string[] {
  const raw = process.env.STARKNET_RPC_URLS ?? "";
  if (!extraMemo || extraMemo.raw !== raw) {
    extraMemo = { raw, list: parseExtraNodes(raw) };
    for (const u of extraMemo.list) if (NODE_CAP[u] === undefined) NODE_CAP[u] = EXTRA_NODE_CAP;
  }
  return extraMemo.list;
}
/** The nodes, minus any refusing in a row right now (2+ refusals, still benched), unless that leaves none:
 *  every loop over the nodes (batches, the market reader, the terminal) then skips a node whose quota is
 *  spent instead of paying its 429 on every read. Report refusals seen outside snRpc with snNodeRefused. */
export function starknetNodes(): string[] {
  const all = configuredNodes();
  const now = Date.now();
  const up = all.filter((u) => { const x = nodeState.get(u); return (!x || x.strikes < 2 || x.benchUntil <= now) && !routeBenched(ROUTE.rpc(u)); });
  return up.length ? up : all;
}
export function snNodeRefused(url: string): void { bench(url); }
/** A node answered outside snRpc (the swap watchdog's probe): its refusal streak ends. */
export function snNodeAnswered(url: string, ms: number): void { answered(url, ms); }
/** The configured nodes (the swap watchdog probes each one alone). */
export const starknetNodesConfigured = (): string[] => configuredNodes();

export class StarknetRpcError extends Error {
  code: number;
  data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** A mainnet fork loads every contract it touches from mainnet on first use: slow, so local
 *  runs may raise the timeout (STARKNET_RPC_TIMEOUT_MS, ignored in production). */
const forkTimeout = () => (process.env.NODE_ENV !== "production" && Number(process.env.STARKNET_RPC_TIMEOUT_MS) > 0 ? Number(process.env.STARKNET_RPC_TIMEOUT_MS) : undefined);

/** At most this many requests in flight to the public nodes per server: a burst of cold token
 *  pages would otherwise get every one of them refused (HTTP 429 / -32005) at the same moment. */
const MAX_INFLIGHT = 20;
/** Background work (the trade indexer, keepers) holds at most this many of those slots, and a freed slot goes to a
 *  waiting user request first. 2026-12-06: the Starknet tape fast lane filled all 16 and a person's quote got "the
 *  network is slow" while the creator-fees read waited 110 s+ (Cloudflare's 524). */
export const BG_MAX = 6;
/** The lane a piece of work runs in. Background unless some lane up its chain is a user's: a shared read (snShared)
 *  started by background work stays background until a user joins it (snPromote), then it and everything it
 *  starts go at user priority. */
type Lane = { bg: boolean; up?: Lane };
const laneCtx = new AsyncLocalStorage<Lane>();
const isBgLane = (l: Lane | undefined): boolean => { if (!l) return false; for (let x: Lane | undefined = l; x; x = x.up) if (!x.bg) return false; return true; };
/** Runs `f` (and every RPC call it makes) as background work: see BG_MAX. */
export function snBackground<T>(f: () => Promise<T>): Promise<T> { return laneCtx.run({ bg: true }, f); }
const shared = new Map<string, Set<Lane>>();
let promoted = false;
/**
 * A shared single-flight read (a token's market, a terminal refresh) under `key`. Started by a user: user priority.
 * Started by background work (the indexer): background, so a cold indexer's 300+ computes never take a user's
 * slot (staging 2026-12-06: running them all at user priority starved quotes to 9.5 s), until a user asks for the
 * same key (snPromote): then that one flight goes at user priority, so the user never waits on the background lane.
 */
export function snShared<T>(key: string, f: () => Promise<T>): Promise<T> {
  const cur = laneCtx.getStore();
  const lane: Lane = isBgLane(cur) ? { bg: true, up: cur } : { bg: false };
  let set = shared.get(key);
  if (!set) shared.set(key, (set = new Set()));
  set.add(lane);
  const done = () => { set!.delete(lane); if (!set!.size && shared.get(key) === set) shared.delete(key); };
  return laneCtx.run(lane, () => f().finally(done));
}
/** A user's request for `key`: any background flight of it now runs at user priority (no-op from background work). */
export function snPromote(key: string): void {
  if (isBgLane(laneCtx.getStore())) return;
  const set = shared.get(key);
  if (!set) return;
  for (const l of set) if (l.bg) (l.bg = false), (promoted = true);
  if (promoted) pump();
}
/** Background always keeps this many slots' worth of progress, and a background request waiting longer than
 *  BG_AGE_MS goes ahead of user requests (still within BG_MAX). 2026-12-06 12:49 UTC: with "user first, always", a
 *  steady queue of page polls (load 27) never let a background request run again: every Starknet tape froze, and
 *  quotes awaiting a price read that the background warmer had started (shared single-flight) timed out at 4 s. */
export const BG_RESERVE = 2;
export const BG_AGE_MS = 1_500;
/** Backlog of background waiters past which background work should start no NEW optional reads (it uses what it has):
 *  backpressure, never a rejection. 2026-12-14: rejecting ("shedding") a queued background read rejected every shared
 *  promise that read was part of (a launch lookup, token metadata, a pool list, a price memo), and a user quote that
 *  joined one failed with it (staging: STRK -> STARKPAD answered 400 in 0.1 s on a cold server). Background reads are
 *  never rejected for load; users never wait behind them (BG_MAX global, user-first node slots below). */
export const BG_BACKLOG = 64;
/** Whether background work is backed up (BG_BACKLOG): optional background reads should be skipped. */
export const snBgBacklogged = (): boolean => bgWaiting.length > BG_BACKLOG;
/** Whether the caller runs in the background lane (the indexer, warmers, board builds). */
export const snInBackground = (): boolean => isBgLane(laneCtx.getStore());
let inflight = 0, bgInflight = 0;
type Waiter = { go: () => void; at: number; lane: Lane | undefined; bg: boolean };
const waiting: Waiter[] = [];
const bgWaiting: Waiter[] = [];
/** Hands free slots straight to waiters (the counters move at grant time, so a wake-up is never lost and the
 *  cap never overshoots): background inside its reserve or aged first, then users, then background up to BG_MAX. */
function pump() {
  if (promoted) {
    promoted = false;
    for (let i = bgWaiting.length - 1; i >= 0; i--) if (!isBgLane(bgWaiting[i].lane)) waiting.push(...bgWaiting.splice(i, 1).map((w) => ((w.bg = false), w)));
    waiting.sort((x, y) => x.at - y.at);
  }
  while (inflight < MAX_INFLIGHT) {
    const bgDue = bgWaiting.length > 0 && bgInflight < BG_MAX && (bgInflight < BG_RESERVE || Date.now() - bgWaiting[0].at >= BG_AGE_MS);
    let w: Waiter | undefined;
    if (bgDue || (!waiting.length && bgWaiting.length && bgInflight < BG_MAX)) (w = bgWaiting.shift()), bgInflight++;
    else if (waiting.length) w = waiting.shift();
    if (!w) break;
    inflight++;
    w.go();
  }
}
// An aged background waiter is otherwise only noticed when a slot frees: re-check while any wait.
let ageTimer: ReturnType<typeof setTimeout> | null = null;
function watchAge() {
  if (ageTimer || !bgWaiting.length) return;
  ageTimer = setTimeout(() => { ageTimer = null; pump(); watchAge(); }, BG_AGE_MS);
  (ageTimer as { unref?: () => void }).unref?.();
}
export async function rpcSlot<T>(f: () => Promise<T>): Promise<T> {
  const lane = laneCtx.getStore();
  const bg = isBgLane(lane);
  const w: Waiter = { go: () => {}, at: Date.now(), lane, bg };
  await new Promise<void>((go) => { w.go = go; (bg ? bgWaiting : waiting).push(w); pump(); if (bg) watchAge(); });
  try {
    return await f();
  } finally {
    inflight--;
    if (w.bg) bgInflight--;
    pump();
  }
}
/** For tests: slots in use and waiters right now. */
export const rpcSlotStats = () => ({ inflight, bgInflight, waiting: waiting.length, bgWaiting: bgWaiting.length });
type NodeState = { n: number; bgN: number; benchUntil: number; strikes: number; ms: number; wait: (() => void)[]; bgWait: (() => void)[] };
const nodeState = new Map<string, NodeState>();
const st = (url: string) => {
  let x = nodeState.get(url);
  if (!x) nodeState.set(url, (x = { n: 0, bgN: 0, benchUntil: 0, strikes: 0, ms: 0, wait: [], bgWait: [] }));
  return x;
};
/** A node this much slower than the fastest answering one (EWMA) is tried after the fast ones even when free
 *  (measured 2026-12-06: zan 0.8-1.7 s per call vs publicnode/Alchemy 0.15-0.2 s). */
const SLOW_X = 3;
/** The nodes to try, in order, for one request: free ones first (in the configured order), then
 *  busy ones, benched ones last. */
function nodeOrder(nodes: string[]): string[] {
  const now = Date.now();
  const fastest = Math.min(...nodes.map((u) => st(u).ms || Infinity));
  const rank = (u: string) => {
    const x = st(u);
    // (benched by the swap watchdog: failing its probes minute after minute, lib/starknet/routeHealth.ts)
    if (x.benchUntil > now || routeBenched(ROUTE.rpc(u))) return 3;
    if (x.n >= (NODE_CAP[u] ?? 16)) return 2;
    return Number.isFinite(fastest) && x.ms > fastest * SLOW_X ? 1 : 0;
  };
  return nodes.map((u, i) => ({ u, i, r: rank(u) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.u);
}
/** Background work holds at most cap - 1 of a node's slots (one is always a user's), and a freed node slot goes to a
 *  waiting user first: a quote never queues behind background reads at a node (2026-12-14). */
const bgCapOf = (cap: number) => (cap > 1 ? cap - 1 : 1);
function grantNode(x: NodeState, cap: number) {
  while (x.n < cap) {
    const u = x.wait.shift();
    if (u) { x.n++; u(); continue; }
    if (x.bgWait.length && x.bgN < bgCapOf(cap)) { x.n++; x.bgN++; x.bgWait.shift()!(); continue; }
    break;
  }
}
async function nodeSlot<T>(url: string, f: () => Promise<T>): Promise<T> {
  const x = st(url);
  const cap = NODE_CAP[url] ?? 16;
  const bg = isBgLane(laneCtx.getStore());
  // (granted with the counters already moved, by grantNode, when not free at once)
  const freeNow = bg ? x.n < cap && x.bgN < bgCapOf(cap) && !x.wait.length && !x.bgWait.length : x.n < cap && !x.wait.length;
  if (freeNow) { x.n++; if (bg) x.bgN++; }
  else await new Promise<void>((r) => (bg ? x.bgWait : x.wait).push(r));
  try {
    return await f();
  } finally {
    x.n--;
    if (bg) x.bgN--;
    grantNode(x, cap);
  }
}
/** For tests: one node's slot state. */
export const nodeSlotStats = (url: string) => { const x = st(url); return { n: x.n, bgN: x.bgN, wait: x.wait.length, bgWait: x.bgWait.length }; };
/** For tests: run `f` holding one of `url`'s node slots (the lane is the caller's). */
export const nodeSlotForTests = nodeSlot;
/** Each refusal in a row doubles the bench, up to 5 min: a node whose public quota is spent (OnFinality
 *  2026-12-06: HTTP 429 to every single call) stops costing every request ~0.4 s; one answer resets it. */
const BENCH_MAX_MS = 300_000;
const bench = (url: string) => { const x = st(url); x.benchUntil = Date.now() + Math.min(BENCH_MAX_MS, BENCH_MS * 2 ** Math.min(x.strikes, 12)); x.strikes++; };
const answered = (url: string, ms: number) => { const x = st(url); x.strikes = 0; x.ms = x.ms ? x.ms * 0.8 + ms * 0.2 : ms; };

/** A busy node's refusal, sent as a JSON-RPC error: not the chain's answer, so fail over. */
export const isRateLimit = (e: { code?: unknown; message?: unknown } | null | undefined) => !!e && (Number(e.code) === -32005 || Number(e.code) === -32029 || Number(e.code) === 429 || /rate limit|too many requests|exceeded/i.test(String(e.message ?? "")));

let rid = 0;
export async function snRpc<T = unknown>(method: string, params: unknown, opts: { timeoutMs?: number } = {}): Promise<T> {
  let last: unknown = new Error("no Starknet node answered");
  // Every node refused for load: once more after a short, jittered pause.
  for (let round = 0; round < 2; round++) {
    let limited = false;
    const nodes = configuredNodes();
    const tried = new Set<string>();
    // The node is picked once the slot is ours, not before the wait: picked early, a request queued behind a busy
    // pool then held its slot while waiting on a node that had filled meanwhile (2026-12-06: 7-30 s page reads
    // while Alchemy had room).
    while (tried.size < nodes.length) {
      let url = "";
      try {
        let t0 = Date.now();
        const r = await rpcSlot(() => { url = nodeOrder(nodes).find((u) => !tried.has(u)) ?? nodes[0]; tried.add(url); return nodeSlot(url, () => (t0 = Date.now(), fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          cache: "no-store",
          body: JSON.stringify({ jsonrpc: "2.0", id: ++rid, method, params }),
          signal: AbortSignal.timeout(forkTimeout() ?? opts.timeoutMs ?? 10_000),
        }))); });
        if (!r.ok) {
          if (r.status === 429) (limited = true), bench(url);
          last = new Error(`Starknet node HTTP ${r.status}`);
          continue;
        }
        const j = await r.json();
        if (j?.error && isRateLimit(j.error)) {
          limited = true;
          bench(url);
          last = new Error(`Starknet node busy: ${j.error.message}`);
          continue;
        }
        answered(url, Date.now() - t0);
        // A JSON-RPC error is the chain's answer (a revert, a missing contract): do not fail over.
        if (j?.error) throw new StarknetRpcError(Number(j.error.code), String(j.error.message ?? "error"), j.error.data);
        return j.result as T;
      } catch (e) {
        if (e instanceof StarknetRpcError) throw e;
        last = e;
      }
    }
    if (!limited) break;
    await new Promise((r) => setTimeout(r, 400 + Math.random() * 600));
  }
  throw Object.assign(new Error("couldn't reach Starknet - try again"), { status: 503, expose: true, cause: last });
}

/** One node's answer for snRpcEachNode: its result, the chain's JSON-RPC error (code + message), or `down` (no
 *  answer: transport error, time-out, HTTP error or a load refusal: says NOTHING about the chain). */
export type NodeAnswer<T> = { url: string; ok: true; v: T } | { url: string; ok: false; code: number; message: string } | { url: string; ok: false; down: true };
/** The same call asked of EVERY configured node (each through the slot pool), for decisions one node must never make
 *  alone: a node behind the chain, or one that doesn't keep a transaction, answers "not found" for one that landed. */
export async function snRpcEachNode<T = unknown>(method: string, params: unknown, opts: { timeoutMs?: number } = {}): Promise<NodeAnswer<T>[]> {
  return Promise.all(configuredNodes().map(async (url): Promise<NodeAnswer<T>> => {
    try {
      const r = await rpcSlot(() => nodeSlot(url, () => fetch(url, {
        method: "POST", headers: { "content-type": "application/json" }, cache: "no-store",
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rid, method, params }),
        signal: AbortSignal.timeout(forkTimeout() ?? opts.timeoutMs ?? 10_000),
      })));
      if (!r.ok) { if (r.status === 429) bench(url); return { url, ok: false, down: true }; }
      const j = await r.json();
      if (j?.error) {
        if (isRateLimit(j.error)) { bench(url); return { url, ok: false, down: true }; }
        return { url, ok: false, code: Number(j.error.code), message: String(j.error.message ?? "") };
      }
      if (j?.result === undefined) return { url, ok: false, down: true };
      return { url, ok: true, v: j.result as T };
    } catch {
      return { url, ok: false, down: true };
    }
  }));
}

export const selector = (name: string) => hash.getSelectorFromName(name);

/** starknet_call at "latest" (contract errors throw StarknetRpcError). */
export async function snCall(contract: string, entry: string, calldata: (string | bigint | number)[] = [], block: string | { block_number: number } = "latest"): Promise<string[]> {
  return snRpc<string[]>("starknet_call", {
    request: { contract_address: hexFelt(BigInt(contract)), entry_point_selector: selector(entry), calldata: calldata.map((x) => hexFelt(BigInt(x))) },
    block_id: block,
  });
}

/** The account's next nonce, or null when the account is not deployed (error 20). */
export async function snNonce(account: string): Promise<bigint | null> {
  try {
    return BigInt(await snRpc<string>("starknet_getNonce", { block_id: "pre_confirmed", contract_address: hexFelt(BigInt(account)) }));
  } catch (e) {
    if (e instanceof StarknetRpcError && e.code === 20) return null;
    // Older nodes: "pre_confirmed" unknown -> latest.
    if (e instanceof StarknetRpcError && e.code !== 20) {
      try {
        return BigInt(await snRpc<string>("starknet_getNonce", { block_id: "latest", contract_address: hexFelt(BigInt(account)) }));
      } catch (e2) {
        if (e2 instanceof StarknetRpcError && e2.code === 20) return null;
        throw e2;
      }
    }
    throw e;
  }
}
