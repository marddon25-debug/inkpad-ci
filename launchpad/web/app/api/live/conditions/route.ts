import { NextResponse } from "next/server";
import { readJsonCapped, apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { placeCondition, listConditions, cancelCondition, consumeCondition, conditionQuote, fillSlice, skipSlice, pauseTwap } from "@/lib/server/live/conditions";
import { conditionAuthorized } from "@/lib/server/live/conditionAuth";
import type { ConditionKind } from "@/lib/live/conditionTypes";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";

const off = () => NextResponse.json({ error: "not found" }, { status: 404 });

// LIVE server-watched conditional orders (stop / TP-SL / trailing / DCA), non-custodial. This route
// ARMS, LISTS, CANCELS and CONSUMES conditions; it NEVER signs or executes. A watcher (booted from
// instrumentation.ts) flags the ones whose trigger crosses; the browser then surfaces a one-tap
// "Execute now" that opens the trade ticket prefilled with a fresh quote the user signs. consume()
// is called by the client after the user signs (closes a price order; advances a DCA round).
//
// GET  /api/live/conditions?maker=<wallet>[&chain=arc-mainnet] → {open, history}
// GET  /api/live/conditions?quote=<token>&chain=arc-mainnet → {priceUsd, mcapUsd} (the watcher's own price; public)
// POST {action:'place',maker,chain,token,symbol,side,kind,amount,slippageBps,...kind fields,durationMs?}
//      {action:'cancel',maker,chain,id} | {action:'consume',maker,chain,id}
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const KINDS: ConditionKind[] = ["stop", "limit", "bracket", "trailing", "move", "dca"];

export async function GET(req: Request) {
  if (!LIVE_ORDERS_ENABLED) return off();
  try {
    const q = new URL(req.url).searchParams;
    // Batched watcher prices for the page's own sub-second trigger check (lib/client/conditions.ts polls this
    // every ~0.5 s while the wallet has armed orders): ?quotes=<t1,t2,…>&chain= → {quotes: {token: {priceUsd, mcapUsd}}}.
    const many = q.get("quotes");
    if (many) {
      if (!rateLimit(`live-cond-qs:${callerIp(req)}`, 600)) return NextResponse.json({ error: "Too many requests — slow down." }, { status: 429 });
      const toks = [...new Set(many.split(",").map((t) => t.trim().toLowerCase()))].filter((t) => /^0x[0-9a-f]{40}$/.test(t)).slice(0, 20);
      const chain = q.get("chain") || "arc-mainnet";
      const out = await Promise.all(toks.map(async (t) => [t, await conditionQuote(chain, t).catch(() => null)] as const));
      return NextResponse.json({ quotes: Object.fromEntries(out) });
    }
    const quote = q.get("quote");
    if (quote) {
      if (!rateLimit(`live-cond-q:${callerIp(req)}`, 120)) return NextResponse.json({ error: "Too many requests — slow down." }, { status: 429 });
      if (!/^0x[0-9a-fA-F]{40}$/.test(quote)) return NextResponse.json({ error: "bad token" }, { status: 400 });
      // The single quote seeds the trade tickets' "now" price (polled every 3-10 s, two panels per token page): a price
      // up to 15 s old answers at once and refreshes behind it. Trigger checks use ?quotes= (above), always fresh.
      return NextResponse.json({ quote: await conditionQuote(q.get("chain") || "arc-mainnet", quote, 15_000) });
    }
    // One shared poller per wallet per tab (lib/client/conditions.ts) at ~2 s while orders are armed.
    if (!rateLimit(`live-cond:${callerIp(req)}`, 120)) return NextResponse.json({ error: "Too many requests — slow down." }, { status: 429 });
    const maker = q.get("maker") || "";
    if (!/^0x[0-9a-fA-F]{40}$/.test(maker)) return NextResponse.json({ error: "Send the maker wallet." }, { status: 400 });
    if (!(await conditionAuthorized(req, maker))) return NextResponse.json({ error: "Sign in to manage your advanced orders." }, { status: 401 });
    return NextResponse.json(await listConditions(maker, q.get("chain") || undefined));
  } catch (e) {
    return apiFail("live-conditions:list", e);
  }
}

export async function POST(req: Request) {
  if (!LIVE_ORDERS_ENABLED) return off();
  try {
    if (!rateLimit(`live-cond-post:${callerIp(req)}`, 20)) return NextResponse.json({ error: "Too many requests — slow down." }, { status: 429 });
    const b = await readJsonCapped(req, 8_000);
    const maker = typeof b.maker === "string" ? b.maker : "";
    const chain = typeof b.chain === "string" ? b.chain : "";
    if (!maker || !chain) return NextResponse.json({ error: "Send the maker wallet and chain." }, { status: 400 });
    if (!(await conditionAuthorized(req, maker))) return NextResponse.json({ error: "Sign in to manage your advanced orders." }, { status: 401 });

    switch (b.action) {
      case "place": {
        if (b.side !== "buy" && b.side !== "sell") return NextResponse.json({ error: "Side: buy or sell." }, { status: 400 });
        if (!KINDS.includes(b.kind)) return NextResponse.json({ error: "kind: stop, limit, bracket, trailing, move or dca." }, { status: 400 });
        if (typeof b.token !== "string" || typeof b.amount !== "string") return NextResponse.json({ error: "Send {token, amount}." }, { status: 400 });
        return NextResponse.json(
          await placeCondition({
            maker,
            chain,
            token: b.token,
            symbol: typeof b.symbol === "string" ? b.symbol.slice(0, 16) : "TOKEN",
            side: b.side,
            kind: b.kind,
            amount: b.amount,
            slippageBps: Number(b.slippageBps) || 300,
            ...(b.trigger === "above" || b.trigger === "below" ? { trigger: b.trigger } : {}),
            ...(b.basis === "price" || b.basis === "mcap" ? { basis: b.basis } : {}),
            ...(Number.isFinite(b.movePct) ? { movePct: Number(b.movePct) } : {}),
            ...(Number.isFinite(b.limitPrice) ? { limitPrice: Number(b.limitPrice) } : {}),
            ...(Number.isFinite(b.tpPrice) ? { tpPrice: Number(b.tpPrice) } : {}),
            ...(Number.isFinite(b.slPrice) ? { slPrice: Number(b.slPrice) } : {}),
            ...(Number.isFinite(b.trail) ? { trail: Number(b.trail) } : {}),
            ...(b.dca && Number.isFinite(b.dca.everyMs) && Number.isFinite(b.dca.rounds) ? { dca: { everyMs: Number(b.dca.everyMs), rounds: Number(b.dca.rounds),
              ...(b.dca.twap === true ? { twap: true, ...(Number.isFinite(b.dca.limitPrice) && b.dca.limitPrice > 0 ? { limitPrice: Number(b.dca.limitPrice) } : {}), ...(Number.isFinite(b.dca.jitterPct) ? { jitterPct: Number(b.dca.jitterPct) } : {}) } : {}) } } : {}),
            ...(Number.isFinite(b.durationMs) ? { durationMs: Number(b.durationMs) } : {}),
          }),
        );
      }
      case "cancel": {
        if (typeof b.id !== "string") return NextResponse.json({ error: "Send the order id." }, { status: 400 });
        return NextResponse.json(await cancelCondition(maker, chain, b.id));
      }
      case "consume": {
        if (typeof b.id !== "string") return NextResponse.json({ error: "Send the order id." }, { status: 400 });
        return NextResponse.json(await consumeCondition(maker, chain, b.id));
      }
      // TWAP slices (lib/live/twap.ts): a landed slice by its hash (receipt read here), a skipped one, pause / resume.
      case "fill": {
        if (typeof b.id !== "string" || typeof b.hash !== "string") return NextResponse.json({ error: "Send the order id and the swap's hash." }, { status: 400 });
        return NextResponse.json(await fillSlice(maker, chain, b.id, b.hash));
      }
      case "skip": {
        if (typeof b.id !== "string" || !Number.isInteger(b.round)) return NextResponse.json({ error: "Send the order id and round." }, { status: 400 });
        return NextResponse.json(await skipSlice(maker, chain, b.id, b.round, typeof b.reason === "string" ? b.reason : "Skipped."));
      }
      case "pause":
      case "resume": {
        if (typeof b.id !== "string") return NextResponse.json({ error: "Send the order id." }, { status: 400 });
        return NextResponse.json(await pauseTwap(maker, chain, b.id, b.action === "pause"));
      }
      default:
        return NextResponse.json({ error: "action: 'place', 'cancel', 'consume', 'fill', 'skip', 'pause' or 'resume'." }, { status: 400 });
    }
  } catch (e) {
    return apiFail("live-conditions:post", e);
  }
}
