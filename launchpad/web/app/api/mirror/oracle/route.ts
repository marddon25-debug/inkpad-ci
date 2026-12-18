import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { ensureFresh } from "@/lib/server/oracleOnDemand";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// The Uni stock price, on demand (lib/server/oracleOnDemand.ts).
//   GET  /api/mirror/oracle              -> every listed stock: live (confirmed) vs on-chain price, age, state
//   POST /api/mirror/oracle { tokens[] } -> the same for those stocks, pushing what is stale and WAITING for it
//                                           (a pair launch calls this first: the launcher refuses a stale price)
// A push only happens when the on-chain price is stale or drifted, so a repeated call costs nothing.
const json = (rows: Awaited<ReturnType<typeof ensureFresh>>) =>
  NextResponse.json({ at: Date.now(), rows: rows.map((r) => ({ ...r, price: r.price, onchain: r.onchain })) }, { headers: { "cache-control": "no-store" } });

export async function GET(req: Request) {
  try {
    if (!rateLimit(`oracle-get:${callerIp(req)}`, 20, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    return json(await ensureFresh([], { wait: false }));
  } catch (e) {
    return apiFail("mirror-oracle", e, {});
  }
}

export async function POST(req: Request) {
  try {
    if (!rateLimit(`oracle-post:${callerIp(req)}`, 12, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    const b = (await readJsonCapped(req, 8_192).catch(() => null)) as { tokens?: unknown } | null;
    const tokens = Array.isArray(b?.tokens) ? b!.tokens.filter((t): t is string => typeof t === "string" && /^0x[0-9a-fA-F]{40}$/.test(t)).slice(0, 40) : [];
    if (!tokens.length) return NextResponse.json({ error: "Send tokens: the Uni stocks to check." }, { status: 400 });
    return json(await ensureFresh(tokens, { wait: true }));
  } catch (e) {
    return apiFail("mirror-oracle", e, {});
  }
}
