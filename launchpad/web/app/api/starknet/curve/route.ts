import { cachedGET } from "@/lib/server/routeCache";
import { NextResponse } from "next/server";
import { buildSnapshot, communityInfo, curveBoard, curveHolders, curvePage, curveTradesSince, fillsOf, isCurveV4Pad, launchedToken, planAdmin, planBundle, planClaim, planCurveLaunch, planCurveTrade, curveVanityParams, premiumFreeList, readCurve, readMaxWallet } from "@/lib/server/starknet/curve";
import { readJsonCapped, callerIp, apiFail } from "@/lib/server/apiError";
import { storeReady } from "@/lib/server/tradeStore";
import { curveStoredTrades } from "@/lib/server/tradeIndexer";
import { rateLimit } from "@/lib/server/comments";
import { snRpc } from "@/lib/server/starknet/rpc";
import { swr } from "@/lib/server/swr";
import { snAddress } from "@/lib/starknet/encode";
import type { CurveQuoteWire } from "@/lib/starknet/curveQuote";
import type { MaxWalletWire } from "@/lib/starknet/maxWallet";
import { getCurveProfile, getCurveProfileImage, setCurveProfile } from "@/lib/server/starknet/curveProfile";
import { withBase } from "@/lib/basePath";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const ADDR = /^0x[0-9a-fA-F]{1,64}$/;
const json = (v: unknown) => NextResponse.json(v, { headers: { "cache-control": "no-store" } });

// STARKPad bonding-curve launches (cairo/starkpad_curve).
// GET  ?board=1                       -> the curve launches, newest first, with % to graduation
// GET  ?profile=0x.. / ?profileImg=0x.. -> the creator's signed profile / its stored logo (POST action "profile" sets it)
// GET  ?token=0x..                    -> one launch: curve, receivers, epochs, trades (pad events)
// GET  ?holders=0x..&from=<block>     -> holders from Transfer events
// GET  ?community=0x..[&holder=0x..]  -> receivers, epochs, the holder's claims (with proofs)
// GET  ?tx=0x..                       -> the token a landed launch transaction created
// GET  ?state=0x..                    -> the curve + fee terms for the page's local quote (lib/starknet/curveQuote.ts), ~1 s cache
// GET  ?fills=<tx>&ftoken=0x..        -> what that transaction delivered of the token to each wallet
// POST { action: "launch" | "trade" | "bundle" | "claim" | "snapshot" | "admin", ... } -> calls + a dry run.
// Nothing is signed or sent here.
async function getUncached(req: Request) {
  if (!rateLimit(`sn:curve:${callerIp(req)}`, 240, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const u = new URL(req.url);
    const q = (k: string) => u.searchParams.get(k) ?? "";
    if (u.searchParams.has("board")) return json(await curveBoard());
    // GET ?isCurve=0x.. -> { curve: true } while the token trades on its bonding curve (false otherwise, graduated
    // included): always a 200, so asking about any token never logs a 404 (the bundle desk asks for every token)
    if (q("isCurve")) {
      if (!ADDR.test(q("isCurve"))) return NextResponse.json({ error: "bad token" }, { status: 400 });
      const r = await readCurve(q("isCurve"));
      return json({ curve: !!r && !r.curve.migrated });
    }
    // GET ?profile=0x.. -> the creator's signed logo / description / links; ?profileImg=0x.. -> the stored logo
    if (q("profile")) {
      if (!ADDR.test(q("profile"))) return NextResponse.json({ error: "bad token" }, { status: 400 });
      return json({ profile: await getCurveProfile(q("profile"), (t, v) => `${withBase("/api/starknet/curve")}?profileImg=${t}&v=${v}`) });
    }
    if (q("profileImg")) {
      const img = ADDR.test(q("profileImg")) ? await getCurveProfileImage(q("profileImg")) : null;
      if (!img) return NextResponse.json({ error: "no logo" }, { status: 404 });
      // versioned URL (?v=save time): a new logo is a new URL, so this one never changes
      return new NextResponse(new Uint8Array(img.bytes), { headers: { "content-type": img.type, "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" } });
    }
    if (q("token")) {
      if (!ADDR.test(q("token"))) return NextResponse.json({ error: "bad token" }, { status: 400 });
      // The page's trades from the trade store (the indexer reads the pad's events); the curve,
      // epochs and price are still this read's.
      if (storeReady()) {
        const t = await curveStoredTrades(q("token"));
        const page = await curvePage(q("token"), t.trades);
        return json({ ...page, syncing: t.syncing, history: t.history });
      }
      return json(await curvePage(q("token")));
    }
    // GET ?trades=0x..&from=<block> -> the pad's trades from that block (the page's 3 s live poll)
    if (q("trades")) {
      if (!ADDR.test(q("trades")) || !/^\d{1,12}$/.test(q("from"))) return NextResponse.json({ error: "bad token or block" }, { status: 400 });
      if (storeReady()) return json(await curveStoredTrades(q("trades"), Number(q("from"))));
      return json({ trades: await curveTradesSince(q("trades"), Number(q("from"))) });
    }
    if (q("holders")) {
      if (!ADDR.test(q("holders"))) return NextResponse.json({ error: "bad token" }, { status: 400 });
      return json(await curveHolders(q("holders"), Math.max(0, Number(q("from")) || 0)));
    }
    if (q("community")) {
      if (!ADDR.test(q("community")) || (q("holder") && !ADDR.test(q("holder")))) return NextResponse.json({ error: "bad address" }, { status: 400 });
      return json(await communityInfo(q("community"), q("holder") || undefined));
    }
    if (q("fills")) {
      if (!ADDR.test(q("fills")) || !ADDR.test(q("ftoken"))) return NextResponse.json({ error: "bad tx or token" }, { status: 400 });
      return json(await fillsOf(q("fills"), q("ftoken")));
    }
    if (q("tx")) {
      if (!ADDR.test(q("tx"))) return NextResponse.json({ error: "bad tx" }, { status: 400 });
      // its own budget (a receipt read per new tx; the client asks once per launch): 240/min of these was a lever
      // on the shared node quota (audit M3)
      if (!rateLimit(`sn:curve:tx:${callerIp(req)}`, 20, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
      return json({ token: await launchedToken(q("tx")) });
    }
    return NextResponse.json({ error: "board, token, holders, community or tx" }, { status: 400 });
  } catch (e) {
    return apiFail("starknet curve", e);
  }
}

export async function POST(req: Request) {
  if (!rateLimit(`sn:curve:post:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    // (160 KB: a profile carries its logo, up to 90 KB of image as base64)
    const body = ((await readJsonCapped(req, 160_000)) ?? {}) as Record<string, unknown>;
    switch (body.action) {
      case "profile":
        if (!rateLimit(`sn:curve:profile:${callerIp(req)}`, 10, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
        return json(await setCurveProfile({ token: body.token, profile: body.profile, at: body.at, signature: body.signature }));
      case "launch": return json(await planCurveLaunch(body));
      case "vanity": return json(await curveVanityParams(body));
      case "trade": return json(await planCurveTrade(body));
      case "bundle": {
        // The $STARKPAD holder rate needs the payer's own signature (x-sn-cond-auth, as for orders): the bundle's
        // calls aren't bound to the payer, so a named holder alone proves nothing. No header / bad one: normal rate.
        const holderAuth = req.headers.get("x-sn-cond-auth")
          ? await import("@/lib/server/starknet/conditions").then((m) => m.snConditionAuthorized(req, String(body.payer ?? ""))).catch(() => false)
          : false;
        return json(await planBundle(body, { holderAuth }));
      }
      case "claim": return json(await planClaim(body));
      case "snapshot":
        if (!rateLimit(`sn:curve:snap:${callerIp(req)}`, 6, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
        return json(await buildSnapshot(String(body.token ?? "")));
      case "admin": return json(await planAdmin(body));
      default: return NextResponse.json({ error: "action: launch | trade | bundle | claim | snapshot | admin | profile" }, { status: 400 });
    }
  } catch (e) {
    return apiFail("starknet curve", e);
  }
}

/** The curve state the trade panel quotes from on every keystroke: readCurve (get_launch, get_curve,
 *  receivers), cached 1 s per token with ONE read in flight (lib/server/swr.ts), plus the chain's clock
 *  while an anti-snipe premium can still apply (the premium is per second of chain time). Curve pad v4
 *  launches with a premium also carry their premium-free list (`premiumExempt`, its own 60 s cache; null =
 *  unread: the page then quotes the premium); other launches carry no such key. */
type QuoteStateBody = (CurveQuoteWire & { chainNow: number; readAt: number; maxWallet?: MaxWalletWire | null }) | null;
async function quoteState(token: string): Promise<QuoteStateBody> {
  return swr<QuoteStateBody>(`sn:curve:qstate:${token}`, 1000, 1000, async () => {
    const r = await readCurve(token);
    if (!r) return null;
    const l = r.launch, c = r.curve;
    const wall = Math.floor(Date.now() / 1000);
    const premiumLive = l.launchFeeBps > 0 && wall < l.createdAt + l.launchFeeWindow + 120;
    const chainNow = premiumLive
      ? await snRpc<{ timestamp: number }>("starknet_getBlockWithTxHashes", { block_id: "latest" }).then((x) => Number(x.timestamp)).catch(() => wall)
      : wall;
    return {
      virtualQuoteReserves: c.virtualQuoteReserves, virtualTokenReserves: c.virtualTokenReserves, realQuoteReserves: c.realQuoteReserves, realTokenReserves: c.realTokenReserves,
      complete: c.complete, migrated: c.migrated, protocolFeeBps: l.protocolFeeBps, creatorFeeBps: l.creatorFeeBps,
      launchFeeBps: l.launchFeeBps, launchFeeWindow: l.launchFeeWindow, createdAt: l.createdAt, launcher: l.launcher,
      ...(isCurveV4Pad(r.pad) ? { premiumExempt: l.launchFeeBps > 0 ? await premiumFreeList(token, r.pad).catch(() => null) : [] } : {}),
      // v4 launches with a max per wallet (absent: no rule; null: unread, the buy box shows "-" and blocks the buy)
      ...(isCurveV4Pad(r.pad) && !c.migrated ? await readMaxWallet(token, r.pad).then((mw) => (mw === undefined ? {} : { maxWallet: mw })) : {}),
      chainNow, readAt: Date.now(),
    };
  });
}

// Public answer, cached briefly (lib/server/routeCache.ts): identical requests share one read.
export async function GET(req: Request) {
  const st = new URL(req.url).searchParams.get("state");
  if (st !== null) {
    // its own 1 s cache (quoteState), not the route's 5 s one
    if (!rateLimit(`sn:curve:state:${callerIp(req)}`, 240, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
    const token = ADDR.test(st) ? snAddress(st) : "";
    if (!token) return NextResponse.json({ error: "bad token" }, { status: 400 });
    try {
      const s = await quoteState(token);
      return s ? json(s) : NextResponse.json({ error: "not a STARKPad bonding-curve token" }, { status: 404 });
    } catch (e) {
      return apiFail("starknet curve state", e);
    }
  }
  return cachedGET(req, 5000, 60000, (r) => getUncached(r));
}
