import { NextResponse } from "next/server";
import { holderBook, holderTimeline } from "@/lib/server/starknet/holderBook";
import { callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET ?token=0x… -> the bundle desk's holder book: every holder of a Starknet token with its figures from the token's
// whole stored tape (lib/server/starknet/holderBook.ts: built once per token per 3 minutes, shared by every viewer;
// `status: "partial"` while the scan or the stored tape does not cover everything, with `note` saying what).
export async function GET(req: Request) {
  if (!rateLimit(`sn:holderbook:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  const token = new URL(req.url).searchParams.get("token") ?? "";
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(token) || BigInt(token) === 0n || BigInt(token) >= 1n << 251n) return NextResponse.json({ error: "bad token" }, { status: 400 });
  // ?wallet=0x… -> that wallet's trades from the same stored tape (its timeline: exits, re-entries, P&L per cycle)
  const wallet = new URL(req.url).searchParams.get("wallet");
  if (wallet !== null) {
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(wallet)) return NextResponse.json({ error: "bad wallet" }, { status: 400 });
    try {
      return NextResponse.json(await holderTimeline(token, wallet), { headers: { "cache-control": "public, max-age=0, s-maxage=30" } });
    } catch (e) {
      return apiFail("starknet holder timeline", e);
    }
  }
  try {
    const v = await holderBook(token);
    return NextResponse.json(v, { headers: { "cache-control": v.status === "ok" ? "public, max-age=0, s-maxage=60, stale-while-revalidate=300" : "no-store" } });
  } catch (e) {
    return apiFail("starknet holder book", e);
  }
}
