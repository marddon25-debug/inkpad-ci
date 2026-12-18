import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { isQuoteDomain, quoteBody } from "@/lib/uniStockCrosschain";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// POST /api/cctpx/quote { kind: "deploy" | "transfer", tokenId, src, dst, amount?, fast?, forwardTo? } -> Circle's signed
// CCTPx quote ({ signedQuote, feeTotalAmount, ... } as Iris returns it). Only UniPad's own lanes (Arc + the Uni stock
// destinations in lib/uniStockCrosschain.ts), so this is never a general Iris proxy.
export async function POST(req: Request) {
  try {
    if (!rateLimit(`cctpx-quote:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    const b = (await readJsonCapped(req, 4_096).catch(() => null)) as { kind?: string; tokenId?: string; src?: number; dst?: number; amount?: string; fast?: boolean; forwardTo?: string } | null;
    const kind = b?.kind === "deploy" ? "deploy" : b?.kind === "transfer" ? "transfer" : null;
    if (!kind || !/^0x[0-9a-fA-F]{64}$/.test(String(b?.tokenId)) || !Number.isInteger(b?.src) || !Number.isInteger(b?.dst) || !isQuoteDomain(b!.src!) || !isQuoteDomain(b!.dst!) || b!.src === b!.dst) {
      return NextResponse.json({ error: "Send kind, tokenId and two supported domains." }, { status: 400 });
    }
    const amount = kind === "transfer" ? BigInt(/^\d{1,40}$/.test(String(b!.amount)) ? String(b!.amount) : "0") : 1n;
    if (amount <= 0n) return NextResponse.json({ error: "Send a positive amount." }, { status: 400 });
    const forwardTo = /^0x[0-9a-fA-F]{40}$/.test(String(b!.forwardTo)) ? (b!.forwardTo as `0x${string}`) : null;
    const r = await fetch(`https://iris-api.circle.com/v2/quote/cctpx/${b!.tokenId}/${b!.src}/${b!.dst}`, {
      method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", signal: AbortSignal.timeout(10_000),
      body: quoteBody(kind, { amount, fast: !!b!.fast, forwardTo }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || typeof j?.signedQuote !== "string") return NextResponse.json({ error: `Circle did not quote this: ${String(j?.error ?? j?.message ?? r.status).slice(0, 200)}` }, { status: r.status >= 500 ? 502 : 422 });
    return NextResponse.json(j, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("cctpx-quote", e, {});
  }
}
