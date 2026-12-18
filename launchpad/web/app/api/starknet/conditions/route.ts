import { NextResponse } from "next/server";
import { coalesced, jsonBody } from "@/lib/server/loadShed";
import { readJsonCapped, apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { presignSnCondition, sendSnCondition, cancelAllSnConditions, failSnCondition, listSnConditions, placeSnCondition, placeSnGroup, replaceSnCondition, snConditionAuthorized, snPublicQuote, twapSnAction, updateSnCondition } from "@/lib/server/starknet/conditions";
import type { SnInput } from "@/lib/starknet/orderOps";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import { SN_PRESIGNED_ENABLED } from "@/lib/starknet/presigned";
import { snKey, SN_ORDERS_CHAIN } from "@/lib/starknet/conditions";
import type { ConditionKind } from "@/lib/live/conditionTypes";

// STARKNET advanced orders (stop / limit / TP-SL / trailing / % move / DCA), non-custodial: arm, list,
// cancel, consume. The watcher flags crossings; the page opens a fresh quote the user signs.
//
// GET  ?quotes=<t1,t2,…>              -> {quotes: {token: {priceUsd, mcapUsd}}} (the watcher's own prices; public)
// GET  ?maker=<wallet>                -> {open, history}                 (x-sn-cond-auth)
// POST {action:'place', maker, token, symbol, side, kind, amount, slippageBps, ...kind fields, durationMs?}
//      {action:'cancel'|'consume', maker, id, hash?}                     (x-sn-cond-auth; consume reads the receipt)
//      {action:'claim'|'sent'|'release'|'rearm', maker, id, by, hash?, note?}   (one sender per fired order)
//      {action:'cancelAll', maker, token?}   {action:'fail', maker, id, reason}
//      {action:'replace', maker, id, ...place fields}   (edit = cancel + re-place in one write)
//      {action:'placeGroup', maker, legs: [...place fields + role 'tp'|'sl' + sizePct]}   (TP / SL together, OCO)
// Place fields also take sizePct (sells: % of the position at fire time).
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
const off = () => NextResponse.json({ error: "not found" }, { status: 404 });
const KINDS: ConditionKind[] = ["stop", "limit", "bracket", "trailing", "move", "dca"];
const unauth = () => NextResponse.json({ error: "Sign with your Starknet wallet to manage your orders." }, { status: 401 });

export async function GET(req: Request) {
  if (!LIVE_ORDERS_ENABLED) return off();
  try {
    const q = new URL(req.url).searchParams;
    const many = q.get("quotes");
    if (many) {
      // (a page asks every 0.5 s while it has armed orders, every 3 s for its ticket: 180/min per IP)
      if (!rateLimit(`sn-cond-qs:${callerIp(req)}`, 180)) return NextResponse.json({ error: "Too many requests — slow down." }, { status: 429 });
      const toks = [...new Set(many.split(",").map(snKey))].filter(Boolean).slice(0, 8);
      // Public prices, the same for every viewer of a token (polled every 3 s per open ticket): one read per second
      // per token set here, and a 1 s edge copy behind Cloudflare (capacity pass 2026-12-07).
      const body = await coalesced(`snq:${[...toks].sort().join(",")}`, 1_000, async () => {
        const out = await Promise.all(toks.map(async (t) => [t, await snPublicQuote(t).catch(() => null)] as const));
        return { quotes: Object.fromEntries(out) };
      });
      return jsonBody(body, "public, max-age=0, s-maxage=1, stale-while-revalidate=5");
    }
    if (!rateLimit(`sn-cond:${callerIp(req)}`, 120)) return NextResponse.json({ error: "Too many requests — slow down." }, { status: 429 });
    const maker = snKey(q.get("maker"));
    if (!maker) return NextResponse.json({ error: "Send the maker wallet." }, { status: 400 });
    if (!(await snConditionAuthorized(req, maker))) return unauth();
    return NextResponse.json(await listSnConditions(maker));
  } catch (e) {
    return apiFail("starknet-conditions:list", e);
  }
}

export async function POST(req: Request) {
  if (!LIVE_ORDERS_ENABLED) return off();
  try {
    if (!rateLimit(`sn-cond-post:${callerIp(req)}`, 30)) return NextResponse.json({ error: "Too many requests — slow down." }, { status: 429 });
    const b = await readJsonCapped(req, SN_PRESIGNED_ENABLED ? 120_000 : 8_000); // (flag on: a signed-ahead ladder is up to 8 messages of a few kB each)
    const maker = snKey(b.maker);
    if (!maker) return NextResponse.json({ error: "Send the maker wallet." }, { status: 400 });
    if (!(await snConditionAuthorized(req, maker))) return unauth();
    if (b.action === "cancel" || b.action === "consume") {
      if (typeof b.id !== "string") return NextResponse.json({ error: "Send the order id." }, { status: 400 });
      return NextResponse.json(await updateSnCondition(maker, b.id, b.action, { hash: typeof b.hash === "string" ? b.hash : undefined }));
    }
    // one sender per fired order: claim -> sent (hash) -> consume by receipt, or release; rearm = a missed limit
    if (b.action === "claim" || b.action === "sent" || b.action === "release" || b.action === "rearm") {
      if (typeof b.id !== "string") return NextResponse.json({ error: "Send the order id." }, { status: 400 });
      return NextResponse.json(await sendSnCondition(maker, b.id, b.action, { by: typeof b.by === "string" ? b.by : undefined, hash: typeof b.hash === "string" ? b.hash : undefined, note: typeof b.note === "string" ? b.note : undefined }));
    }
    // signed-ahead messages for one armed order (404 while NEXT_PUBLIC_STARKNET_ORDERS_PRESIGNED is off); the answer
    // carries the order with its public terms only
    if (b.action === "presign") {
      if (typeof b.id !== "string") return NextResponse.json({ error: "Send the order id." }, { status: 400 });
      return NextResponse.json(await presignSnCondition(maker, b.id, b.presign));
    }
    if (b.action === "cancelAll") return NextResponse.json(await cancelAllSnConditions(maker, typeof b.token === "string" ? b.token : undefined));
    if (b.action === "fail") {
      if (typeof b.id !== "string") return NextResponse.json({ error: "Send the order id." }, { status: 400 });
      return NextResponse.json(await failSnCondition(maker, b.id, typeof b.reason === "string" && b.reason ? b.reason : "Couldn't trade."));
    }
    // TWAP slices (lib/live/twap.ts): a landed slice by its hash (the receipt is read first), a skip, pause / resume
    if (b.action === "fill" || b.action === "skip" || b.action === "pause" || b.action === "resume") {
      if (typeof b.id !== "string") return NextResponse.json({ error: "Send the order id." }, { status: 400 });
      return NextResponse.json(await twapSnAction(maker, b.id, b.action, { hash: typeof b.hash === "string" ? b.hash : undefined, round: Number(b.round), reason: typeof b.reason === "string" ? b.reason.slice(0, 160) : undefined }));
    }
    if (b.action === "placeGroup") {
      if (!Array.isArray(b.legs) || !b.legs.length || b.legs.length > 6) return NextResponse.json({ error: "Send 1 to 6 legs." }, { status: 400 });
      const legs: SnInput[] = [];
      for (const l of b.legs as Record<string, unknown>[]) {
        const r = parsePlace(maker, l);
        if (typeof r === "string") return NextResponse.json({ error: r }, { status: 400 });
        legs.push({ ...r, role: l.role === "tp" || l.role === "sl" ? l.role : undefined });
      }
      return NextResponse.json({ orders: await placeSnGroup(maker, legs) });
    }
    if (b.action !== "place" && b.action !== "replace") return NextResponse.json({ error: "action: place, placeGroup, replace, cancel, cancelAll, consume, fail, fill, skip, pause or resume" }, { status: 400 });
    const r = parsePlace(maker, b);
    if (typeof r === "string") return NextResponse.json({ error: r }, { status: 400 });
    if (b.action === "replace") {
      if (typeof b.id !== "string") return NextResponse.json({ error: "Send the order id." }, { status: 400 });
      return NextResponse.json(await replaceSnCondition(maker, b.id, r));
    }
    return NextResponse.json(await placeSnCondition(r));
  } catch (e) {
    return apiFail("starknet-conditions", e);
  }
}

/** One order's fields from a request body (a string = what's wrong). */
function parsePlace(maker: string, b: Record<string, unknown>): SnInput | string {
  if (b.side !== "buy" && b.side !== "sell") return "Side: buy or sell.";
  if (!KINDS.includes(b.kind as ConditionKind)) return "kind: stop, limit, bracket, trailing, move or dca.";
  if (typeof b.token !== "string" || typeof b.amount !== "string") return "Send {token, amount}.";
  // exactly what the trade planners accept, so an armed order can always be executed
  if (!/^\d{1,24}(\.\d{1,18})?$/.test(b.amount) || !(Number(b.amount) > 0)) return "Enter an amount as a plain number (up to 18 decimals).";
  const n = (x: unknown) => (x === undefined || x === null || x === "" ? undefined : Number(x));
  return {
    maker, chain: SN_ORDERS_CHAIN, token: b.token, symbol: typeof b.symbol === "string" ? b.symbol.slice(0, 16) : "TOKEN",
    side: b.side, kind: b.kind as ConditionKind, amount: b.amount, slippageBps: Number(b.slippageBps),
    trigger: b.trigger === "above" || b.trigger === "below" ? b.trigger : undefined,
    basis: b.basis === "mcap" ? "mcap" : b.basis === "price" ? "price" : undefined,
    limitPrice: n(b.limitPrice), tpPrice: n(b.tpPrice), slPrice: n(b.slPrice), trail: n(b.trail), movePct: n(b.movePct),
    sizePct: n(b.sizePct),
    priceEq: b.priceEq && typeof b.priceEq === "object" ? (() => { const e = b.priceEq as Record<string, unknown>; return { limit: n(e.limit), tp: n(e.tp), sl: n(e.sl) }; })() : undefined,
    dca: b.dca && typeof b.dca === "object" ? (() => {
      const d = b.dca as { everyMs?: unknown; rounds?: unknown; twap?: unknown; limitPrice?: unknown; jitterPct?: unknown };
      return { everyMs: Number(d.everyMs), rounds: Number(d.rounds), ...(d.twap === true ? { twap: true, ...(n(d.limitPrice) ? { limitPrice: n(d.limitPrice) } : {}), ...(n(d.jitterPct) != null ? { jitterPct: n(d.jitterPct) } : {}) } : {}) };
    })() : undefined,
    durationMs: n(b.durationMs),
  };
}
