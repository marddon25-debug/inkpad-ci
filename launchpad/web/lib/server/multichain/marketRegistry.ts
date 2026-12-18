import "server-only";
// MULTI-CHAIN TOKENS: the registry of remote markets the automatic setup created (lib/multichain/starknetSetup.ts),
// one shared KV list that the web (trade card, chart merge) and the keeper (auto-discovery, GET
// /api/multichain/markets) both read. Hand-listed markets stay in ORACLE_POOLS; a registry entry never overrides one
// (same chainId + pool: the hardcoded entry wins). A market is listed only once its inventory is in ("awaiting-push":
// paused, the keeper should push) and goes "live" when the setup unpauses it after the keeper's first fresh push.
import { kvMutate, kvRead } from "../kv";
import { ORACLE_POOLS, type OraclePoolEntry } from "../../multichain/oraclePools";

export type MarketStatus = "awaiting-push" | "live" | "paused";
export interface RegisteredMarket extends OraclePoolEntry {
  status: MarketStatus;
  /** the home pool's v4 key (what the keeper replays fills on) */
  homeKey?: { currency0: string; currency1: string; fee: number; tickSpacing: number; hooks: string };
  limits: { maxAgeS: number };
  updatedAt: number;
}
interface Registry { v: 1; markets: RegisteredMarket[] }

const KEY = "multichain:markets:v1";
const empty = (): Registry => ({ v: 1, markets: [] });
const same = (a: { chainId: number; pool: string }, b: { chainId: number; pool: string }) => a.chainId === b.chainId && BigInt(a.pool) === BigInt(b.pool);

export async function listMarkets(): Promise<RegisteredMarket[]> {
  const r = await kvRead<Registry>(KEY, empty());
  return (r.v?.markets ?? []).filter((m) => !ORACLE_POOLS.some((p) => same(p, m)));
}

/** Add or update a market (keyed by chainId + pool). Idempotent. */
export async function upsertMarket(m: Omit<RegisteredMarket, "updatedAt">, now = Date.now()): Promise<void> {
  await kvMutate<Registry, void>(KEY, empty, (cur) => {
    const prev = cur.markets.find((x) => same(x, m));
    const markets = cur.markets.filter((x) => !same(x, m));
    // the first scan block stays (a moving fromBlock reads as a changed market to the keeper)
    markets.push({ ...m, ...(prev?.fromBlock != null ? { fromBlock: prev.fromBlock } : {}), updatedAt: now });
    return { next: { v: 1, markets }, result: undefined };
  });
}

/** This token's registered markets a page should offer (live ones). */
export async function marketsFor(home: number, homeToken: string): Promise<OraclePoolEntry[]> {
  const t = homeToken.toLowerCase();
  // tradable only: a market awaiting its first push is paused on chain, so a page never offers it
  const reg = (await listMarkets()).filter((m) => m.home === home && m.homeToken.toLowerCase() === t && m.status === "live");
  return reg.map(({ status: _s, limits: _l, updatedAt: _u, ...e }) => e);
}

/** Every remote market the server knows: ORACLE_POOLS (hand-listed, win on a clash) + the registry's non-paused ones.
 *  Each keeps `keeper` (whose home trades are the replays). */
export async function allMarkets(): Promise<OraclePoolEntry[]> {
  const reg = (await listMarkets()).filter((m) => m.status !== "paused");
  return [...ORACLE_POOLS, ...reg];
}
