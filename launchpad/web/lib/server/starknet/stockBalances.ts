import "server-only";
import { hash } from "starknet";
import { fromU256, hexFelt, snAddress } from "../../starknet/encode";
import { SN_USDC } from "../../starknet/stockRoute";
import { selector, snRpc } from "./rpc";
import { stockRouteBConfig } from "./stockRouteB";

// The stocks page's balances (owner 2026-12-14: "load balance from wallet to stock page almost instantly"): USDC and
// every S- token of route B, read in ONE multicall. The wallet-wide reader (tokens.ts balancesOf) also reads every
// launch and up to 150 other-pad tokens: ~6 s cold, which the trade box waited for. Only config tokens are read, so a
// caller can't make this read anything else. A read that fails answers `unknown` for every token (never a zero).

const MULTICALL = "0x01a33330996310a1e3fa1df5b16c1e07f0491fdd20c441126e02613b948f0225";
export const STOCK_BAL_CACHE_MS = 3_000;
export const BAL_BLOCK = "pre_confirmed";
export interface StockHolding { address: string; symbol: string; decimals: number; raw: string }
export interface StockBalances { block: number; holdings: StockHolding[]; unknown?: string[] }

/** USDC first, then S-USDG and every S- stock (the route's config). */
export function stockBalanceTokens(): Omit<StockHolding, "raw">[] {
  const c = stockRouteBConfig();
  const out: Omit<StockHolding, "raw">[] = [{ address: snAddress(SN_USDC), symbol: "USDC", decimals: 6 }];
  if (!c) return out;
  out.push({ address: snAddress(c.usdg.sToken), symbol: "S-USDG", decimals: 6 });
  for (const s of Object.values(c.stocks)) out.push({ address: snAddress(s.sToken), symbol: s.symbol.startsWith("S-") ? s.symbol : `S-${s.symbol}`, decimals: 18 });
  return out;
}

const cache = new Map<string, { at: number; p: Promise<StockBalances> }>();
export function stockBalances(owner: string, now = Date.now()): Promise<StockBalances> {
  const o = snAddress(owner);
  if (!o) return Promise.reject(Object.assign(new Error("not a Starknet address"), { status: 400 }));
  const hit = cache.get(o);
  if (hit && now - hit.at < STOCK_BAL_CACHE_MS) return hit.p;
  const p = read(o);
  cache.set(o, { at: now, p });
  p.catch(() => { if (cache.get(o)?.p === p) cache.delete(o); }); // a failed read is never shared
  if (cache.size > 2_000) for (const [k, v] of cache) if (now - v.at >= STOCK_BAL_CACHE_MS) cache.delete(k);
  return p;
}

async function read(o: string): Promise<StockBalances> {
  const ts = stockBalanceTokens(), sel = selector("balance_of");
  const calldata = [hexFelt(ts.length), ...ts.flatMap((t) => [hexFelt(BigInt(t.address)), sel, "0x1", hexFelt(BigInt(o))])];
  const request = { contract_address: MULTICALL, entry_point_selector: hash.getSelectorFromName("aggregate"), calldata };
  // owner 2026-12-16 "it got delivered less than that time, but the dapp is a bit slow": the block being built shows a
  // delivery several seconds before the last closed block does (measured: 2 blocks ahead). A node that can't read it
  // answers from the closed block; the page's block stamp never lets that older answer replace a newer one.
  const r = await snRpc<string[]>("starknet_call", { request, block_id: BAL_BLOCK }).catch(() => snRpc<string[]>("starknet_call", { request, block_id: "latest" }));
  return decodeAggregate(r, ts);
}

/** aggregate -> [block, n, (len, ...ret)*]; a short or odd answer leaves the rest unknown. */
export function decodeAggregate(r: readonly string[], ts: Omit<StockHolding, "raw">[]): StockBalances {
  const n = Number(BigInt(r[1] ?? "0"));
  const holdings: StockHolding[] = [], unknown: string[] = [];
  let i = 2;
  ts.forEach((t, k) => {
    const len = k < n && r[i] !== undefined ? Number(BigInt(r[i])) : -1;
    const ret = len >= 0 ? r.slice(i + 1, i + 1 + len) : [];
    if (len < 1 || ret.length !== len) { unknown.push(t.address); return; }
    i += 1 + len;
    holdings.push({ ...t, raw: (ret.length >= 2 ? fromU256(ret[0], ret[1]) : BigInt(ret[0])).toString() });
  });
  return { block: Number(BigInt(r[0] ?? "0")), holdings, ...(unknown.length ? { unknown } : {}) };
}
