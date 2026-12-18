import "server-only";
// Live market data and live holder state for the tokenized stocks in lib/stocks.ts.
//
// Prices are read, never made up: Robinhood Chain from DexScreener's pairs of each token (the
// deepest pair the token is the BASE of sets the price and 24h change), Solana from Jupiter's
// token API. A source that does not answer leaves the field null - the page shows a dash, not a
// stale or invented number. Holder state (balances, issuer pause, a frozen account) is read from
// the chain on every request, never cached.
import { parseAbi, getAddress, isAddress, type Address } from "viem";
import { STOCKS, PAY_ASSETS, stockKey, type Stock } from "@/lib/stocks";
import { SOL_RPCS } from "./starknet/srcswap";
import { clientsFor } from "./client";

export interface StockMarket {
  priceUsd: number | null;
  change24h: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  /** The pool the chart reads (GeckoTerminal OHLCV), when one is known. */
  pool?: string;
}

const EMPTY: StockMarket = { priceUsd: null, change24h: null, liquidityUsd: null, volume24hUsd: null };
const TTL = 90_000;
const num = (v: unknown): number | null => { const n = Number(v); return Number.isFinite(n) ? n : null; };

// ── Robinhood Chain: DexScreener, one request per token (its batch endpoint caps the PAIRS it
// returns at 30 in total, which silently drops most tokens of a batch) ─────────────────────────
interface DsPair { pairAddress: string; labels?: string[]; baseToken: { address: string }; quoteToken: { address: string; symbol: string }; priceUsd?: string; priceChange?: { h24?: number }; liquidity?: { usd?: number }; volume?: { h24?: number } }

async function dsPairs(chain: "robinhood" | "solana", address: string): Promise<DsPair[] | null> {
  try {
    const r = await fetch(`https://api.dexscreener.com/token-pairs/v1/${chain}/${address}`, { cache: "no-store", signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const j = await r.json();
    return Array.isArray(j) ? (j as DsPair[]) : null;
  } catch {
    return null;
  }
}

/** Market numbers from a token's DexScreener pairs: price/change from the deepest pair the token
 *  is the base of; liquidity and volume summed over those pairs; the chart pool prefers a plain
 *  pool address (v2/v3, which GeckoTerminal charts) over a v4 pool id. */
export function marketFromPairs(address: string, pairs: DsPair[], solana: boolean): StockMarket {
  const same = (a: string) => (solana ? a === address : a.toLowerCase() === address.toLowerCase());
  const base = pairs.filter((p) => same(p.baseToken?.address ?? "") && num(p.priceUsd) && (p.liquidity?.usd ?? 0) > 0)
    .sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
  if (!base.length) return EMPTY;
  const top = base[0];
  const plain = base.find((p) => (solana ? true : /^0x[0-9a-fA-F]{40}$/.test(p.pairAddress)));
  return {
    priceUsd: num(top.priceUsd),
    change24h: num(top.priceChange?.h24),
    liquidityUsd: base.reduce((s, p) => s + (p.liquidity?.usd ?? 0), 0),
    volume24hUsd: base.reduce((s, p) => s + (p.volume?.h24 ?? 0), 0),
    pool: (plain ?? top).pairAddress,
  };
}

// ── Solana: Jupiter's token API, 100 mints a request ───────────────────────────────────────
interface JupToken { id: string; usdPrice?: number; liquidity?: number; stats24h?: { priceChange?: number; buyVolume?: number; sellVolume?: number } }

async function jupTokens(mints: string[]): Promise<Map<string, JupToken> | null> {
  const out = new Map<string, JupToken>();
  let any = false;
  for (let i = 0; i < mints.length; i += 100) {
    try {
      const r = await fetch(`https://lite-api.jup.ag/tokens/v2/search?query=${mints.slice(i, i + 100).join(",")}`, { cache: "no-store", signal: AbortSignal.timeout(8000) });
      if (!r.ok) continue;
      const j = await r.json();
      if (!Array.isArray(j)) continue;
      any = true;
      for (const t of j as JupToken[]) out.set(t.id, t);
    } catch { /* this batch stays unread */ }
  }
  return any ? out : null;
}

async function pool<T, R>(items: T[], n: number, f: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await f(items[k]); } }));
  return out;
}

let cache: { at: number; data: Map<string, StockMarket> } | null = null;
let inflight: Promise<Map<string, StockMarket>> | null = null;

async function refresh(): Promise<Map<string, StockMarket>> {
  const prev = cache?.data ?? new Map<string, StockMarket>();
  const out = new Map<string, StockMarket>();
  const rh = STOCKS.filter((s) => s.chain === "robinhood");
  const sol = STOCKS.filter((s) => s.chain === "solana");
  const [rhPairs, jup] = await Promise.all([pool(rh, 6, (s) => dsPairs("robinhood", s.address)), jupTokens(sol.map((s) => s.address))]);
  rh.forEach((s, i) => {
    const p = rhPairs[i];
    // An unanswered token keeps its last READ value (marked by its age in the response), never a guess.
    out.set(stockKey(s), p ? marketFromPairs(s.address, p, false) : prev.get(stockKey(s)) ?? EMPTY);
  });
  for (const s of sol) {
    const t = jup?.get(s.address);
    const old = prev.get(stockKey(s));
    out.set(stockKey(s), t
      ? { priceUsd: num(t.usdPrice), change24h: num(t.stats24h?.priceChange), liquidityUsd: num(t.liquidity), volume24hUsd: t.stats24h ? (t.stats24h.buyVolume ?? 0) + (t.stats24h.sellVolume ?? 0) : null, pool: old?.pool }
      : old ?? EMPTY);
  }
  cache = { at: Date.now(), data: out };
  return out;
}

export async function stockMarkets(): Promise<{ at: number; data: Map<string, StockMarket> }> {
  if (cache && Date.now() - cache.at < TTL) return cache;
  inflight ??= refresh().finally(() => { inflight = null; });
  // A stale table answers at once while the refresh runs; the first request waits for it.
  if (cache) { void inflight; return cache; }
  await inflight;
  return cache!;
}

const poolCache = new Map<string, { at: number; m: StockMarket }>();
/** One stock's market, with the chart pool resolved (Solana needs a DexScreener read for it). */
export async function stockMarket(s: Stock): Promise<StockMarket> {
  const all = (await stockMarkets()).data.get(stockKey(s)) ?? EMPTY;
  if (s.chain === "robinhood" || all.pool) return all;
  const hit = poolCache.get(s.address);
  if (hit && Date.now() - hit.at < 10 * 60_000) return { ...all, pool: hit.m.pool };
  const pairs = await dsPairs("solana", s.address);
  const m = pairs ? marketFromPairs(s.address, pairs, true) : EMPTY;
  if (m.pool) poolCache.set(s.address, { at: Date.now(), m });
  return { ...all, pool: m.pool };
}

// ── Live holder state ───────────────────────────────────────────────────────────────────────
export interface StockState {
  /** The issuer has paused every transfer: nothing can be bought or sold. */
  paused: boolean | null;
  /** The holder's token account is frozen by the issuer (Solana). */
  frozen: boolean;
  /** Raw balances: the stock, then each pay asset (same order as PAY_ASSETS[chain]). Null = unread. */
  stock: string | null;
  /** The stock balance as the issuer's UI shows it (Solana scaled-UI multiplier applied). */
  stockUi: string | null;
  pay: (string | null)[];
}

const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function paused() view returns (bool)"]);

async function solPost<T>(method: string, params: unknown[]): Promise<T | null> {
  for (const url of SOL_RPCS()) {
    try {
      const r = await fetch(url, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(6000) });
      const j = (await r.json()) as { result?: T };
      if (j && "result" in j) return j.result as T;
    } catch { /* next endpoint */ }
  }
  return null;
}

export const isSolAddress = (a: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a);

type ParsedTokenAccount = { account: { data: { parsed: { info: { state?: string; tokenAmount: { amount: string; uiAmountString?: string } } } } } };

async function solTokenBalance(owner: string, mint: string): Promise<{ raw: string; ui: string; frozen: boolean } | null> {
  const r = await solPost<{ value?: ParsedTokenAccount[] }>("getTokenAccountsByOwner", [owner, { mint }, { encoding: "jsonParsed", commitment: "confirmed" }]);
  if (!r || !Array.isArray(r.value)) return null;
  let raw = 0n, ui = 0, frozen = false;
  for (const a of r.value) {
    const i = a.account.data.parsed.info;
    raw += BigInt(i.tokenAmount.amount ?? "0");
    ui += Number(i.tokenAmount.uiAmountString ?? 0);
    if (i.state === "frozen") frozen = true;
  }
  return { raw: raw.toString(), ui: String(ui), frozen };
}

export async function stockState(s: Stock, owner: string | null): Promise<StockState> {
  if (s.chain === "robinhood") {
    const who = owner && isAddress(owner) ? (getAddress(owner) as Address) : null;
    const token = getAddress(s.address);
    // The app's own Robinhood client: its RPC policy is the one production reads already use.
    const rhClient = clientsFor("robinhood").publicClient;
    const [paused, bal, ...pay] = await Promise.all([
      rhClient.readContract({ address: token, abi: ERC20, functionName: "paused" }).catch(() => null),
      who ? rhClient.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [who] }).then(String).catch(() => null) : Promise.resolve(null),
      ...PAY_ASSETS.robinhood.map((p) => !who ? Promise.resolve(null)
        : p.native ? rhClient.getBalance({ address: who }).then(String).catch(() => null)
        : rhClient.readContract({ address: getAddress(p.address), abi: ERC20, functionName: "balanceOf", args: [who] }).then(String).catch(() => null)),
    ]);
    return { paused: paused as boolean | null, frozen: false, stock: bal, stockUi: bal, pay: pay as (string | null)[] };
  }
  const who = owner && isSolAddress(owner) ? owner : null;
  const mintInfo = solPost<{ value?: { data?: { parsed?: { info?: { extensions?: { extension: string; state: { paused?: boolean } }[] } } } } }>("getAccountInfo", [s.address, { encoding: "jsonParsed", commitment: "confirmed" }]);
  const [mint, held, ...pay] = await Promise.all([
    mintInfo,
    who ? solTokenBalance(who, s.address) : Promise.resolve(null),
    ...PAY_ASSETS.solana.map((p) => !who ? Promise.resolve(null)
      : p.native ? solPost<{ value?: number }>("getBalance", [who, { commitment: "confirmed" }]).then((r) => (typeof r?.value === "number" ? String(r.value) : null))
      : solTokenBalance(who, p.address).then((b) => b?.raw ?? null)),
  ]);
  const ext = mint?.value?.data?.parsed?.info?.extensions;
  const pausable = ext?.find((e) => e.extension === "pausableConfig");
  return {
    paused: ext ? !!pausable?.state?.paused : null,
    frozen: !!held?.frozen,
    stock: held?.raw ?? null,
    stockUi: held?.ui ?? null,
    pay: pay as (string | null)[],
  };
}
