import { NextResponse } from "next/server";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { ACCOUNTS_ENABLED } from "@/lib/account/flag";
import { requireSession } from "@/lib/server/account/session";
import { ownPositions } from "@/lib/server/profiles";
import { mapLimited } from "@/lib/server/cache";
import { CHAINS, isDeployed } from "@/lib/chains";
import { isMoveChain } from "@/lib/server/moveRead";
import { arcOnlyFilter } from "@/lib/arcOnly";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// The signed-in wallet's own positions and P&L on every served EVM chain. Owner-only: the public
// profile shows P&L only when the wallet opted in, so this answers to the session, never to an
// address in the URL. Each chain is one cached per-wallet scan (lib/server/profiles.ts).
export async function GET(req: Request) {
  try {
    if (!ACCOUNTS_ENABLED) return NextResponse.json({ error: "not found" }, { status: 404 });
    if (!rateLimit(`pnl:${callerIp(req)}`, 20, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    const who = await requireSession(req);
    const chains = arcOnlyFilter(CHAINS.filter((c) => isDeployed(c) && !isMoveChain(c.key))).map((c) => c.key);
    const per = await mapLimited(chains, 3, async (chain) => {
      try { return { ...(await ownPositions(chain, who)), chain, ok: true as const }; }
      catch { return { chain, ok: false as const, positions: [], truncated: false, feeBps: -1, otherLaunchpads: null, otherLaunchpadsUnread: false }; }
    });
    return NextResponse.json(
      { address: who, at: Date.now(), chains: per.map((p) => ({ chain: p.chain, ok: p.ok, truncated: p.truncated, otherLaunchpads: p.otherLaunchpads, otherLaunchpadsUnread: p.otherLaunchpadsUnread })), positions: per.flatMap((p) => p.positions) },
      { headers: { "cache-control": "private, max-age=15" } },
    );
  } catch (e: any) {
    return apiFail("pnl", e, { positions: [] });
  }
}
