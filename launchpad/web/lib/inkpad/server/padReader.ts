import "server-only";
// The pad's history (lib/inkpad/padHistory.ts) read from Ink's own nodes, and its finished stretches kept by the host.
// Measured 2026-12-22: the log node answers 9,000 blocks a call for 3,000 tokens at once, 20 calls a second, and writes
// each block's time on its logs; Ink's explorer refuses servers altogether.
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { unstable_cache } from "next/cache";
import { workAsyncStorage } from "next/dist/server/app-render/work-async-storage.external";
import { workUnitAsyncStorage } from "next/dist/server/app-render/work-unit-async-storage.external";
import { getAddress, parseAbi, type Address, type Hex } from "viem";
import { INKPAD } from "../site";
import { PAD_FORMAT, type PadLog, type PadPlaces, type PadPool, type PadToken } from "../padBook";
import { makePadHistory, type PadFilter, type PadKeeper, type PadSource } from "../padHistory";
import { padsOf } from "../../padWiring";
import { nodeIsOut } from "../nodes";
import { PAD_SEED } from "./padSeed.data";
import { behind } from "../../server/behind";
import { chainSaidNo } from "../../server/chainAnswer";
import { clientsFor } from "../../server/client";
import { mapLimited, MULTICALL3 } from "../../server/cache";
import { isRateLimitError } from "../../server/logSweep";
import { padContractSet } from "../../server/padActors";
import { chainWirings, padChainOfClients } from "../../server/padWiring";
import type { Trade } from "../../server/read";

const VENUE = parseAbi(["function hook() view returns (address)", "function poolManager() view returns (address)", "function quoteOf(address token) view returns (address)"]);
const PAD = parseAbi(["function tokenFeeBps() view returns (uint16)"]);
const hex = (n: number) => `0x${n.toString(16)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const theChain = () => clientsFor(INKPAD.chainKey);

const asked = (filter: PadFilter, from: number, to: number) => ({ method: "eth_getLogs", params: [{ ...filter, fromBlock: hex(from), toBlock: hex(to) }] }) as never;
/** Whether the nodes are away or over their limit, which more questions only make worse. (-32005 is also said of an answer
 *  that would be too long: `nodeIsOut` reads which it is.) */
const away = (e: unknown): boolean => nodeIsOut(e) || (isRateLimitError(e) && (e as { code?: number }).code !== -32005);

async function logs(filter: PadFilter, from: number, to: number): Promise<PadLog[]> {
  try {
    return (await theChain().logClient.request(asked(filter, from, to))) as unknown as PadLog[];
  } catch (e) {
    // (the line of nodes has asked each of them three times by now: they are left alone)
    if (away(e) || to - from < 500) throw e;
    // too much for one answer: half the blocks at a time
    const mid = Math.floor((from + to) / 2), a = await logs(filter, from, mid);
    return a.concat(await logs(filter, mid + 1, to));
  }
}

/** Each log node by itself. A test's own node stands alone: what it says is the chain. */
async function each(filter: PadFilter, from: number, to: number): Promise<(PadLog[] | null)[]> {
  const nodes = (theChain().logClient.transport as { transports?: readonly { request(q: never): Promise<unknown> }[] }).transports;
  if (!nodes?.length) { const got = await logs(filter, from, to); return [got, got]; }
  const ask = (n: (typeof nodes)[number]) => n.request(asked(filter, from, to)) as Promise<PadLog[]>;
  return Promise.all(nodes.map((n) => ask(n).catch(async (e) => {
    if (!away(e) || (e as Error).name === "TimeoutError") return null;
    await sleep(1_000);
    return ask(n).catch(() => null);
  })));
}

async function places(): Promise<PadPlaces> {
  const c = theChain(), chain = padChainOfClients(c), wired = await chainWirings(c);
  // (a pad left out here would leave its trades out of what is kept for good)
  if (wired.length !== padsOf(chain).length) throw new Error("a pad's parts did not read");
  const venues = wired.map((w) => w.router);
  const [parts, rates] = await Promise.all([
    Promise.all(venues.map((address) => Promise.all([
      c.publicClient.readContract({ address, abi: VENUE, functionName: "hook" }),
      c.publicClient.readContract({ address, abi: VENUE, functionName: "poolManager" }),
    ]))),
    // (a pad from before the setting refuses the question)
    Promise.all(wired.map((w) => c.publicClient.readContract({ address: w.pad, abi: PAD, functionName: "tokenFeeBps" }).catch((e) => { if (chainSaidNo(e)) return 0; throw e; }))),
  ]);
  const low = (l: readonly string[]) => l.map((a) => a.toLowerCase());
  const pads = low(wired.map((w) => w.pad)), pms = [...new Set(low(parts.map((x) => x[1])))];
  if (pms.length !== 1) throw new Error("the pads trade in different pool managers");
  const hooks = low(parts.map((x) => x[0]));
  return { pads: new Set(pads), venues: new Set(low(venues)), pm: pms[0], hooks: new Set(hooks), baseDecimals: c.baseDecimals, rates: new Map(pads.map((pad, i) => [pad, rates[i]])), ours: new Set([...padContractSet(c.cfg), ...pads, ...low(venues), ...hooks]) };
}

async function pairs(pools: { id: string; token: string; venue: string }[]): Promise<Map<string, PadPool>> {
  const c = theChain();
  const quotes = await c.publicClient.multicall({ allowFailure: false, multicallAddress: MULTICALL3, contracts: pools.map((x) => ({ address: x.venue as Address, abi: VENUE, functionName: "quoteOf" as const, args: [x.token as Address] as const })) });
  return new Map(pools.map((x, i) => {
    const quote = quotes[i].toLowerCase();
    if (/^0x0+$/.test(quote)) throw new Error("a pool without a pair coin");
    return [x.id, { token: x.token, isT0: BigInt(x.token) < BigInt(quote), decimals: c.quotes.find((q) => q.address.toLowerCase() === quote)?.decimals ?? c.baseDecimals }];
  }));
}

/** Kept in Next's own data cache: a file under `next start`, the shared store on Vercel, where it outlives both the server
 *  and the release. The routes that ask forbid caching, rightly: an old price is worse than none. A finished stretch of
 *  the chain cannot get old, so it is asked for outside the request and its rule. */
const TOO_BIG = 1_900_000; // the store takes 2 MB
const missing = new Error("not kept");
function kept(key: string, make: () => Promise<string>): Promise<string> {
  // (the function's own text is part of the store's key: given a fixed one, a new build still finds what the last one kept)
  const run = Object.assign(make, { toString: () => "ink-history" });
  return workAsyncStorage.exit(() => workUnitAsyncStorage.exit(() => unstable_cache(run, ["ink-history", key], { revalidate: false })()));
}
const keeper: PadKeeper = {
  async get(key) {
    // (what was finished when this copy of the site was made comes with it: a server that has never run answers at once)
    try { return inflateRawSync(Buffer.from(PAD_SEED[key] ?? (await kept(key, async () => { throw missing; })), "base64")).toString("utf8"); }
    catch (e) { if (e !== missing) console.warn("[ink] kept history unread:", (e as Error)?.message); return null; }
  },
  async put(key, text) {
    const small = deflateRawSync(text).toString("base64");
    if (small.length > TOO_BIG) return;
    try { await kept(key, async () => small); } catch (e) { console.warn("[ink] history not kept:", (e as Error)?.message); }
  },
};

/** The pad's history as Ink's nodes tell it, its finished stretches in `store` (also: design/pad/seed.mjs, which packs them). */
export function inkHistory(store: PadKeeper) {
  const c = theChain();
  const src: PadSource = {
    floor: Number(c.fromBlock), step: Number(c.logStep), places, logs, each, pairs,
    head: async () => Number(await c.logClient.getBlockNumber({ cacheTime: 0 })),
    times: async (blocks) => new Map(await mapLimited(blocks, 8, async (b) => [b, Number((await c.publicClient.getBlock({ blockNumber: BigInt(b) })).timestamp)] as [number, number])),
    signers: async (txs) => {
      const out = new Map<string, string>();
      await mapLimited(txs, 8, async (hash) => { try { out.set(hash, (await c.publicClient.getTransaction({ hash: hash as Hex })).from); } catch { /* left out: that trade's wallet reads "-" */ } });
      return out;
    },
  };
  return makePadHistory(src, store, { name: `${PAD_FORMAT}:${c.cfg.chainId}:${padsOf(padChainOfClients(c)).map((a) => a.toLowerCase()).sort().join(",")}`, goesOn: behind });
}
/** One for the whole server: the pages' code and the routes' each hold a copy of this file. */
const G = globalThis as { __inkHistory?: ReturnType<typeof makePadHistory> };
const theHistory = () => (G.__inkHistory ??= inkHistory(keeper));

/** When the chain was last read as a whole (ms), 0 when it was not yet. */
export const inkReadAt = (): number => G.__inkHistory?.readAt() ?? 0;
/** A reading begins now, unless there is a recent one: for an answer that has something else to find out first. */
export const inkReadAhead = (): void => void theHistory().read("").catch(() => {});

/** One token of the pad: launch, balances and trades. Null when it is not the pad's; throws when the chain did not answer. */
export async function inkToken(token: string, maxAgeMs = 2_000): Promise<(PadToken & { n: number }) | null> {
  const h = theHistory(), t = await h.read(token, maxAgeMs);
  // unknown to a reading that is a while old: it may have been launched since
  return t ?? (maxAgeMs > 1_000 ? h.read(token, 1_000) : null);
}

const names = new Map<string, string>();
const shown = (a: string): string => {
  if (!a) return "";
  let s = names.get(a);
  if (!s) { if (names.size > 20_000) names.clear(); names.set(a, (s = getAddress(a))); }
  return s;
};
const tapes = new Map<string, { n: number; rows: Trade[]; /** a wallet is still unread */ open: boolean }>();
/** Every trade of one of the pad's tokens, in the chain's own order, or null when it is not the pad's. `maxAgeMs` 0: as
 *  the chain is now, for a trade that has just landed. */
export async function inkTape(address: string, maxAgeMs?: number): Promise<Trade[] | null> {
  const token = address.toLowerCase(), t = await inkToken(token, maxAgeMs);
  if (!t) return null;
  const hit = tapes.get(token);
  if (hit && (hit.n === t.n || (!hit.open && hit.rows.length === t.trades.length && hit.rows[hit.rows.length - 1]?.txHash === t.trades[t.trades.length - 1]?.txHash))) return hit.rows;
  const rows: Trade[] = t.trades.map((x) => ({ ...x, trader: shown(x.trader) }));
  if (tapes.size > 1_000) tapes.clear();
  tapes.set(token, { n: t.n, rows, open: rows.some((x) => !x.trader) });
  return rows;
}
