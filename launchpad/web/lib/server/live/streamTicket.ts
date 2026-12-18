import "server-only";
import crypto from "node:crypto";
import { kvClaim, kvClaimOwner } from "@/lib/server/kv";

// An EventSource cannot send headers, so the order stream used to carry the wallet's credential in its URL, and a
// URL lands in proxy logs and browser history; that credential could be the 7-day account session that edits the
// profile, callouts and orders (audit 2026-11-02 BSO-2). Now the browser POSTs its credential in a header and gets a
// random ticket that can only OPEN THAT WALLET'S ORDER STREAM (read-only) for 10 minutes. Stored in the shared KV,
// so any machine can open the stream; the expiry also rides in the value (a local-file claim has no TTL).

export const STREAM_TICKET_TTL_MS = 10 * 60 * 1000;
const key = (t: string) => `streamTicket:${t}`;

export async function mintStreamTicket(maker: string, now = Date.now()): Promise<string> {
  const t = crypto.randomBytes(18).toString("base64url");
  const ok = await kvClaim(key(t), `${maker.toLowerCase()}|${now + STREAM_TICKET_TTL_MS}`, Math.ceil(STREAM_TICKET_TTL_MS / 1000));
  if (!ok) throw Object.assign(new Error("Could not open the order stream. Try again."), { status: 503, expose: true });
  return t;
}

/** The wallet a live ticket opens, or null (unknown, malformed, expired, store unreadable). */
export async function streamTicketMaker(ticket: string, now = Date.now()): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{24}$/.test(ticket)) return null;
  const v = await kvClaimOwner(key(ticket)).catch(() => null);
  const m = v ? /^(0x[0-9a-f]{40})\|(\d+)$/.exec(v) : null;
  return m && Number(m[2]) > now ? m[1] : null;
}
