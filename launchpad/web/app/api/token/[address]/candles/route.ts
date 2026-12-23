import { NextResponse } from "next/server";
import { getCandles } from "@/lib/server/read";
import { isMoveChain, moveTrades } from "@/lib/server/moveRead";
import { tradesToCandles } from "@/lib/client/candles";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { DEFAULT_CHAIN } from "@/lib/chains";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { storeReady } from "@/lib/server/tradeStore";
import { evmAppChain, padCandles } from "@/lib/server/tradeIndexer";
import { swr } from "@/lib/server/swr";
import { tokenTape } from "@/lib/server/tokenTape";
import { CANDLE_TFS, autoCandleTf, candlePage, foldCandles, type Candle, type CandleTf } from "@/lib/server/tokenCandles";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

interface Folded { all: Candle[]; asOf: number; syncing: boolean; initial: CandleTf | "tick" }
const folded = new WeakMap<object, Map<number, Folded>>();
/** Ink: `asOf` is the second after the last trade that is in the candles, not the clock: a trade between the two was in
 *  neither, and left the chart again for 15 s or more just after it had landed. (Ink's blocks are a second apart, so a second
 *  is read whole or not at all.) Folded once for as long as the tape does not change. */
async function inkCandles(chain: string, address: string, tf: number): Promise<Folded> {
  const { trades, syncing } = await tokenTape(chain, address);
  let by = folded.get(trades);
  if (!by) folded.set(trades, (by = new Map()));
  let v = by.get(tf);
  if (!v) { const asOf = trades.length ? trades[trades.length - 1].time + 1 : 0; by.set(tf, (v = { all: foldCandles(trades, tf, asOf), asOf, syncing: !!syncing, initial: autoCandleTf(trades) })); }
  return v;
}

// One bar per stored trade (PriceChart re-buckets them), from the trade store only: the chart is
// as instant as the tape. `syncing` / `history` as in the trades route.
export async function GET(req: Request, { params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  const u = new URL(req.url);
  const chain = u.searchParams.get("chain") ?? DEFAULT_CHAIN;
  if (!rateLimit(`candles:${callerIp(req)}`, 120, 60_000)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  const move = isMoveChain(chain);
  if (move ? !/^0x[0-9a-fA-F]{1,64}$/.test(address) : !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    return NextResponse.json({ error: "bad address" }, { status: 400 });
  }
  if (!move && !evmAppChain(chain)) return NextResponse.json({ error: "unknown chain" }, { status: 400 });
  // ?tf=<sec>: candles folded on the server from the tape's own trades (lib/server/tokenCandles.ts), so the chart no longer
  // downloads the whole history. { candles, asOf, more, syncing?, initial }: the chart merges tape trades with time >= asOf.
  const tfRaw = u.searchParams.get("tf");
  if (tfRaw !== null) {
    const tf = CANDLE_TFS.find((t) => String(t.s) === tfRaw);
    if (!tf) return NextResponse.json({ error: "tf: one of " + CANDLE_TFS.map((t) => t.s).join(", ") }, { status: 400 });
    const limRaw = u.searchParams.get("limit");
    const limit = limRaw && /^\d{1,5}$/.test(limRaw) ? Math.max(1, Math.min(Number(limRaw), 5000)) : 1500;
    const beforeRaw = u.searchParams.get("before");
    const before = beforeRaw && /^\d{1,12}$/.test(beforeRaw) ? Number(beforeRaw) : null;
    try {
      // per (chain, token, tf): fresh 3 s, served up to 30 s old while one refresh runs (the tape itself is cached too)
      const ink = chain === "ink-mainnet";
      const v = ink ? await inkCandles(chain, address, tf.s) : await swr(`candles:${chain}:${address.toLowerCase()}:${tf.s}`, 3_000, 30_000, async (): Promise<Folded> => {
        const tape = await tokenTape(chain, address);
        const asOf = Math.floor(Date.now() / 1000);
        return { all: foldCandles(tape.trades, tf.s, asOf), asOf, syncing: !!tape.syncing, initial: autoCandleTf(tape.trades) };
      });
      const page = candlePage(v.all, limit, before);
      // (Ink: the page draws the newest trades on top by itself, so these may be some seconds behind them)
      return NextResponse.json({ ...page, asOf: v.asOf, ...(v.syncing ? { syncing: true } : {}), initial: v.initial }, { headers: v.syncing ? { "cache-control": "no-store" } : ink ? cdnHeaders(10, 4) : cdnHeaders(3, 30) });
    } catch (e: any) {
      return apiFail("read", e, { candles: [], more: false });
    }
  }
  try {
    if (chain !== "ink-mainnet" && storeReady()) { // (Ink's one source is the pad's history: read.ts getTrades)
      const a = padCandles(chain, address);
      return NextResponse.json(a, { headers: a.syncing ? { "cache-control": "no-store" } : cdnHeaders(3, 30) });
    }
    // The store did not open (logged at boot): the chain read this route used before it.
    if (move) return NextResponse.json({ candles: tradesToCandles(await moveTrades(chain, address)) }, { headers: cdnHeaders(5, 60) });
    return NextResponse.json({ candles: await getCandles(chain, address) }, { headers: cdnHeaders(5, 60) });
  } catch (e: any) {
    return apiFail("read", e, { candles: [] });
  }
}
