import "server-only";
// Every token and every pool there is on Ink. The first 64 million blocks were read once and travel with the site
// (allTokens.data.ts); what was opened since is read from the chain's own logs, and each finished stretch of them is kept
// for good (keep.ts), so that a server that has just woken up asks for the last few hours only.
import { inflateRawSync } from "node:zlib";
import { parseAbi, type Address } from "viem";
import { INKPAD } from "../site";
import type { PoolKind, PoolRow, TokenRow } from "../market";
import { POOL_MANAGER } from "../swap/sim";
import { ETH } from "../swap/route";
import { clientsFor } from "../../server/client";
import { mapLimited, MULTICALL3 } from "../../server/cache";
import { ALL_TOKENS } from "./allTokens.data";
import { keepFor } from "./keep";
import { node, rootsAt } from "./poolState";

export interface Catalogue {
  /** the last block it knows */ head: number;
  token(address: string): TokenRow | undefined; poolsOf(address: string): readonly PoolRow[]; /** pools that something stands in */ living: readonly PoolRow[];
  all(): Iterable<TokenRow>; /** dollars behind a token when the list was made: only to order a search */ rank(address: string): number;
}
const file = (pools: Map<string, PoolRow[]>, p: PoolRow): void => { for (const c of [p.a, p.b]) { const l = pools.get(c); if (l) l.push(p); else pools.set(c, [p]); } };

let home: Catalogue | null = null;
/** The part that travels with the site. */
export function atHome(): Catalogue {
  if (home) return home;
  const all = inflateRawSync(Buffer.from(ALL_TOKENS, "base64")), first = 4 + all.readUInt32LE(0);
  const top = JSON.parse(all.toString("utf8", 4, first)) as { head: number; m: number; kinds: [PoolKind, string][]; types: [number, number, string][]; sizes: number[] };
  let at = first;
  const [addr, supply, dec, dep, age, names, kind, type, a, b, own] = top.sizes.map((n) => all.subarray(at, (at += n)));
  const tokens = new Map<string, TokenRow>(), rank = new Map<string, number>(), ids: string[] = [];
  names.toString("utf8").split("\u001e").forEach((line, i) => {
    const address = `0x${addr.toString("hex", 20 * i, 20 * i + 20)}`, [symbol, name] = line.split("\u001f"), units = supply.readDoubleLE(8 * i);
    ids.push(address);
    tokens.set(address, { address, symbol, name: name || symbol, decimals: dec[i], supply: units > 0 ? units : null, born: age.readUInt16LE(2 * i) * 1024 });
    if (dep[i]) rank.set(address, 2 ** (dep[i] / 8));
  });
  const pools = new Map<string, PoolRow[]>(), living: PoolRow[] = [], coin = (i: number) => (i === 65_535 ? ETH : ids[i]);
  for (let i = 0, owned = 0; i < top.m; i++) {
    const [k, maker] = top.kinds[kind[i] & 127], [fee, spacing, hooks] = top.types[type.readUInt16LE(2 * i)];
    const p: PoolRow = { kind: k, maker, a: coin(a.readUInt16LE(2 * i)), b: coin(b.readUInt16LE(2 * i)), fee, spacing, hooks, ...(k === "v4" ? {} : { at: `0x${own.toString("hex", 20 * owned, 20 * ++owned)}` }) };
    file(pools, p);
    if (kind[i] & 128) living.push(p);
  }
  return (home = { head: top.head, token: (t) => tokens.get(t), poolsOf: (t) => pools.get(t) ?? [], living, all: () => tokens.values(), rank: (t) => rank.get(t) ?? 0 });
}

// ------------------------------------------------------------------------------------------------------ what came later

const OPENED: Record<string, PoolKind> = {
  "0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438": "v4", // Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)
  "0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118": "v3", // PoolCreated(address,address,uint24,int24,address)
  "0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9": "v2", // PairCreated(address,address,address,uint256)
};
interface OpenLog { address: string; topics: string[]; data: string; blockNumber: string }
/** One of those logs as a pool; null when it says something else. */
export function poolIn(l: OpenLog): PoolRow | null {
  const kind = OPENED[l.topics[0]], coin = (i: number) => `0x${(l.topics[i] ?? "").slice(26)}`.toLowerCase(), w = (i: number) => l.data.slice(2 + 64 * i, 66 + 64 * i), int = (h: string) => Number(BigInt.asIntN(256, BigInt(`0x${h || "0"}`)));
  const ok = (p: PoolRow): PoolRow | null => ([p.a, p.b, p.at ?? p.hooks].every((x) => /^0x[0-9a-f]{40}$/.test(x)) ? p : null), base = { maker: l.address.toLowerCase(), born: Number(l.blockNumber) };
  if (kind === "v4") return ok({ kind, ...base, a: coin(2), b: coin(3), fee: Number(`0x${w(0)}`), spacing: int(w(1)), hooks: `0x${w(2).slice(24)}`, start: BigInt(`0x${w(3) || "0"}`).toString() });
  if (kind === "v3") return ok({ kind, ...base, a: coin(1), b: coin(2), fee: Number(l.topics[3]), spacing: int(w(0)), hooks: "", at: `0x${w(1).slice(24)}` });
  return kind ? ok({ kind, ...base, a: coin(1), b: coin(2), fee: 3000, spacing: 0, hooks: "", at: `0x${w(0).slice(24)}` }) : null;
}

const TOKEN = parseAbi(["function symbol() view returns (string)", "function name() view returns (string)", "function decimals() view returns (uint8)", "function totalSupply() view returns (uint256)"]);
const clean = (v: unknown, most: number) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, most);
/** Tokens by what they say of themselves. One that has no decimals is none and is left out. */
export async function namesOf(tokens: readonly { address: string; born: number }[]): Promise<TokenRow[]> {
  const out: TokenRow[] = [];
  for (let i = 0; i < tokens.length; i += 150) {
    const part = tokens.slice(i, i + 150);
    const said = await node().multicall({ multicallAddress: MULTICALL3, allowFailure: true, batchSize: 0, contracts: part.flatMap(({ address }) => (["symbol", "name", "decimals", "totalSupply"] as const).map((functionName) => ({ address: address as Address, abi: TOKEN, functionName }))) });
    // (a line that broke is no "this is not a token")
    const broke = said.find((r) => r.status === "failure" && /fetch|timed? ?out|HTTP request|rate limit/i.test(String((r.error as Error)?.message)));
    if (broke) throw broke.error;
    part.forEach((t, k) => { const [s, n, d, u] = said.slice(4 * k, 4 * k + 4).map((r) => (r.status === "success" ? r.result : null)); if (d !== null) out.push({ ...t, symbol: clean(s, 40), name: clean(n, 60) || clean(s, 40), decimals: Number(d), supply: u === null ? null : Number(u) / 10 ** Number(d) }); });
  }
  return out;
}

/** Ten hours, and a day. */
const SHORT = 36_000, DAY = 86_400;
interface Stretch { pools: PoolRow[]; tokens: TokenRow[] }
const kept = keepFor("pools");
const mine = (p: PoolRow) => p.maker === POOL_MANAGER.toLowerCase();

async function opened(from: number, to: number): Promise<PoolRow[]> {
  const step = Number(clientsFor(INKPAD.chainKey).logStep), starts: number[] = [], hex = (n: number) => `0x${n.toString(16)}`;
  for (let b = from; b <= to; b += step) starts.push(b);
  const logs = await mapLimited(starts, 3, async (b) => (await node("logs").request({ method: "eth_getLogs", params: [{ topics: [Object.keys(OPENED)], fromBlock: hex(b), toBlock: hex(Math.min(to, b + step - 1)) }] } as never)) as unknown as OpenLog[]);
  return logs.flat().map(poolIn).filter((p): p is PoolRow => !!p);
}
async function read(from: number, to: number, known: (t: string) => boolean): Promise<Stretch> {
  const pools = await opened(from, to), born = new Map<string, number>();
  for (const p of pools) for (const t of [p.a, p.b]) if (t !== ETH && !known(t) && !born.has(t)) born.set(t, p.born!);
  return { pools, tokens: await namesOf([...born].map(([address, b]) => ({ address, born: b }))) };
}
const memory = new Map<string, Stretch | number[]>();
async function hold<T extends Stretch | number[]>(key: string, make: () => Promise<T>): Promise<T> {
  const hit = memory.get(key) as T | undefined;
  if (hit) return hit;
  const text = await kept.get(key), got = text ? (JSON.parse(text) as T) : await make();
  memory.set(key, got);
  if (!text) await kept.put(key, JSON.stringify(got));
  return got;
}

let tip: { k: number; to: number; s: Stretch } | null = null;
let later: { at: number; now: Catalogue } | null = null, reading: Promise<Catalogue> | null = null;
/** Everything up to a minute ago. While it is read again the last one stands; when Ink does not answer, what the site brought
 *  with it. */
export function catalogue(maxAgeMs = 60_000): Promise<Catalogue> {
  if (later && Date.now() - later.at < maxAgeMs) return Promise.resolve(later.now);
  reading ??= grow().then((now) => { later = { at: Date.now(), now }; return now; }).finally(() => { reading = null; });
  const stands = () => later?.now ?? atHome();
  return Promise.race([reading, new Promise<Catalogue>((r) => setTimeout(() => r(stands()), later ? 1_500 : 6_000))]).catch(stands);
}
/** At most so many stretches are read for the first time in one go, the newest first: the next look finds them kept. */
const NEW_AT_ONCE = 6;
async function grow(): Promise<Catalogue> {
  const old = atHome(), head = Number(await node("logs").getBlockNumber({ cacheTime: 0 })), since = old.head + 1;
  const known = (t: string) => !!old.token(t), full = Math.max(0, Math.floor((head - 60 - since) / SHORT)), of = (k: number) => since + k * SHORT, name = (what: string, k: number) => `${old.head}:${what}:${k}`;
  let fresh = 0;
  const once = <T extends Stretch | number[]>(key: string, make: () => Promise<T>) => hold(key, () => { if (++fresh > NEW_AT_ONCE) throw new Error("later"); return make(); });
  const short = (k: number) => once(name("s", k), () => read(of(k), of(k + 1) - 1, known));
  // A pool that still changed hands on its second day goes on being looked at; most never do.
  const alive = (k: number, s: Stretch) => once(name("a", k), async () => {
    const own = s.pools.flatMap((p, i) => (mine(p) ? [{ p, i }] : [])), end = of(k + 1), [one, two] = await Promise.all([rootsAt(own.map((x) => x.p), end + DAY), rootsAt(own.map((x) => x.p), end + 2 * DAY)]);
    return own.flatMap(({ i }, n) => (two[n] > 0 && one[n] !== two[n] ? [i] : []));
  });
  const tokens = new Map<string, TokenRow>(), pools = new Map<string, PoolRow[]>(), living = old.living.slice();
  const add = (s: Stretch, on: ReadonlySet<number> | null) => {
    for (const t of s.tokens) if (!tokens.has(t.address)) tokens.set(t.address, t);
    s.pools.forEach((p, i) => { file(pools, p); if (p.kind === "v4" ? mine(p) && (!on || on.has(i)) : true) living.push(p); });
  };
  // the stretch that is still being written: only what came since the last look
  const newest = (async (): Promise<Stretch> => {
    if (tip?.k !== full || tip.to > head) tip = { k: full, to: of(full) - 1, s: { pools: [], tokens: [] } };
    const t = tip;
    if (head > t.to) { const seen = new Set(t.s.tokens.map((x) => x.address)), more = await read(t.to + 1, head, (a) => known(a) || seen.has(a)); t.s = { pools: [...t.s.pools, ...more.pools], tokens: [...t.s.tokens, ...more.tokens] }; t.to = head; }
    return t.s;
  })();
  newest.catch(() => {});
  const parts = await mapLimited(Array.from({ length: full }, (_, i) => full - 1 - i), 4, async (k) => {
    try { const s = await short(k); return [s, of(k + 1) + 2 * DAY < head ? new Set(await alive(k, s).catch(() => [] as number[])) : null] as const; } catch { return null; }
  });
  for (const x of parts) if (x) add(x[0], x[1]);
  add(await newest, null);
  return {
    head, living, rank: old.rank, token: (t) => old.token(t) ?? tokens.get(t), all: function* () { yield* tokens.values(); yield* old.all(); },
    poolsOf: (t) => { const l = pools.get(t); return l ? [...old.poolsOf(t), ...l] : old.poolsOf(t); },
  };
}
