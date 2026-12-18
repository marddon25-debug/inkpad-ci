import "server-only";
// PUMP.FUN TAGS FOR THE HOLDER BOOK (owner 2026-12-12: "group pump.fun holders info from pump.fun itself"). Which holders
// are pump.fun Starknet accounts, from on-chain facts only (lib/starknet/pumpFun.ts): the class hash (PumpKeyAccount),
// a pump.fun trade of the token that landed in the account (rows "via pump.fun", no read of their own), or, for an
// account not deployed yet (no class to read: the owner's 0x0002ae84…39f3), the DepositPool's SwapForwarded /
// SellDeposited events of the token (scanned once per token from its launch block, POOL_PAGES_PER_BUILD ranges per
// build in the background, then only the new blocks). Class hashes are read once per account (shared cache,
// background RPC lane); pump.fun's public profile (username, linked EVM /
// Solana wallet) is fetched server-side, cached 1 h, coalesced, 3 s hard timeout, fail-soft. The book waits at most
// WAIT_MS for both; what isn't in yet is there on its next build.
import { LruMap } from "@/lib/lruMap";
import { PUMP_DEPOSIT_POOL, PUMP_EVENT_KEYS, pumpHow, pumpPartiesOf, pumpTraders, type PumpTag } from "@/lib/starknet/pumpFun";
import { makeClassCache, makeProfileCache } from "@/lib/starknet/pumpDetect";
import { isIntermediary } from "@/lib/starknet/realTrader";
import { rpcSlot, snBackground, snRpc, starknetNodes } from "./rpc";

const WAIT_MS = 2_500;
/** profiles fetched per build at most (pump.fun's API is asked politely; the rest come on later builds) */
const PROFILES_PER_BUILD = 60;

// RPC BUDGET (2026-12-12 live incident: u40 sent one ~1,500-address batch per build, and on a refusal the same batch to
// every next node, which spent every provider's rate limit and starved swap quotes). Now: at most CLASS_PER_MINUTE
// addresses a minute (whole server), CLASS_CHUNK per request, one node per chunk (a refused chunk waits for the next build), a short
// pause between chunks. Unread addresses stay unknown and are asked on later builds.
const CLASS_PER_MINUTE = 120; // one budget for the whole server (the cache reads in parallel groups)
const CLASS_CHUNK = 20;
const CLASS_GAP_MS = 250;
const budget = { at: 0, used: 0 };
function takeBudget(want: number): number {
  const t = Date.now();
  if (t - budget.at >= 60_000) { budget.at = t; budget.used = 0; }
  const n = Math.max(0, Math.min(want, CLASS_PER_MINUTE - budget.used));
  budget.used += n;
  return n;
}

async function readClasses(all: string[]): Promise<(string | null | undefined)[]> {
  const result: (string | null | undefined)[] = all.map(() => undefined);
  const nodes = starknetNodes();
  if (!nodes.length) return result;
  const take = takeBudget(all.length);
  for (let c = 0, n = 0; c < take; c += CLASS_CHUNK, n++) {
    const idx = Array.from({ length: Math.min(CLASS_CHUNK, take - c) }, (_, i) => c + i);
    const chunk = await readClassChunk(idx.map((i) => all[i]), nodes[n % nodes.length]);
    if (!chunk) break; // the node refused or failed: stop for this build, never cascade to the other nodes
    chunk.forEach((v, i) => { result[idx[i]] = v; });
    await new Promise((r) => setTimeout(r, CLASS_GAP_MS));
  }
  return result;
}

async function readClassChunk(addresses: string[], node: string): Promise<(string | null | undefined)[] | null> {
  const out: (string | null | undefined)[] = addresses.map(() => undefined);
  {
    const left = addresses.map((_, i) => i);
    try {
      const r = await rpcSlot(() => fetch(node, { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", signal: AbortSignal.timeout(8_000),
        body: JSON.stringify(left.map((i) => ({ jsonrpc: "2.0", id: i, method: "starknet_getClassHashAt", params: { block_id: "latest", contract_address: addresses[i] } }))) }));
      const j = (await r.json().catch(() => null)) as { id: number; result?: string; error?: { code?: number } }[] | null;
      if (Array.isArray(j)) for (const x of j) {
        if (typeof x?.id !== "number" || out[x.id] !== undefined) continue;
        if (typeof x.result === "string") out[x.id] = x.result;
        else if (Number(x.error?.code) === 20) out[x.id] = null; // Contract not found: not deployed (counterfactual)
      }
      if (!r.ok || !Array.isArray(j)) return null;
    } catch { return null; }
  }
  return out;
}

// ── the DepositPool's events per token (accounts not deployed yet) ──
/** blocks per getEvents call (under the 10k-block page some nodes cut at), and calls per build at most */
const POOL_RANGE = 9_000;
// (was 30 per build per token: the same global pool history re-read for every token; RPC budget, see CLASS_PER_MINUTE)
const POOL_PAGES_PER_BUILD = 3;
type PoolScan = { next: number; found: Set<string>; busy: Promise<void> | null };
const poolScans = new LruMap<string, PoolScan>(200);
type Ev = { from_address: string; keys: string[]; data: string[] };

async function scanRange(token: string, from: number, to: number, found: Set<string>): Promise<void> {
  // a full page inside the range: split it (continuation tokens are a node's own, never carried across nodes)
  const r = await snRpc<{ events: Ev[]; continuation_token?: string }>("starknet_getEvents", { filter: { address: PUMP_DEPOSIT_POOL, from_block: { block_number: from }, to_block: { block_number: to }, keys: [PUMP_EVENT_KEYS], chunk_size: 1000 } }, { timeoutMs: 15_000 });
  if (r.continuation_token && r.events.length >= 1000 && to > from) {
    const mid = (from + to) >> 1;
    await scanRange(token, from, mid, found);
    await scanRange(token, mid + 1, to, found);
    return;
  }
  for (const a of pumpPartiesOf(r.events, token)) found.add(a);
}

/** Advances the token's DepositPool scan (background lane, at most POOL_PAGES_PER_BUILD ranges); never throws. */
function advancePool(token: string, fromBlock: number): Promise<void> {
  let s = poolScans.get(token);
  if (!s) { s = { next: fromBlock, found: new Set(), busy: null }; poolScans.set(token, s); }
  if (s.busy) return s.busy;
  const st = s;
  st.busy = snBackground(async () => {
    const head = await snRpc<number>("starknet_blockNumber", []);
    for (let i = 0; i < POOL_PAGES_PER_BUILD && st.next <= head; i++) {
      const to = Math.min(head, st.next + POOL_RANGE - 1);
      await scanRange(token, st.next, to, st.found);
      st.next = to + 1;
    }
  }).catch(() => {}).finally(() => { st.busy = null; });
  return st.busy;
}

const classes = makeClassCache((a) => snBackground(() => readClasses(a)));
const profiles = makeProfileCache((url, init) => fetch(url, { ...init, cache: "no-store" }));

/** The pump.fun tag of each wallet (canonical key -> tag): `wallets` are the book's wallet rows, `trades` its tape. */
export async function pumpTags(wallets: readonly string[], trades: readonly { trader?: string | null; via?: string }[], key: (a: string) => string, pool?: { token: string; fromBlock: number | null }): Promise<Map<string, PumpTag>> {
  const via = pumpTraders(trades, key, (a) => isIntermediary(a));
  const all = [...new Set(wallets.map(key))];
  await Promise.race([classes.fill(all), new Promise((r) => setTimeout(r, WAIT_MS))]).catch(() => {});
  // undeployed accounts no trade row names: the DepositPool's events (only when there is such a holder)
  const felt = (a: string) => { try { return "0x" + BigInt(a).toString(16); } catch { return a; } };
  const undeployed = all.filter((k) => classes.get(k) === null && !via.has(k));
  if (undeployed.length && pool?.fromBlock != null) await Promise.race([advancePool(felt(pool.token), pool.fromBlock), new Promise((r) => setTimeout(r, WAIT_MS))]);
  const named = pool ? poolScans.get(felt(pool.token))?.found : undefined;
  const out = new Map<string, PumpTag>();
  for (const k of all) {
    const how = pumpHow({ classHash: classes.get(k), viaPump: via.has(k), poolEvent: !!named?.has(felt(k)) });
    if (how) out.set(k, { how });
  }
  // (never-asked first, then the stale ones)
  const keys = [...out.keys()].sort((a, b) => Number(profiles.get(a) !== undefined) - Number(profiles.get(b) !== undefined));
  await profiles.fill(keys, WAIT_MS, PROFILES_PER_BUILD).catch(() => {});
  for (const [k, t] of out) {
    const p = profiles.get(k);
    if (p) out.set(k, { ...t, ...p });
  }
  return out;
}
