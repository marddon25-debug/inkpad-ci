import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { ACCOUNTS_ENABLED } from "@/lib/account/flag";
import { requireSession } from "@/lib/server/account/session";
import { followLists } from "@/lib/server/account/store";
import { calloutBoard, closeCallout, createCallout, listCallouts, setCalloutHidden } from "@/lib/server/account/callouts";
import { PLATFORM_OWNER } from "@/lib/server/verify";

// Callouts: a user publicly calls a token; the server timestamps the entry at ITS OWN price read.
//
// GET ?token=0x…&chain=…          -> calls on one token (newest first)
// GET ?caller=0x…                 -> one wallet's calls
// GET ?feed=all | ?feed=following&viewer=0x…  -> newest calls
// GET ?board=7d|30d|all&sort=peak|roi|winrate -> caller leaderboard (min 3 calls in the window)
// POST {action:"create", chain, token, note?} | {action:"close", id}   (sign-in session)
//      {action:"hide", id, hidden?}   (moderation: the session must be the platform owner)
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const off = () => NextResponse.json({ error: "not found" }, { status: 404 });
const isAddr = (a: string | null): a is string => !!a && /^0x[0-9a-fA-F]{40}$/.test(a);

export async function GET(req: Request) {
  if (!ACCOUNTS_ENABLED) return off();
  try {
    if (!rateLimit(`callouts:${callerIp(req)}`, 90)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    const q = new URL(req.url).searchParams;
    const board = q.get("board");
    if (board) return NextResponse.json({ board: await calloutBoard(board, q.get("sort") ?? "peak") }, { headers: cdnHeaders(30, 300) });
    const token = q.get("token");
    const caller = q.get("caller");
    const chain = q.get("chain") || undefined;
    if (isAddr(token)) return NextResponse.json({ calls: await listCallouts({ token, chain, limit: 100 }) }, { headers: cdnHeaders(10, 60) });
    if (isAddr(caller)) return NextResponse.json({ calls: await listCallouts({ caller, limit: 100 }) }, { headers: cdnHeaders(10, 60) });
    if (q.get("feed") === "following") {
      const viewer = q.get("viewer");
      if (!isAddr(viewer)) return NextResponse.json({ error: "Send the viewer wallet." }, { status: 400 });
      const { following } = await followLists(viewer);
      return NextResponse.json({ calls: following.length ? await listCallouts({ callers: following, limit: 60 }) : [] });
    }
    return NextResponse.json({ calls: await listCallouts({ limit: 60 }) }, { headers: cdnHeaders(10, 60) });
  } catch (e) {
    return apiFail("callouts", e, { calls: [] });
  }
}

export async function POST(req: Request) {
  if (!ACCOUNTS_ENABLED) return off();
  try {
    if (!rateLimit(`callouts-post:${callerIp(req)}`, 10)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    const who = await requireSession(req);
    const b = await readJsonCapped(req, 4096);
    if (b.action === "create") {
      if (typeof b.chain !== "string" || typeof b.token !== "string") return NextResponse.json({ error: "Send {chain, token}." }, { status: 400 });
      return NextResponse.json({ call: await createCallout(who, b.chain, b.token, b.note) });
    }
    if (b.action === "close") {
      if (typeof b.id !== "string") return NextResponse.json({ error: "Send the call id." }, { status: 400 });
      return NextResponse.json({ call: await closeCallout(who, b.id) });
    }
    if (b.action === "hide") {
      if (who !== PLATFORM_OWNER.toLowerCase()) return NextResponse.json({ error: "Only the platform owner can moderate calls." }, { status: 403 });
      if (typeof b.id !== "string") return NextResponse.json({ error: "Send the call id." }, { status: 400 });
      return NextResponse.json({ call: await setCalloutHidden(b.id, b.hidden !== false) });
    }
    return NextResponse.json({ error: "action: 'create', 'close' or 'hide'." }, { status: 400 });
  } catch (e) {
    return apiFail("callouts post", e);
  }
}
