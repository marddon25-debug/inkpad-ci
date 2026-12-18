// GET  /api/ops-wallets → every platform wallet that spends gas: balance, 24 h / 7 d burn, days and operations left,
//      REFILL and the exact top-up (lib/server/opsWallets.ts); cached 30 s. Without the owner's sign-in session only the
//      on-chain facts (addresses, balances, burn) are returned.
// POST /api/ops-wallets (x-internal-tick) → the alert pass: notifies the owner once per threshold crossing. Driven by
//      lib/server/opsWalletsBoot.ts with a per-process secret, like the dividend keeper's tick.
import { NextResponse } from "next/server";
import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { isOpsOwner, opsWallets, opsWalletsAlertTick, redactOpsWallets } from "@/lib/server/opsWallets";
import { sessionFrom } from "@/lib/server/account/session";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

export async function GET(req: Request) {
  if (!rateLimit(`ops-wallets:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  try {
    const [body, who] = await Promise.all([opsWallets(), sessionFrom(req).catch(() => null)]);
    return NextResponse.json(isOpsOwner(who) ? body : redactOpsWallets(body), { headers: { "cache-control": "no-store", vary: "x-account-session" } });
  } catch {
    return NextResponse.json({ error: "The wallet readings failed. Try again." }, { status: 503 });
  }
}

export async function POST(req: Request) {
  const secret = process.env.OPS_WALLETS_TICK_SECRET;
  if (!secret || req.headers.get("x-internal-tick") !== secret) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ sent: await opsWalletsAlertTick().catch(() => 0) });
}
