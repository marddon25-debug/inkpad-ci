import { NextResponse } from "next/server";
import { accountValues } from "@/lib/server/accountValue";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { INKPAD_SITE } from "@/lib/inkpad/site";

export const dynamic = "force-dynamic";
// Every read here is a POST JSON-RPC / REST call; without this Next would file them in its Data
// Cache (see lib/server/client.ts).
export const fetchCache = "force-no-store";

// POST { evm?, starknet?, solana?, sui?, aptos?, near?, stellar?, tron? } (public addresses)
//   -> { nets: { <network>: { usd: number | null, unread?, detail? } } }
// A POST, so addresses stay out of URLs, access logs and shared caches. The panel asks one network
// per request (8 networks x a 60 s refresh fits the 120/min budget).
export async function POST(req: Request) {
  // (INK Launcher asks one network, once a minute while its wallet window is open: each answer costs eight calls to free nodes)
  if (!rateLimit(`acct-value:${callerIp(req)}`, INKPAD_SITE ? 30 : 120, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  let body: unknown;
  try {
    body = await readJsonCapped(req, 65_536);
  } catch {
    return NextResponse.json({ error: "bad body" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "bad body" }, { status: 400 });
  try {
    return NextResponse.json({ nets: await accountValues(body as Record<string, unknown>) }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("account value", e, { nets: {} });
  }
}
