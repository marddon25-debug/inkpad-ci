// /tools multisender: USDC on an EVM chain (Arc's native USDC included) delivered as native HYPE on HyperEVM, through
// Relay (keyless). The browser asks per leg: {user, recipient, chainId, currency, amount}; this asks Relay for an
// EXACT_INPUT quote and hands back ONLY calls to Relay's own contracts on that chain (an approval no larger than the
// amount, then the deposit), checked by checkRelaySteps. Proven 2026-11-03 Arc → HyperEVM: one deposit tx, ~206k gas,
// filled in ~2 s. Read-only: the sending wallet's key signs in the browser; nothing is signed or stored here.
import { NextResponse } from "next/server";
import { checkRelaySteps, relayChains, relayContracts, type RelayQuoteRes } from "@/lib/server/starknet/srcswap";
import { readJsonCapped } from "@/lib/server/apiError";

export const dynamic = "force-dynamic";
const HYPEREVM = 999;
const NATIVE = "0x0000000000000000000000000000000000000000";
const addr = (v: unknown) => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);

export async function POST(req: Request) {
  let b: { user?: string; recipient?: string; chainId?: number; currency?: string; amount?: string };
  try { b = await readJsonCapped(req, 2_048); } catch { return NextResponse.json({ error: "bad request" }, { status: 400 }); }
  const chainId = Number(b.chainId), amount = String(b.amount ?? "");
  if (!addr(b.user) || !addr(b.recipient) || !addr(b.currency) || !Number.isInteger(chainId) || chainId === HYPEREVM || !/^\d{1,40}$/.test(amount) || BigInt(amount) <= 0n) {
    return NextResponse.json({ error: "bad request" }, { status: 400 });
  }
  const allowed = relayContracts((await relayChains()).find((c) => c.id === chainId));
  if (!allowed.size) return NextResponse.json({ error: "Relay does not serve that chain right now" }, { status: 400 });
  const r = await fetch("https://api.relay.link/quote", {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(12_000),
    body: JSON.stringify({ user: b.user, recipient: b.recipient, originChainId: chainId, destinationChainId: HYPEREVM, originCurrency: b.currency, destinationCurrency: NATIVE, amount, tradeType: "EXACT_INPUT" }),
  }).catch(() => null);
  const j = (r ? await r.json().catch(() => null) : null) as RelayQuoteRes | null;
  if (!r || !r.ok || !j) return NextResponse.json({ error: (j?.message ?? "Relay did not answer") + "" }, { status: 502 });
  try {
    const { approval, txs, requestId } = checkRelaySteps(j, { chainId, user: b.user!, fromToken: b.currency!, amount: BigInt(amount), allowed });
    return NextResponse.json({ approval, txs, requestId, out: j.details?.currencyOut?.amount ?? "0", min: j.details?.currencyOut?.minimumAmount ?? "0", usd: j.details?.currencyOut?.amountUsd ?? null, seconds: j.details?.timeEstimate ?? null });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "route refused" }, { status: 502 });
  }
}

/** ?requestId=… → Relay's fill status for one leg ("success", "failure", "refund", "pending", …). */
export async function GET(req: Request) {
  const id = new URL(req.url).searchParams.get("requestId") ?? "";
  if (!/^0x[0-9a-fA-F]{64}$/.test(id)) return NextResponse.json({ error: "bad request" }, { status: 400 });
  const r = await fetch(`https://api.relay.link/intents/status/v2?requestId=${id}`, { signal: AbortSignal.timeout(8_000) }).catch(() => null);
  const j = (r ? await r.json().catch(() => null) : null) as { status?: string; txHashes?: string[] } | null;
  return NextResponse.json({ status: j?.status ?? "unknown", txHashes: j?.txHashes ?? [] }, { headers: { "cache-control": "no-store" } });
}
