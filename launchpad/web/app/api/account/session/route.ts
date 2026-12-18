import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { ACCOUNTS_ENABLED } from "@/lib/account/flag";
import { requireSession, sessionFrom } from "@/lib/server/account/session";
import { revokeSessions } from "@/lib/server/account/store";

// GET  -> {address} for a valid x-account-session, else {address: null} (the browser drops a dead token)
// POST {action:"revoke"} -> sign out everywhere: every token this wallet issued before now stops working
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

export async function GET(req: Request) {
  if (!ACCOUNTS_ENABLED) return NextResponse.json({ error: "not found" }, { status: 404 });
  try {
    if (!rateLimit(`session:${callerIp(req)}`, 60)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    return NextResponse.json({ address: await sessionFrom(req) });
  } catch (e) {
    return apiFail("session", e);
  }
}

export async function POST(req: Request) {
  if (!ACCOUNTS_ENABLED) return NextResponse.json({ error: "not found" }, { status: 404 });
  try {
    if (!rateLimit(`session-post:${callerIp(req)}`, 10)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    const who = await requireSession(req);
    const b = await readJsonCapped(req, 1024);
    if (b.action !== "revoke") return NextResponse.json({ error: "action: 'revoke'." }, { status: 400 });
    await revokeSessions(who);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return apiFail("session revoke", e);
  }
}
