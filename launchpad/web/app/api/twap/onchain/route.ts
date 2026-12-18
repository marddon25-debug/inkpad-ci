// The tab-closed TWAP's order book (lib/server/twapOnchain.ts): GET ?maker= lists a wallet's signed orders with the
// chain's own slice count; POST stores a signed order after every check the contract will make. Signed orders are
// public data (the contract will read them on chain anyway); nothing here can move funds. Both are answered by the
// leader machine, which holds the store in memory (lib/server/twapOnchain.ts: zero KV reads per request).
import { NextResponse } from "next/server";
import { apiFail, readJsonCapped } from "@/lib/server/apiError";
import { listTwapOrders, submitTwapOrder } from "@/lib/server/twapOnchain";
import { leaderReplay } from "@/lib/server/leader";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
const H = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

export async function GET(req: Request) {
  const replay = leaderReplay();
  if (replay) return replay;
  const maker = new URL(req.url).searchParams.get("maker") ?? "";
  try { return NextResponse.json({ orders: await listTwapOrders(maker) }, { headers: H }); }
  catch (e) { return known(e) ?? apiFail("twap:onchain:list", e); }
}

export async function POST(req: Request) {
  const replay = leaderReplay();
  if (replay) return replay;
  let body: unknown;
  try { body = await readJsonCapped(req, 16_384); } catch { return NextResponse.json({ error: "Bad JSON." }, { status: 400, headers: H }); }
  try { return NextResponse.json(await submitTwapOrder(body as Parameters<typeof submitTwapOrder>[0]), { headers: H }); }
  catch (e) { return known(e) ?? apiFail("twap:onchain:submit", e); }
}

/** An error this module raised on purpose (400 bad order, 404 not live, 503 store busy): its own words and status. */
function known(e: unknown): Response | null {
  const status = (e as { status?: number })?.status;
  return status && status >= 400 && status < 600 ? NextResponse.json({ error: (e as Error).message }, { status, headers: H }) : null;
}
