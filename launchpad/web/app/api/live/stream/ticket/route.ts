// POST /api/live/stream/ticket {maker} with the order capability (x-cond-auth) or sign-in session
// (x-account-session) in a HEADER → {ticket}: a 10-minute, read-only key for that wallet's order stream, the only
// credential that goes in the EventSource URL (lib/server/live/streamTicket.ts).
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import { conditionAuthorized } from "@/lib/server/live/conditionAuth";
import { mintStreamTicket, STREAM_TICKET_TTL_MS } from "@/lib/server/live/streamTicket";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (!LIVE_ORDERS_ENABLED) return Response.json({ error: "not found" }, { status: 404 });
  try {
    if (!rateLimit(`live:ticket:${callerIp(req)}`, 60)) return Response.json({ error: "Too many requests." }, { status: 429 });
    const b = await readJsonCapped(req, 1024);
    const maker = String(b?.maker ?? "");
    if (!/^0x[0-9a-fA-F]{40}$/.test(maker)) return Response.json({ error: "bad maker" }, { status: 400 });
    if (!(await conditionAuthorized(req, maker))) return Response.json({ error: "Sign in to stream your orders." }, { status: 401 });
    return Response.json({ ticket: await mintStreamTicket(maker), ttlMs: STREAM_TICKET_TTL_MS }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("live-ticket", e);
  }
}
