import { NextResponse } from "next/server";
import { deskQuote, deskStatus, deskWalletBalances } from "@/lib/server/starknet/stockDeskServer";
import { callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET ?token=0x…&side=buy|sell&amount=<raw>[&slippage=bps] -> an instant UniStockDesk quote with the signed price the
// fill carries (lib/starknet/stockDesk.ts buildQuote). Answers from the warm price cache: no network read on the hot path
// beyond the desk's own state.
// GET ?status=1 -> the desk's inventory, value and what each side can fill now (lib/server/starknet/stockDeskServer.ts deskStatus).
// GET ?wallet=0x… -> that wallet's USDC + desk stocks (raw).
export async function GET(req: Request) {
  if (!rateLimit(`sn:desk:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ ok: false, why: "slow down" }, { status: 429 });
  try {
    const u = new URL(req.url);
    if (u.searchParams.get("status") === "1") return NextResponse.json(await deskStatus(), { headers: { "cache-control": "no-store" } });
    const wallet = u.searchParams.get("wallet");
    if (wallet !== null) return NextResponse.json(await deskWalletBalances(wallet), { headers: { "cache-control": "no-store" } });
    const side = u.searchParams.get("side") === "sell" ? "sell" : "buy";
    const raw = u.searchParams.get("amount") ?? "";
    if (!/^\d{1,40}$/.test(raw)) return NextResponse.json({ ok: false, why: "Enter an amount" }, { status: 400 });
    const slip = Number(u.searchParams.get("slippage") ?? "");
    const q = await deskQuote({
      token: u.searchParams.get("token") ?? "", side, amount: BigInt(raw),
      slippageBps: Number.isInteger(slip) && slip >= 0 && slip <= 500 ? slip : undefined,
    });
    return NextResponse.json(q, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("starknet stock desk", e);
  }
}
