import { NextResponse } from "next/server";
import { readJsonCapped, apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { listSuiConditions, placeSuiCondition, suiConditionAuthorized, suiOrderPrice, suiOrdersLive, twapSuiAction, updateSuiCondition } from "@/lib/server/sui/conditions";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import { suiKey } from "@/lib/sui/conditions";
import type { ConditionKind } from "@/lib/live/conditionTypes";

// SUI advanced orders (stop / limit / TP-SL / trailing / % move / DCA), non-custodial: arm, list, cancel,
// consume. The watcher flags crossings; the page opens a fresh quote the user signs in their Sui wallet.
//
// GET  ?chain=sui&quotes=<m1,m2,…>     -> {quotes: {market: {priceUsd, mcapUsd, nativeUsd}}} (the watcher's prices; public)
// GET  ?chain=sui&maker=<wallet>       -> {open, history}                     (x-sui-cond-auth)
// POST {chain, action:'place', maker, token(market id), symbol, side, kind, amount, slippageBps, ...kind fields, durationMs?}
//      {chain, action:'cancel'|'consume', maker, id}                         (x-sui-cond-auth)
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
const off = () => NextResponse.json({ error: "not found" }, { status: 404 });
const KINDS: ConditionKind[] = ["stop", "limit", "bracket", "trailing", "move", "dca"];
const unauth = () => NextResponse.json({ error: "Sign with your Sui wallet to manage your orders." }, { status: 401 });

export async function GET(req: Request) {
  if (!LIVE_ORDERS_ENABLED) return off();
  try {
    const q = new URL(req.url).searchParams;
    const chain = q.get("chain") ?? "";
    if (!suiOrdersLive(chain)) return NextResponse.json({ error: "Sui advanced orders aren't available on that network." }, { status: 404 });
    const many = q.get("quotes");
    if (many) {
      if (!rateLimit(`sui-cond-qs:${callerIp(req)}`, 600)) return NextResponse.json({ error: "Too many requests — slow down." }, { status: 429 });
      const toks = [...new Set(many.split(",").map(suiKey))].filter(Boolean).slice(0, 20);
      const out = await Promise.all(toks.map(async (t) => [t, await suiOrderPrice(chain, t).catch(() => null)] as const));
      return NextResponse.json({ quotes: Object.fromEntries(out) });
    }
    if (!rateLimit(`sui-cond:${callerIp(req)}`, 120)) return NextResponse.json({ error: "Too many requests — slow down." }, { status: 429 });
    const maker = suiKey(q.get("maker"));
    if (!maker) return NextResponse.json({ error: "Send the maker wallet." }, { status: 400 });
    if (!(await suiConditionAuthorized(req, maker, chain))) return unauth();
    return NextResponse.json(await listSuiConditions(chain, maker));
  } catch (e) {
    return apiFail("sui-conditions:list", e);
  }
}

export async function POST(req: Request) {
  if (!LIVE_ORDERS_ENABLED) return off();
  try {
    if (!rateLimit(`sui-cond-post:${callerIp(req)}`, 30)) return NextResponse.json({ error: "Too many requests — slow down." }, { status: 429 });
    const b = await readJsonCapped(req, 8_000);
    const chain = typeof b.chain === "string" ? b.chain : "";
    if (!suiOrdersLive(chain)) return NextResponse.json({ error: "Sui advanced orders aren't available on that network." }, { status: 404 });
    const maker = suiKey(b.maker);
    if (!maker) return NextResponse.json({ error: "Send the maker wallet." }, { status: 400 });
    if (!(await suiConditionAuthorized(req, maker, chain))) return unauth();
    if (b.action === "cancel" || b.action === "consume") {
      if (typeof b.id !== "string") return NextResponse.json({ error: "Send the order id." }, { status: 400 });
      return NextResponse.json(await updateSuiCondition(chain, maker, b.id, b.action));
    }
    // TWAP slices (lib/live/twap.ts): a landed slice by its digest (read on chain first), a skip, pause / resume
    if (b.action === "fill" || b.action === "skip" || b.action === "pause" || b.action === "resume") {
      if (typeof b.id !== "string") return NextResponse.json({ error: "Send the order id." }, { status: 400 });
      return NextResponse.json(await twapSuiAction(chain, maker, b.id, b.action, { digest: typeof b.hash === "string" ? b.hash : undefined, round: Number(b.round), reason: typeof b.reason === "string" ? b.reason.slice(0, 160) : undefined }));
    }
    if (b.action !== "place") return NextResponse.json({ error: "action: place, cancel, consume, fill, skip, pause or resume" }, { status: 400 });
    if (b.side !== "buy" && b.side !== "sell") return NextResponse.json({ error: "Side: buy or sell." }, { status: 400 });
    if (!KINDS.includes(b.kind)) return NextResponse.json({ error: "kind: stop, limit, bracket, trailing, move or dca." }, { status: 400 });
    if (typeof b.token !== "string" || typeof b.amount !== "string") return NextResponse.json({ error: "Send {token, amount}." }, { status: 400 });
    const n = (x: unknown) => (x === undefined || x === null || x === "" ? undefined : Number(x));
    return NextResponse.json(await placeSuiCondition({
      maker, chain, token: b.token, symbol: typeof b.symbol === "string" ? b.symbol.slice(0, 16) : "TOKEN",
      side: b.side, kind: b.kind, amount: b.amount, slippageBps: Number(b.slippageBps),
      trigger: b.trigger === "above" || b.trigger === "below" ? b.trigger : undefined,
      basis: b.basis === "mcap" ? "mcap" : b.basis === "price" ? "price" : undefined,
      limitPrice: n(b.limitPrice), tpPrice: n(b.tpPrice), slPrice: n(b.slPrice), trail: n(b.trail), movePct: n(b.movePct),
      dca: b.dca && typeof b.dca === "object" ? (() => {
        const d = b.dca as { everyMs?: unknown; rounds?: unknown; twap?: unknown; limitPrice?: unknown; jitterPct?: unknown };
        return { everyMs: Number(d.everyMs), rounds: Number(d.rounds), ...(d.twap === true ? { twap: true, ...(n(d.limitPrice) ? { limitPrice: n(d.limitPrice) } : {}), ...(n(d.jitterPct) != null ? { jitterPct: n(d.jitterPct) } : {}) } : {}) };
      })() : undefined,
      durationMs: n(b.durationMs),
    }));
  } catch (e) {
    return apiFail("sui-conditions", e);
  }
}
