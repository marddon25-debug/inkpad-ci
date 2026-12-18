import "server-only";
// Reads for the stock liquidity page (launchpad/docs/STOCK_LIQUIDITY_DESIGN.md). Read only: this module never builds,
// signs or sends anything. One pool is read at a time (the stock the page shows), shared for POOL_TTL_MS, so the page
// costs two calls every ten seconds however many people have it open.
import { EKUBO } from "@/lib/starknet/constants";
import { hexFelt, u256 } from "@/lib/starknet/encode";
import { boundsFelts, decodePoolPrice, decodePosition, indexedPositions, keyFelts, mergeSaved, mintedPositionId, moveIsFree, rawOfSqrtRatio, rawPriceOfUsd, sqrtRatioOfRaw, stockPoolKey, usdOfRawPrice, type ReceiptEventLike, type SavedPosition } from "@/lib/starknet/stockLiquidity";
import { filledOut, quoteFelts, type FillSide } from "@/lib/starknet/stockPoolFill";
import { snCall, snRpc } from "./rpc";
import { stockRouteBConfig } from "./stockRouteB";

export const POOL_TTL_MS = 10_000;
export interface PoolWire { ticker: string; initialized: boolean; priceUsd: number | null; tick: number | null; liquidity: string | null }
export interface PositionWire { id: string; ticker: string; lower: number; upper: number; mine: boolean | null; priceUsd: number | null; liquidity: string; stockRaw: string; usdcRaw: string; feesStockRaw: string; feesUsdcRaw: string }

function stockOf(ticker: string) {
  const s = stockRouteBConfig()?.stocks[ticker];
  if (!s) throw Object.assign(new Error("Unknown stock."), { status: 400 });
  return { ticker, sToken: s.sToken, decimals: s.decimals };
}

const pools = new Map<string, { at: number; p: Promise<PoolWire> }>();
export function poolState(ticker: string, now = Date.now()): Promise<PoolWire> {
  const s = stockOf(ticker), hit = pools.get(ticker);
  if (hit && now - hit.at < POOL_TTL_MS) return hit.p;
  const key = keyFelts(stockPoolKey(s.sToken));
  const p = (async (): Promise<PoolWire> => {
    const px = decodePoolPrice(await snCall(EKUBO.core, "get_pool_price", key));
    if (!px) throw new Error("pool price unreadable");
    if (!px.initialized) return { ticker, initialized: false, priceUsd: null, tick: null, liquidity: "0" };
    // a liquidity read that fails is "unknown" (null), never zero
    const liq = await snCall(EKUBO.core, "get_pool_liquidity", key).then((r) => BigInt(r[0]).toString(), () => null);
    return { ticker, initialized: true, priceUsd: usdOfRawPrice(rawOfSqrtRatio(px.sqrtRatio), s), tick: px.tick, liquidity: liq };
  })();
  pools.set(ticker, { at: now, p });
  p.catch(() => { if (pools.get(ticker)?.p === p) pools.delete(ticker); });
  return p;
}

/** Would moving this pool to `usd` a share trade anything? Asked of the chain (the router's own view), only for a pool
 *  the page read as empty and off the market price. true = free (no liquidity anywhere on the way), false = not free,
 *  null = unread. Shared 10 s per stock and price (to the cent). */
const frees = new Map<string, { at: number; p: Promise<boolean | null> }>();
export function resetIsFree(ticker: string, usd: number, now = Date.now()): Promise<boolean | null> {
  const s = stockOf(ticker);
  if (!(usd > 0) || !Number.isFinite(usd)) return Promise.resolve(null);
  const ck = `${ticker}:${usd.toFixed(2)}`, hit = frees.get(ck);
  if (hit && now - hit.at < POOL_TTL_MS) return hit.p;
  const p = (async () => {
    try { return moveIsFree(await snCall(EKUBO.router, "get_delta_to_sqrt_ratio", [...keyFelts(stockPoolKey(s.sToken)), ...u256(sqrtRatioOfRaw(rawPriceOfUsd(usd, s)))])); } catch { return null; }
  })();
  frees.set(ck, { at: now, p });
  if (frees.size > 500) for (const [k, v] of frees) if (now - v.at >= POOL_TTL_MS) frees.delete(k);
  return p;
}

/** What the pool pays out for exactly `amount` in (the venue router's own quote view), for the trade box's instant path.
 *  null = no pool, nothing in range, too thin for the whole amount, or unread: the box then keeps its normal route.
 *  Shared 3 s per trade; an unopened or empty pool costs no quote call at all (poolState, 10 s). */
export const QUOTE_TTL_MS = 3_000;
const quotes = new Map<string, { at: number; p: Promise<string | null> }>();
export function poolQuote(ticker: string, side: FillSide, amount: bigint, now = Date.now()): Promise<string | null> {
  const s = stockOf(ticker), ck = `${ticker}:${side}:${amount}`, hit = quotes.get(ck);
  if (hit && now - hit.at < QUOTE_TTL_MS) return hit.p;
  const p = (async () => {
    try {
      const pool = await poolState(ticker, now);
      if (!pool.initialized || pool.liquidity === "0") return null;
      return filledOut(await snCall(EKUBO.router, "quote_swap", quoteFelts(s.sToken, side, amount)), s.sToken, side, amount)?.toString() ?? null;
    } catch { return null; }
  })();
  quotes.set(ck, { at: now, p });
  if (quotes.size > 500) for (const [k, v] of quotes) if (now - v.at >= QUOTE_TTL_MS) quotes.delete(k);
  return p;
}

/** The owner's positions in our pools, from the pool venue's public list (one request, shared 30 s per owner). The list
 *  only says WHICH positions to read: every amount shown comes from the chain (positionStates). null = the list
 *  didn't answer (the page then shows what this browser remembers). */
export const INDEX_TTL_MS = 30_000;
const SN_MAIN_HEX = "0x534e5f4d41494e";
const indexed = new Map<string, { at: number; p: Promise<SavedPosition[] | null> }>();
export function indexedFor(owner: string, now = Date.now()): Promise<SavedPosition[] | null> {
  const o = "0x" + BigInt(owner).toString(16), hit = indexed.get(o);
  if (hit && now - hit.at < INDEX_TTL_MS) return hit.p;
  const c = stockRouteBConfig();
  const stocks = Object.entries(c?.stocks ?? {}).map(([ticker, s]) => ({ ticker, symbol: s.symbol, sToken: s.sToken, decimals: s.decimals }));
  const p = (async () => {
    try {
      const r = await fetch(`https://prod-api.ekubo.org/positions/${o}`, { cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(5_000) });
      if (!r.ok) return null;
      const j = (await r.json()) as { data?: { chain_id?: string; positions_address?: string }[] };
      // only positions of the Positions contract this page signs for, on Starknet mainnet
      const mine = { data: (Array.isArray(j.data) ? j.data : []).filter((x) => { try { return x.chain_id === SN_MAIN_HEX && BigInt(x.positions_address ?? "0x0") === BigInt(EKUBO.positions); } catch { return false; } }) };
      return indexedPositions(mine, stocks);
    } catch { return null; }
  })();
  indexed.set(o, { at: now, p });
  if (indexed.size > 2_000) for (const [k, v] of indexed) if (now - v.at >= INDEX_TTL_MS) indexed.delete(k);
  return p;
}
/** Everything to show for an owner: the venue's list joined with what the browser remembers (a position minted
 *  seconds ago), each one re-read from the chain. `listed` false = the venue's list didn't answer. */
export async function myPositions(owner: string, remembered: SavedPosition[]): Promise<{ positions: PositionWire[]; listed: boolean }> {
  const idx = await indexedFor(owner);
  return { positions: await positionStates(owner, mergeSaved(idx ?? [], remembered)), listed: idx !== null };
}

/** Each saved position as the chain has it now. `mine`: the position NFT's owner is this account (null = unread).
 *  A position that can't be read is left out, never shown as empty. */
export async function positionStates(owner: string, list: SavedPosition[]): Promise<PositionWire[]> {
  const me = BigInt(owner);
  const rows = await Promise.all(list.slice(0, 20).map(async (p): Promise<PositionWire | null> => {
    try {
      const s = stockOf(p.ticker), key = stockPoolKey(s.sToken), id = BigInt(p.id);
      const [info, own] = await Promise.all([
        snCall(EKUBO.positions, "get_token_info", [hexFelt(id), ...keyFelts(key), ...boundsFelts(p)]).then(decodePosition),
        snCall(EKUBO.positionsNft, "owner_of", [hexFelt(id), "0x0"]).then((r) => BigInt(r[0]) === me, () => null),
      ]);
      if (!info) return null;
      const s0 = BigInt(key.token0) === BigInt(s.sToken);
      return {
        id: p.id, ticker: p.ticker, lower: p.lower, upper: p.upper, mine: own,
        priceUsd: info.sqrtRatio > 0n ? usdOfRawPrice(rawOfSqrtRatio(info.sqrtRatio), s) : null, liquidity: info.liquidity.toString(),
        stockRaw: (s0 ? info.amount0 : info.amount1).toString(), usdcRaw: (s0 ? info.amount1 : info.amount0).toString(),
        feesStockRaw: (s0 ? info.fees0 : info.fees1).toString(), feesUsdcRaw: (s0 ? info.fees1 : info.fees0).toString(),
      };
    } catch { return null; }
  }));
  return rows.filter((r): r is PositionWire => r !== null);
}

/** The position id a landed transaction minted to `owner`; null = not landed yet or none in it. */
export async function mintedIn(txHash: string, owner: string): Promise<string | null> {
  const rc = await snRpc<{ events?: ReceiptEventLike[]; execution_status?: string }>("starknet_getTransactionReceipt", { transaction_hash: txHash }).catch(() => null);
  if (!rc || rc.execution_status === "REVERTED") return null;
  return mintedPositionId(rc.events, owner)?.toString() ?? null;
}
