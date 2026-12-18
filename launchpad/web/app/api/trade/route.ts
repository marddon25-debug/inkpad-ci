import { NextResponse } from "next/server";
import { trade } from "@/lib/server/actions";
import { requireChain, requiresConnectedWallet } from "@/lib/chains";
import { apiFail, readJsonCapped, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

export async function POST(req: Request) {
  try {
    // This spends the shared server dev wallet (fallback path); bound anon spam so a
    // visitor can't drain its gas/native balance. (DEV_PRIVATE_KEY must never hold value.)
    if (!rateLimit(`trade:${callerIp(req)}`, 15)) {
      return NextResponse.json({ error: "Too many trades - slow down." }, { status: 429 });
    }
    const { chain, token, side, amount, slippageBps } = await readJsonCapped(req, 2048);
    const s = String(amount ?? "").trim();
    if (!token || (side !== "buy" && side !== "sell") || !/^\d+(\.\d+)?$/.test(s) || Number(s) <= 0) {
      return NextResponse.json({ error: "token, side, and a positive decimal amount required" }, { status: 400 });
    }
    const c = requireChain(chain); // hard 400 on a mistyped chain (no wrong-network trade)
    // The browser picks this endpoint only when no wallet is connected, but the browser is
    // not the boundary - a direct POST would otherwise spend the SHARED dev wallet's own
    // balance and hand the fill to whoever asked. Off a local dev node, refuse.
    if (requiresConnectedWallet(c)) {
      return NextResponse.json({ error: `Connect a wallet to trade on ${c.label}.` }, { status: 403 });
    }
    // Clamping lives in trade(); an absent or non-numeric value falls back to the shared
    // default rather than being rejected, so a stale client keeps full protection. Map
    // null/"" to undefined explicitly - Number(null) is 0, which would clamp to the 1bp
    // floor and revert every trade instead of using the default.
    const slip = slippageBps === null || slippageBps === undefined || slippageBps === "" ? undefined : Number(slippageBps);
    const res = await trade(c.key, String(token), side, s, slip);
    return NextResponse.json(res);
  } catch (e: any) {
    return apiFail("trade", e);
  }
}
