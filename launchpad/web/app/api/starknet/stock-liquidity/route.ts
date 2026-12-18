import { NextResponse } from "next/server";
import { STOCKS_LP_ON } from "@/components/starknet/stockLiquidity/gate";
import { mintedIn, myPositions, poolQuote, poolState, resetIsFree } from "@/lib/server/starknet/stockLiquidity";
import { stockRouteBConfig, stockRouteBEnabled } from "@/lib/server/starknet/stockRouteB";
import { routeBAccess } from "@/lib/server/starknet/stockRouteBGuard";
import { parsePositionsParam } from "@/lib/starknet/stockLiquidity";
import { snAddress } from "@/lib/starknet/encode";
import { callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// The stock liquidity page's reads (launchpad/docs/STOCK_LIQUIDITY_DESIGN.md). Read only: nothing is built or sent here.
// Off (the page's flag, or the stock route) = 404, as if it did not exist. Every answer needs ?user=0x<Starknet> and
// the same region + access-stage check as a stock quote (owner stage: the owner allowlist only), else 403.
//   GET ?user=..&pool=TICKER                          -> the S- stock / USDC pool: opened?, price, liquidity in range
//   GET ?user=..&positions=id:TICKER:lower:upper,...  -> the user's positions in these pools (the venue's public list
//                                                        joined with the ones named), each as the chain has it now
//   GET ?user=..&reset=TICKER&to=<dollars>            -> { free }: would setting that (empty) pool to that price trade anything?
//   GET ?user=..&quote=TICKER&side=buy|sell&amount=<raw> -> { out }: what the pool pays for that exact amount, raw
//                                                        (null = no pool, too thin, or unread)
//   GET ?user=..&minted=0x<tx>                        -> the position id that transaction minted to the user
const HASH = /^0x[0-9a-fA-F]{1,64}$/;
export async function GET(req: Request) {
  if (!STOCKS_LP_ON || !stockRouteBEnabled() || !stockRouteBConfig()) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (!rateLimit(`sn:slp:${callerIp(req)}`, 90, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const q = new URL(req.url).searchParams, user = snAddress(q.get("user"));
    if (!user) return NextResponse.json({ error: "Connect a Starknet wallet." }, { status: 400 });
    const access = await routeBAccess(req.headers, user);
    if (!access.ok) return NextResponse.json({ error: access.reason ?? "Stock liquidity isn't open to you on STARKPad." }, { status: 403 });
    const NO_STORE = { headers: { "cache-control": "no-store" } };
    const quote = q.get("quote"), side = q.get("side"), amount = q.get("amount");
    if (quote) {
      if ((side !== "buy" && side !== "sell") || !amount || !/^[1-9]\d{0,29}$/.test(amount)) return NextResponse.json({ error: "Enter an amount." }, { status: 400 });
      return NextResponse.json({ out: await poolQuote(quote.toUpperCase(), side, BigInt(amount)) }, NO_STORE);
    }
    const pool = q.get("pool"), minted = q.get("minted");
    const reset = q.get("reset");
    if (reset) return NextResponse.json({ free: await resetIsFree(reset.toUpperCase(), Number(q.get("to"))) }, NO_STORE);
    if (pool) return NextResponse.json(await poolState(pool.toUpperCase()), NO_STORE);
    if (minted) {
      if (!HASH.test(minted)) return NextResponse.json({ error: "not a transaction hash" }, { status: 400 });
      return NextResponse.json({ id: await mintedIn(minted, user) }, NO_STORE);
    }
    if (q.has("positions")) return NextResponse.json(await myPositions(user, parsePositionsParam(q.get("positions"))), NO_STORE);
    return NextResponse.json({ error: "Nothing asked." }, { status: 400 });
  } catch (e) {
    return apiFail("stock liquidity", e);
  }
}
