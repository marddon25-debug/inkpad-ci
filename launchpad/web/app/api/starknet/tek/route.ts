import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

// "TEK & Soon" (lib/starknet/tek.ts, lib/server/starknet/tek.ts).
// GET                     -> { teaser, access: "none" }  counts only, public.
// GET ?address=<acct>     (x-sn-cond-auth: the wallet's own signature, as for orders)
//      -> 200 { teaser, access: "holder" | "owner", full }   at least STARKPAD_TEK_MIN_BPS (0.25%) of $STARKPAD
//      -> 401 / 403 { teaser, access, error }                no full list
// POST { entry | id+remove, at, signature }  -> owner-only Soon add / edit / remove.
// Never cached: the full answer is per wallet.
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
const noStore = { "cache-control": "no-store, private", vary: "x-sn-cond-auth" };

export async function GET(req: Request) {
  if (!rateLimit(`sn:tek:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const { tekAnswer, tekFull } = await import("@/lib/server/starknet/tek");
    const { starkpadBalance } = await import("@/lib/server/starknet/holder");
    const { snConditionAuthorized } = await import("@/lib/server/starknet/conditions");
    const r = await tekAnswer(new URL(req.url).searchParams.get("address") ?? "", {
      authorized: (a) => snConditionAuthorized(req, a),
      balance: starkpadBalance,
      full: () => tekFull(),
    });
    return NextResponse.json(r.body, { status: r.status, headers: noStore });
  } catch (e) {
    return apiFail("starknet/tek", e);
  }
}

export async function POST(req: Request) {
  if (!rateLimit(`sn:tek:w:${callerIp(req)}`, 20, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const body = (await readJsonCapped(req, 8_000)) as Record<string, unknown>;
    const { setSoon } = await import("@/lib/server/starknet/tek");
    const saved = await setSoon({ entry: body.entry, id: body.id, remove: body.remove, at: body.at, signature: body.signature });
    return NextResponse.json({ soon: saved }, { headers: noStore });
  } catch (e) {
    return apiFail("starknet/tek", e);
  }
}
