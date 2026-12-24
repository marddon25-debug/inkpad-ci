import { NextResponse } from "next/server";
import { chainOf, coinOf, INK_ID } from "@/lib/inkpad/bridge/chains";
import { loose } from "@/lib/inkpad/bridge/net";
import { isAddr, num, obj, units } from "@/lib/inkpad/bridge/read";
import { relayBody, relayServes } from "@/lib/inkpad/bridge/relay";
import type { Ask } from "@/lib/inkpad/bridge/types";
import { askRelay } from "@/lib/inkpad/server/relayDoor";
import { callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 30;

const quiet = { headers: { "cache-control": "no-store" } };

/** A transfer as the bridge's page asks for it, or null: anything that the page does not offer goes no further than this. */
function asked(body: unknown): Ask | null {
  const b = obj(body), from = num(b.from), to = num(b.to), amount = units(b.amount), { coin, get, owner, recipient } = b;
  if (from === null || to === null || from === to || (from !== INK_ID && to !== INK_ID) || !amount || amount > 10n ** 30n) return null;
  if (!isAddr(coin) || !isAddr(get) || !isAddr(owner) || !isAddr(recipient)) return null;
  const x = chainOf(from) && coinOf(from, coin), y = chainOf(to) && coinOf(to, get);
  return x && y ? { from, coin: x.address, to, get: y.address, amount, owner, recipient } : null;
}

/** POST /api/ink-bridge { from, coin, to, get, amount, owner, recipient }: Relay's answer to this one transfer, asked from this
 *  server's address, as it came: { status, body }. For a visitor whose own five questions a minute are used up. The page reads
 *  and checks it like an answer of its own; nothing here is kept, and nothing is added to it. */
export async function POST(req: Request) {
  if (!rateLimit(`ink-bridge:${callerIp(req)}`, 12, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429, ...quiet });
  const a = asked(await readJsonCapped(req, 2_048).catch(() => null));
  if (!a || !relayServes(a)) return NextResponse.json({ error: "No such transfer." }, { status: 400, ...quiet });
  return NextResponse.json(await askRelay("quote", relayBody(a, loose(a)), 8_000), quiet);
}
