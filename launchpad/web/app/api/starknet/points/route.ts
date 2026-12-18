import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

// STARKPad trading points (lib/starknet/points.ts, lib/server/starknet/points.ts). Points are points: no token value.
// GET ?wallet=0x..   -> { points: WalletView, tier: { balance, holderMin, tekMin, ... } }   the rewards hub
// GET ?board=1       -> { season, seasonStart, board: top 100 this week, prev }
// GET ?creators=1    -> { rows: top creators this week (fees their launches' trades paid on STARKPad) }
// GET ?csv=1         (x-sn-cond-auth: the platform account's own signature) -> text/csv of every wallet's points
// POST { action: "record", txHash }               -> count one landed trade from its receipt (anyone may report)
// POST { action: "reset", season, at, signature } -> owner-only new season (signed by the platform account)
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
const no = { "cache-control": "no-store" };

export async function GET(req: Request) {
  if (!rateLimit(`sn:pts:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const q = new URL(req.url).searchParams;
    const P = await import("@/lib/server/starknet/points");
    if (q.get("board")) return NextResponse.json(await P.pointsBoard(), { headers: no });
    if (q.get("creators")) return NextResponse.json({ rows: await P.creatorsTop() }, { headers: no });
    if (q.get("csv")) {
      const { V2 } = await import("@/lib/starknet/v2");
      const { snConditionAuthorized } = await import("@/lib/server/starknet/conditions");
      if (!(await snConditionAuthorized(req, V2.platformRecipient))) return NextResponse.json({ error: "owner only: sign with the platform account" }, { status: 403 });
      return new NextResponse(await P.pointsCsvExport(), { headers: { ...no, "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="starkpad-points.csv"` } });
    }
    const wallet = q.get("wallet") ?? "";
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(wallet)) return NextResponse.json({ error: "wallet, board, creators or csv" }, { status: 400 });
    const { starkpadBalance } = await import("@/lib/server/starknet/holder");
    const { holderMinBps, holderThresholdRaw, STARKPAD_SUPPLY_RAW, holderDiscountPct } = await import("@/lib/starknet/holder");
    const { tekMinBps, tekThresholdRaw } = await import("@/lib/starknet/tek");
    const { tierProgress } = await import("@/lib/starknet/points");
    const [points, balance] = await Promise.all([P.pointsOf(wallet), starkpadBalance(wallet)]);
    const holderBps = holderMinBps(process.env.STARKPAD_HOLDER_MIN_BPS), tekBps = tekMinBps(process.env.STARKPAD_TEK_MIN_BPS);
    const holderMin = holderThresholdRaw(STARKPAD_SUPPLY_RAW, holderBps), tekMin = tekThresholdRaw(tekBps);
    const tier = { balance: balance === null ? null : String(balance), holderMin: String(holderMin), tekMin: String(tekMin), holderBps, tekBps, discountPct: holderDiscountPct(process.env.STARKPAD_HOLDER_DISCOUNT_PCT), ...tierProgress(balance, holderMin, tekMin) };
    return NextResponse.json({ points, tier }, { headers: no });
  } catch (e) {
    return apiFail("starknet points", e);
  }
}

export async function POST(req: Request) {
  if (!rateLimit(`sn:pts:post:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const b = ((await readJsonCapped(req, 8192)) ?? {}) as Record<string, unknown>;
    const P = await import("@/lib/server/starknet/points");
    if (b.action === "record") return NextResponse.json(await P.recordPoints(b.txHash), { headers: no });
    if (b.action === "reset") return NextResponse.json(await P.resetPointsSeason({ season: b.season, at: b.at, signature: b.signature }), { headers: no });
    return NextResponse.json({ error: "action: record | reset" }, { status: 400 });
  } catch (e) {
    return apiFail("starknet points", e);
  }
}
