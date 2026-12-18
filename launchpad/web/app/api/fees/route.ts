import { NextResponse } from "next/server";
import { swr } from "@/lib/server/swr";
import { chainFees, feeChains } from "@/lib/server/fees";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
// Every JSON-RPC POST this route makes must stay out of Next's Data Cache (lib/server/client.ts).
export const fetchCache = "force-no-store";

// GET                         -> { chains }: the chains the fees page lists, Arc first
// GET ?chain=<key>            -> that chain's fees waiting (lib/fees.ts ChainFees), cached ~45 s
// GET ?chain=<key>&token=0x.. -> the same, with only that token's row
// Read only: every figure is a chain read; nothing is signed or sent.
export async function GET(req: Request) {
  if (!rateLimit(`fees:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  const u = new URL(req.url);
  const chain = (u.searchParams.get("chain") ?? "").trim();
  const token = (u.searchParams.get("token") ?? "").trim().toLowerCase();
  try {
    if (!chain) return NextResponse.json({ chains: feeChains() }, { headers: { "cache-control": "no-store" } });
    if (!/^[a-z0-9-]{1,40}$/.test(chain)) return NextResponse.json({ error: "bad chain" }, { status: 400 });
    if (token && !/^0x[0-9a-f]{1,64}$/.test(token)) return NextResponse.json({ error: "bad token" }, { status: 400 });
    // Memoized per chain (fresh 15 s, stale up to 5 min while one refresh runs): ~3.5 s cold.
    const fees = await swr(`fees:${chain}`, 15_000, 300_000, () => chainFees(chain));
    const body = token ? { ...fees, rows: fees.rows.filter((r) => r.token.toLowerCase() === token || safeBig(r.token) === safeBig(token)) } : fees;
    return NextResponse.json(body, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("fees", e);
  }
}

/** Starknet addresses compare by value (leading zeros vary). */
function safeBig(a: string): string {
  try {
    return BigInt(a).toString(16);
  } catch {
    return a;
  }
}
