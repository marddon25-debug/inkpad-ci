import { NextResponse } from "next/server";
import { readJsonCapped, apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import {
  createEvmLimit,
  submitEvmLimit,
  listEvmLimits,
  cancelSignEvm,
  cancelEvm,
  cancelOnchainEvm,
  type LoQuoteKey,
} from "@/lib/server/live/kyber";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";

const off = () => NextResponse.json({ error: "not found" }, { status: 404 });

// LIVE limit orders (KyberSwap Limit Order protocol), non-custodial on every chain it serves —
// this route NEVER signs and NEVER holds keys. It builds and CHECKS the EIP-712 order the maker's
// wallet signs (lib/server/live/kyber.ts), relays the signature to Kyber's book, reads orders back,
// and builds gasless / on-chain cancels. Scoped to Arc first; extends to other live EVM chains
// Kyber serves. Conditional orders (stop/TP-SL/trailing/DCA) are a separate route (watcher-based).
//
// GET  /api/live/orders?maker=<wallet>&status=active|history[&chain=arc-mainnet] → {orders}
// POST {action:'create',maker,chain,side,token,amount,limitPrice|limitPriceUsd,quoteAsset?,expiresAt?}
//      {action:'submit',id,maker,signature}
//      {action:'cancel-sign',maker,chain,orderIds[]} | {action:'cancel',maker,chain,orderIds[],signature}
//      {action:'cancel-onchain',maker,chain,orderIds[]}
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const ids = (x: unknown): number[] => (Array.isArray(x) ? x.map(Number) : []);
const isQuoteKey = (x: unknown): x is LoQuoteKey => x === "USDC" || x === "WRAPPED";

export async function GET(req: Request) {
  if (!LIVE_ORDERS_ENABLED) return off();
  try {
    if (!rateLimit(`live-orders:${callerIp(req)}`, 30)) {
      return NextResponse.json({ error: "Too many requests — slow down." }, { status: 429 });
    }
    const q = new URL(req.url).searchParams;
    const maker = q.get("maker") || "";
    const status = q.get("status") === "history" ? "closed" : "active";
    const chain = q.get("chain") || undefined;
    return NextResponse.json(await listEvmLimits(maker, status, chain));
  } catch (e) {
    return apiFail("live-orders:list", e);
  }
}

export async function POST(req: Request) {
  if (!LIVE_ORDERS_ENABLED) return off();
  try {
    if (!rateLimit(`live-orders-post:${callerIp(req)}`, 20)) {
      return NextResponse.json({ error: "Too many requests — slow down." }, { status: 429 });
    }
    const b = await readJsonCapped(req, 16_000);
    const maker = typeof b.maker === "string" ? b.maker : "";
    if (!maker) return NextResponse.json({ error: "Send the maker wallet." }, { status: 400 });

    switch (b.action) {
      case "create": {
        if ((b.side !== "buy" && b.side !== "sell") || typeof b.token !== "string" || typeof b.chain !== "string" || typeof b.amount !== "string" || (typeof b.limitPrice !== "string" && !(Number(b.limitPriceUsd) > 0))) {
          return NextResponse.json({ error: "Send {maker,chain,side,token,amount,limitPrice|limitPriceUsd}." }, { status: 400 });
        }
        return NextResponse.json(
          await createEvmLimit({
            maker,
            chain: b.chain,
            side: b.side,
            token: b.token,
            amount: b.amount,
            ...(typeof b.limitPrice === "string" ? { limitPrice: b.limitPrice } : { limitPriceUsd: Number(b.limitPriceUsd) }),
            ...(isQuoteKey(b.quoteAsset) ? { quoteAsset: b.quoteAsset } : {}),
            ...(Number.isFinite(b.expiresAt) ? { expiresAt: Number(b.expiresAt) } : {}),
          }),
        );
      }
      case "submit": {
        if (typeof b.id !== "string" || typeof b.signature !== "string") return NextResponse.json({ error: "Send {id, maker, signature}." }, { status: 400 });
        return NextResponse.json(await submitEvmLimit({ id: b.id, maker, signature: b.signature }));
      }
      case "cancel-sign": {
        if (typeof b.chain !== "string") return NextResponse.json({ error: "Send the chain of the orders." }, { status: 400 });
        return NextResponse.json(await cancelSignEvm({ maker, chain: b.chain, orderIds: ids(b.orderIds) }));
      }
      case "cancel": {
        if (typeof b.chain !== "string" || typeof b.signature !== "string") return NextResponse.json({ error: "Send {maker, chain, orderIds, signature}." }, { status: 400 });
        return NextResponse.json(await cancelEvm({ maker, chain: b.chain, orderIds: ids(b.orderIds), signature: b.signature }));
      }
      case "cancel-onchain": {
        if (typeof b.chain !== "string") return NextResponse.json({ error: "Send the chain of the orders." }, { status: 400 });
        return NextResponse.json(await cancelOnchainEvm({ maker, chain: b.chain, orderIds: ids(b.orderIds) }));
      }
      default:
        return NextResponse.json({ error: "action: 'create', 'submit', 'cancel-sign', 'cancel' or 'cancel-onchain'." }, { status: 400 });
    }
  } catch (e) {
    return apiFail("live-orders:post", e);
  }
}
