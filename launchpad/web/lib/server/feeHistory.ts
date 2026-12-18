import "server-only";
import { decodeAbiParameters, getAddress, keccak256, toHex, type Address } from "viem";
import { distributedCreator, historyProgress, historySynced, levyFromTransfers, snCollected, snCurveLp, snCurveTrade, type HistSeg, type LevyToken, type XferLog } from "../feeHistory";
import type { ChainClients } from "./client";
import { kvLoad, kvSave } from "./kv";
import { isRateLimitError, logGate, rateLimitBackoffMs, searchDeployBlock } from "./logSweep";

/**
 * THE FEE-HISTORY INDEXER: creator fees PAID to date, built incrementally from chain logs and
 * checkpointed in the app's durable store (lib/server/kv.ts: KV in production, .data/ in local dev;
 * tests never call it). Pure decoding lives in lib/feeHistory.ts.
 *
 * EVM: one paced sweep per chain from the earliest watched launch's deploy block, in the chain's own
 * log window (`logStep`), through the chain's shared log gate (lib/server/logSweep.ts `logGate`: on
 * Arc every log sweep in the process shares one slot, 250 ms apart). Two getLogs per window:
 *   A  lockers + vaults:  FeesCollected, Distributed
 *   B  launch tokens + quote assets: Transfer FROM a launch pool or a LaunchRouter (the levies)
 * A token discovered later gets its own catch-up segment from ITS deploy block to where the main
 * sweep stood, so no block range is ever assumed empty. A window that fails is retried, never skipped:
 * the cursor only moves past blocks that answered.
 *
 * After the backfill it follows the head every minute, and stops 15 minutes after nobody asked.
 * Until every segment reaches the head, readers get `synced: false` and the page says "Syncing".
 */

const IDLE_MS = 15 * 60_000;
const STEP_BUDGET_MS = 25_000;
const RECENT = 40;

const T_FEES = keccak256(toHex("FeesCollected(address,uint256,uint256)"));
const T_DIST = keccak256(toHex("Distributed(uint256,uint256,uint256,uint256,uint256)"));
const T_XFER = keccak256(toHex("Transfer(address,address,uint256)"));

const lc = (a: string) => a.toLowerCase();
const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) && !/^0x0{40}$/i.test(a);
const pad32 = (a: string) => "0x" + a.slice(2).toLowerCase().padStart(64, "0");
const topicAddr = (t: string) => "0x" + t.slice(-40);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const big = (s: string | undefined) => BigInt(s ?? "0");

// ── EVM ────────────────────────────────────────────────────────────────────────────────────────

export interface EvmWatchToken { token: string; pool: string; quote: string; treasury: string; vault: string }
export interface EvmWatch { lockers: string[]; routers: string[]; tokens: EvmWatchToken[] }

export interface HistEvent { b: number; tx: string; k: "lp" | "vault"; a: [string, string] }
export interface EvmHist {
  v: 1;
  chain: string;
  segs: HistSeg[];
  head: string;
  step: string;
  /** token -> [amount0, amount1] collected from its LP lock, raw (split at read time). */
  lp: Record<string, [string, string]>;
  /** token -> [token, quote] the RewardsVault paid its creator (Distributed). */
  vault: Record<string, [string, string]>;
  /** token -> [token, quote] creator tax paid straight to a treasury that is not a vault. */
  levy: Record<string, [string, string]>;
  recent: Record<string, HistEvent[]>;
  at: number;
}

export interface HistView { synced: boolean; progress: number; head: string; at: number; error: string; state: EvmHist | null }

interface Run { running: boolean; lastAsk: number; watch: EvmWatch | null; state: EvmHist | null; loaded: boolean; error: string; bsDownUntil?: number }
const SYM = Symbol.for("launchpad.feeHistory.runs");
const runs: Map<string, Run> = ((globalThis as Record<symbol, unknown>)[SYM] as Map<string, Run>) ?? new Map();
(globalThis as Record<symbol, unknown>)[SYM] = runs;
const run = (key: string): Run => {
  let r = runs.get(key);
  if (!r) runs.set(key, (r = { running: false, lastAsk: 0, watch: null, state: null, loaded: false, error: "" }));
  return r;
};
const storeKey = (chain: string) => `fees:history:v1:${chain}`;

async function loadOnce(key: string, r: Run): Promise<void> {
  if (r.loaded) return;
  // bounded: a slow store must not stall the fees route; the loop loads again on its own
  const v = await Promise.race([kvLoad<unknown>(storeKey(key), null).catch(() => null), sleep(1500).then(() => undefined)]);
  if (v === undefined) return;
  r.loaded = true;
  if (!r.state && v && typeof v === "object" && (v as { v?: number }).v === 1) r.state = v as never;
}

function viewOf(r: Run): HistView {
  const st = r.state as EvmHist | null;
  if (!st) return { synced: false, progress: 0, head: "0", at: 0, error: r.error, state: null };
  const head = big(st.head);
  // no segments after a reconcile = nothing on this chain can pay fees yet: a complete (empty) history
  return { synced: historySynced(st.segs, head), progress: historyProgress(st.segs, head), head: st.head, at: st.at, error: r.error, state: st };
}

/** The chain's paid-fee history as indexed so far, and (re)start its indexer with this watch set. */
export async function evmHistory(c: ChainClients, watch: EvmWatch): Promise<HistView> {
  const key = c.cfg.key;
  const r = run(key);
  r.watch = watch;
  r.lastAsk = Date.now();
  await loadOnce(key, r);
  if (!r.running) {
    r.running = true;
    void evmLoop(c, r).finally(() => { r.running = false; });
  }
  return viewOf(r);
}

async function evmLoop(c: ChainClients, r: Run) {
  while (Date.now() - r.lastAsk < IDLE_MS) {
    try {
      if (!r.loaded) { await loadOnce(c.cfg.key, r); if (!r.loaded) { await sleep(5_000); continue; } }
      const caughtUp = await evmStep(c, r);
      r.error = "";
      if (caughtUp) await sleep(60_000);
    } catch (e) {
      r.error = String((e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? e).slice(0, 160);
      await sleep(20_000);
    }
  }
}

const deployMemo = new Map<string, bigint>();
async function deployBlockOf(c: ChainClients, token: string, head: bigint): Promise<bigint> {
  const k = `${c.cfg.key}:${lc(token)}`;
  const hit = deployMemo.get(k);
  if (hit !== undefined) return hit;
  const base = c.fromBlock;
  const hasCode = async (bn: bigint) => {
    const code = await c.publicClient.getCode({ address: token as Address, blockNumber: bn });
    return !!code && code !== "0x";
  };
  let at = base;
  try {
    if (!(await hasCode(base))) at = (await searchDeployBlock(base, head, hasCode)) ?? base;
  } catch {
    at = base; // a node that refuses historical reads: start at the pad's own deploy block
  }
  deployMemo.set(k, at);
  return at;
}

async function getLogsRetry(c: ChainClients, client: ChainClients["logClient"], params: { address: string[]; topics: (string | string[] | null)[]; fromBlock: bigint; toBlock: bigint }): Promise<RawLog[]> {
  const gate = logGate(c.cfg);
  for (let attempt = 0, tries = 2; ; attempt++) {
    try {
      return (await gate(() => client.request({
        method: "eth_getLogs",
        params: [{ address: params.address as Address[], topics: params.topics as never, fromBlock: toHex(params.fromBlock), toBlock: toHex(params.toBlock) }],
      }))) as RawLog[];
    } catch (e) {
      const limited = isRateLimitError(e);
      if (limited) tries = 12; // a shared per-IP limit: wait it out rather than stall the loop
      if (attempt >= tries - 1) throw e;
      await sleep(limited ? rateLimitBackoffMs(attempt) : 500);
    }
  }
}
interface RawLog { address: string; topics: string[]; data: string; blockNumber: string; transactionHash: string; logIndex: string }

function blankHist(chain: string, step: bigint): EvmHist {
  return { v: 1, chain, segs: [], head: "0", step: String(step), lp: {}, vault: {}, levy: {}, recent: {}, at: 0 };
}
const addPair = (m: Record<string, [string, string]>, k: string, a: bigint, b: bigint) => {
  const cur = m[k] ?? ["0", "0"];
  m[k] = [String(big(cur[0]) + a), String(big(cur[1]) + b)];
};
const remember = (st: EvmHist, token: string, e: HistEvent) => {
  const arr = st.recent[token] ?? [];
  arr.push(e);
  st.recent[token] = arr.slice(-RECENT);
};

/** One bounded slice of work. Returns true when every segment has reached the head. */
async function evmStep(c: ChainClients, r: Run): Promise<boolean> {
  const watch = r.watch!;
  const head = await c.publicClient.getBlockNumber();
  // Blockscout serves full-history logs in one call; everything else is held to the RPC's window.
  // A Blockscout that fails (down, or a bot challenge in front of it) is skipped for 10 minutes and the
  // chain's own RPC answers in its own window, as lib/server/read.ts falls back.
  const viaBlockscout = !!c.blockscout && !(r.bsDownUntil && Date.now() < r.bsDownUntil);
  const client = viaBlockscout ? c.logClient : c.blockscout ? c.publicClient : c.logClient;
  const baseStep = viaBlockscout ? 2_000_000n : c.logStep;
  const st: EvmHist = r.state ? (JSON.parse(JSON.stringify(r.state)) as EvmHist) : blankHist(c.cfg.key, baseStep);

  // ── reconcile: new launches get a catch-up segment from their own deploy block ──
  const known = new Set(st.segs.flatMap((s) => s.tokens));
  const fresh = watch.tokens.filter((t) => !known.has(lc(t.token)) && (isAddr(t.pool) || isAddr(t.vault)));
  if (fresh.length) {
    let from = head;
    for (const t of fresh) {
      const d = await deployBlockOf(c, t.token, head);
      if (d < from) from = d;
    }
    const main = st.segs.find((s) => s.until === null);
    const tokens = fresh.map((t) => lc(t.token));
    if (!main) st.segs.push({ tokens, from: String(from), cursor: String(from), until: null });
    else if (big(main.cursor) <= from) main.tokens.push(...tokens);
    else st.segs.push({ tokens, from: String(from), cursor: String(from), until: String(big(main.cursor) - 1n) });
  }
  // finished catch-ups join the head segment
  const main = st.segs.find((s) => s.until === null);
  if (main) {
    for (const s of st.segs.filter((x) => x.until !== null && big(x.cursor) > big(x.until!))) main.tokens.push(...s.tokens);
    st.segs = st.segs.filter((x) => x.until === null || big(x.cursor) <= big(x.until));
  }
  st.head = String(head);
  r.state = JSON.parse(JSON.stringify(st)); // readers see the segments (and 0% progress) at once
  if (!st.segs.length) {
    st.at = Date.now();
    r.state = st;
    return true;
  }

  const meta = new Map(watch.tokens.map((t) => [lc(t.token), t]));
  const lockers = watch.lockers.filter(isAddr).map(lc);
  const routers = new Set(watch.routers.filter(isAddr).map(lc));
  const started = Date.now();
  const step = viaBlockscout ? big(st.step) || baseStep : c.logStep;
  let windows = 0;

  while (Date.now() - started < STEP_BUDGET_MS) {
    const seg = st.segs.find((s) => s.until !== null) ?? st.segs.find((s) => s.until === null)!;
    const end = seg.until !== null ? big(seg.until) : head;
    const lo = big(seg.cursor);
    if (lo > end) break; // the head segment is at the head: caught up
    const hi = lo + step > end ? end : lo + step;
    const segTokens = seg.tokens.map((t) => meta.get(t)).filter((t): t is EvmWatchToken => !!t);
    const vaultTo = new Map(segTokens.filter((t) => isAddr(t.vault)).map((t) => [lc(t.vault), lc(t.token)]));
    const segSet = new Set(seg.tokens);
    // a launch whose tax receiver was not read this round would have its direct tax silently missed
    // for these blocks: scan nothing rather than scan wrong (the cursor stays put)
    if (segTokens.length !== seg.tokens.length || segTokens.some((t) => !isAddr(t.treasury) && !isAddr(t.vault))) throw new Error("a launch's tax receiver is unread");
    let logsA: RawLog[], logsB: RawLog[];
    try {
      const addrA = [...lockers, ...vaultTo.keys()];
      logsA = addrA.length ? await getLogsRetry(c, client, { address: addrA, topics: [[T_FEES, T_DIST]], fromBlock: lo, toBlock: hi }) : [];
      const froms = [...new Set([...segTokens.map((t) => t.pool).filter(isAddr).map(lc), ...routers])];
      const addrB = [...new Set([...segTokens.map((t) => lc(t.token)), ...segTokens.map((t) => t.quote).filter(isAddr).map(lc)])];
      logsB = froms.length && addrB.length ? await getLogsRetry(c, client, { address: addrB, topics: [T_XFER, froms.map(pad32)], fromBlock: lo, toBlock: hi }) : [];
    } catch (e) {
      // a window the node will not serve: narrow it (never below the chain's own window) and retry
      // next round. The cursor has not moved, so nothing is skipped.
      if (viaBlockscout) r.bsDownUntil = Date.now() + 10 * 60_000;
      else if (step > c.logStep) st.step = String(step / 2n > c.logStep ? step / 2n : c.logStep);
      if (windows) { st.at = Date.now(); r.state = st; await save(c.cfg.key, st); }
      throw e;
    }
    for (const l of logsA) {
      const t0 = l.topics[0];
      if (t0 === T_FEES && lockers.includes(lc(l.address))) {
        const token = lc(topicAddr(l.topics[1] ?? "0x"));
        if (!segSet.has(token)) continue;
        const [a0, a1] = decodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], l.data as `0x${string}`);
        addPair(st.lp, token, a0, a1);
        remember(st, token, { b: Number(l.blockNumber), tx: l.transactionHash, k: "lp", a: [String(a0), String(a1)] });
      } else if (t0 === T_DIST) {
        const token = vaultTo.get(lc(l.address));
        const d = token ? distributedCreator(l.data) : null;
        if (!token || !d) continue;
        addPair(st.vault, token, d[0], d[1]);
        if (d[0] || d[1]) remember(st, token, { b: Number(l.blockNumber), tx: l.transactionHash, k: "vault", a: [String(d[0]), String(d[1])] });
      }
    }
    const xfers: XferLog[] = logsB.filter((l) => l.topics[0] === T_XFER && l.topics.length >= 3).map((l) => ({
      address: lc(l.address), from: lc(topicAddr(l.topics[1])), to: lc(topicAddr(l.topics[2])), value: BigInt(l.data === "0x" ? 0 : l.data), tx: l.transactionHash, logIndex: Number(l.logIndex),
    }));
    const levyMeta = new Map<string, LevyToken>(segTokens.map((t) => [lc(t.token), { pool: isAddr(t.pool) ? lc(t.pool) : "", quote: lc(t.quote), treasury: isAddr(t.treasury) && !isAddr(t.vault) ? lc(t.treasury) : "" }]));
    for (const [token, v] of levyFromTransfers(xfers, levyMeta, routers)) addPair(st.levy, token, v.token, v.quote);
    seg.cursor = String(hi + 1n);
    windows++;
    if (windows % 10 === 0) { st.at = Date.now(); r.state = JSON.parse(JSON.stringify(st)); await save(c.cfg.key, st); }
  }
  st.at = Date.now();
  r.state = st;
  await save(c.cfg.key, st);
  return historySynced(st.segs, head);
}

async function save(chain: string, st: unknown) {
  await kvSave(storeKey(chain), st).catch(() => { /* the in-memory copy carries on; the next save retries */ });
}

/** What the indexer says a token's creator was paid (raw, per asset) and the platform's LP share. */
export function evmPaidOf(st: EvmHist, token: string, quote: string, split: (amount: bigint) => { creator: bigint; platform: bigint }) {
  const t = lc(token);
  const [a0, a1] = (st.lp[t] ?? ["0", "0"]).map(big);
  // v3 orders token0 < token1 by address
  const tokenIs0 = t < lc(quote);
  const lpTok = tokenIs0 ? a0 : a1, lpQuo = tokenIs0 ? a1 : a0;
  const sT = split(lpTok), sQ = split(lpQuo);
  const [vT, vQ] = (st.vault[t] ?? ["0", "0"]).map(big);
  const [yT, yQ] = (st.levy[t] ?? ["0", "0"]).map(big);
  return {
    creatorToken: sT.creator + vT + yT,
    creatorQuote: sQ.creator + vQ + yQ,
    platformToken: sT.platform,
    platformQuote: sQ.platform,
    parts: { lpToken: sT.creator, lpQuote: sQ.creator, vaultToken: vT, vaultQuote: vQ, taxToken: yT, taxQuote: yQ },
  };
}

// ── Starknet ───────────────────────────────────────────────────────────────────────────────────

export interface SnContract { address: string; kind: "v4" | "v5" | "fee" | "v7" | "curve" }
export interface SnHist {
  v: 1;
  contracts: Record<string, { from: number; cursor: number }>;
  head: number;
  /** token -> [creatorQuote, creatorToken, platformQuote, platformToken] raw */
  paid: Record<string, [string, string, string, string]>;
  /** events whose data did not match the layout, per token: that token's paid figure is not final */
  undecoded: Record<string, number>;
  at: number;
}

interface SnRun { running: boolean; lastAsk: number; contracts: SnContract[]; state: SnHist | null; loaded: boolean; error: string }
const SN_SYM = Symbol.for("launchpad.feeHistory.sn");
const snRun: SnRun = ((globalThis as Record<symbol, unknown>)[SN_SYM] as SnRun) ?? { running: false, lastAsk: 0, contracts: [], state: null, loaded: false, error: "" };
(globalThis as Record<symbol, unknown>)[SN_SYM] = snRun;

export interface SnHistView { synced: boolean; progress: number; at: number; error: string; state: SnHist | null }

function snView(): SnHistView {
  const st = snRun.state;
  if (!st) return { synced: false, progress: 0, at: 0, error: snRun.error, state: null };
  let total = 0, done = 0, all = true;
  for (const c of snRun.contracts) {
    const s = st.contracts[c.address];
    if (!s) { all = false; continue; }
    const span = Math.max(1, st.head - s.from + 1);
    total += span;
    done += Math.min(span, Math.max(0, s.cursor - s.from));
    if (s.cursor <= st.head) all = false;
  }
  return { synced: all && snRun.contracts.length > 0, progress: total ? done / total : 0, at: st.at, error: snRun.error, state: st };
}

export async function starknetHistory(contracts: SnContract[]): Promise<SnHistView> {
  snRun.contracts = contracts;
  snRun.lastAsk = Date.now();
  if (!snRun.loaded) {
    const v = await Promise.race([kvLoad<SnHist | null>(storeKey("starknet"), null).catch(() => null), sleep(1500).then(() => undefined)]);
    if (v !== undefined) { snRun.loaded = true; if (v && v.v === 1) snRun.state = v; }
  }
  if (!snRun.running && snRun.loaded) {
    snRun.running = true;
    void snLoop().finally(() => { snRun.running = false; });
  }
  return snView();
}

async function snLoop() {
  while (Date.now() - snRun.lastAsk < IDLE_MS) {
    try {
      const done = await snStep();
      snRun.error = "";
      if (done) await sleep(60_000);
    } catch (e) {
      snRun.error = String((e as Error)?.message ?? e).slice(0, 160);
      await sleep(20_000);
    }
  }
}

const SN_RANGE = 100_000;
async function snStep(): Promise<boolean> {
  const { snRpc, StarknetRpcError, selector } = await import("./starknet/rpc");
  const head = await snRpc<number>("starknet_blockNumber", []);
  const st: SnHist = snRun.state ? JSON.parse(JSON.stringify(snRun.state)) : { v: 1, contracts: {}, head: 0, paid: {}, undecoded: {}, at: 0 };
  st.head = head;
  const SEL = { collected: selector("Collected"), lp: selector("LpFeesCollected"), trade: selector("Trade") };
  const started = Date.now();
  for (const c of snRun.contracts) {
    if (!st.contracts[c.address]) {
      // the contract's deploy block: the first block where its class answers
      const hasCode = async (bn: bigint) => {
        try {
          await snRpc("starknet_getClassHashAt", { block_id: { block_number: Number(bn) }, contract_address: c.address });
          return true;
        } catch (e) {
          if (e instanceof StarknetRpcError) return false;
          throw e;
        }
      };
      const from = await searchDeployBlock(0n, BigInt(head), hasCode);
      if (from === null) continue; // unknown: never guess a start, ask again next round
      st.contracts[c.address] = { from: Number(from), cursor: Number(from) };
    }
    const s = st.contracts[c.address];
    while (s.cursor <= head && Date.now() - started < STEP_BUDGET_MS) {
      const to = Math.min(head, s.cursor + SN_RANGE - 1);
      // curve pad: its LP fee collections, and every trade (the creator fee is paid on each one)
      const keys = c.kind === "curve" ? [SEL.lp, SEL.trade] : [SEL.collected];
      let continuation: string | undefined;
      const evs: { keys: string[]; data: string[] }[] = [];
      do {
        const page = await snRpc<{ events: { keys: string[]; data: string[] }[]; continuation_token?: string }>("starknet_getEvents", {
          filter: { address: c.address, keys: [keys], from_block: { block_number: s.cursor }, to_block: { block_number: to }, chunk_size: 1000, ...(continuation ? { continuation_token: continuation } : {}) },
        });
        evs.push(...page.events);
        continuation = page.continuation_token;
      } while (continuation);
      for (const e of evs) {
        const p = c.kind === "curve" ? (BigInt(e.keys[0]) === BigInt(SEL.trade) ? snCurveTrade(e.keys, e.data) : snCurveLp(e.keys, e.data)) : snCollected(c.kind, e.keys, e.data);
        if (!p) {
          const k = e.keys[2] ?? e.keys[1] ?? "0x0";
          const t = "0x" + BigInt(k).toString(16).padStart(64, "0");
          st.undecoded[t] = (st.undecoded[t] ?? 0) + 1;
          continue;
        }
        const t = "0x" + BigInt(p.token).toString(16).padStart(64, "0");
        const cur = (st.paid[t] ?? ["0", "0", "0", "0"]).map(big);
        st.paid[t] = [String(cur[0] + p.creatorQuote), String(cur[1] + p.creatorToken), String(cur[2] + p.platformQuote), String(cur[3] + p.platformToken)];
      }
      s.cursor = to + 1;
    }
  }
  st.at = Date.now();
  snRun.state = st;
  await save("starknet", st);
  return snView().synced;
}

/** Tests / ops: the EVM address a topic word names. */
export const _test = { topicAddr: (t: string) => getAddress(topicAddr(t)), T_FEES, T_DIST, T_XFER };
