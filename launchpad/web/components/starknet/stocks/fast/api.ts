// STARKPad stocks fast lane: the browser's calls. The quote endpoint, the order status, the hint after signing, and
// this browser's OWN KyberSwap price (the quote is checked against it before the wallet opens).
import { withBase } from "@/lib/basePath";
import type { FastOrderView, FastQuote, FastSide } from "@/lib/starknet/stockFast";
import type { InstantWire } from "@/lib/starknet/stockFastInstant";

const API = () => withBase("/api/starknet/stock-fast");
export type FastAnswer =
  | { lane: "fast"; quote: FastQuote; feeBps: number; eta: { text: string; landedS: number; tailS: number; refundWithinS: number } }
  | { lane: "standard" | "none"; reason: string; text: string; retryAfterS: number | null };

async function post<T>(body: unknown): Promise<T> {
  const r = await fetch(API(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store" });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error((j && typeof j.error === "string" && j.error) || "The fast lane didn't answer.");
  return j as T;
}
export const fastQuoteApi = (p: { side: FastSide; ticker: string; user: string; amount: bigint; slippageBps: number }) =>
  post<FastAnswer>({ action: "quote", side: p.side, ticker: p.ticker, user: p.user, amount: String(p.amount), slippageBps: p.slippageBps });
export const fastSubmittedApi = (p: { quoteId: string; orderId: string; tx: string }) => post<{ ok: boolean }>({ action: "submitted", ...p });
export async function fastOrderApi(id: string): Promise<FastOrderView | null> {
  const r = await fetch(`${API()}?order=${id}`, { cache: "no-store" });
  if (!r.ok) return null;
  return ((await r.json().catch(() => null)) as { order?: FastOrderView } | null)?.order ?? null;
}
export async function fastHealthApi(): Promise<{ open: boolean; reason: string | null; text: string | null }> {
  const r = await fetch(`${API()}?health=1`, { cache: "no-store" }).catch(() => null);
  if (!r?.ok) return { open: false, reason: "off", text: null };
  return (await r.json().catch(() => ({ open: false, reason: "off", text: null }))) as { open: boolean; reason: string | null; text: string | null };
}
// (copied from lib/client/stocksVerify.ts, whose kyberOut is not exported: the same keyless route call, RFQ excluded)
const KYBER = "https://aggregator-api.kyberswap.com/robinhood/api/v1";
/** This browser's own route output for the trade; null = it couldn't price it (then nothing is signed). */
export async function ownKyberOut(tokenIn: string, tokenOut: string, amountIn: bigint): Promise<bigint | null> {
  try {
    const r = await fetch(`${KYBER}/routes?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${amountIn}&excludeRFQSources=true`, { headers: { "x-client-id": "starkpad" }, cache: "no-store", signal: AbortSignal.timeout(4_000) });
    const out = (await r.json())?.data?.routeSummary?.amountOut;
    return r.ok && out ? BigInt(out) : null;
  } catch { return null; }
}

// ───────────────────────────── instant mode ─────────────────────────────
export type InstantAnswer =
  | { lane: "instant"; wire: InstantWire }
  | { lane: "order" | "none"; reason: string; text: string; retryAfterS: number | null };
export type InstantFixKind = "requote" | "fallback" | "paused" | "wallet" | "unknown";
export const instantQuoteApi = (p: { side: FastSide; ticker: string; user: string; amount: bigint }) =>
  post<InstantAnswer>({ action: "instant", side: p.side, ticker: p.ticker, user: p.user, amount: String(p.amount) });
export const instantCheckApi = (p: { quoteId: string; user: string; minOut: bigint }) =>
  post<{ ok: true } | { ok: false; fix: InstantFixKind; text: string }>({ action: "instant_check", quoteId: p.quoteId, user: p.user, minOut: String(p.minOut) });
export type InstantResultView =
  | { status: "pending" }
  | { status: "done"; final: boolean; swap: { side: FastSide; ticker: string; paid: string; received: string; fee: string; feeBps: number; tx: string } }
  | { status: "reverted"; fix: InstantFixKind; text: string };
export async function instantResultApi(quoteId: string, tx: string): Promise<InstantResultView> {
  const r = await fetch(`${API()}?swap=${tx}&quote=${quoteId}`, { cache: "no-store" }).catch(() => null);
  if (!r?.ok) return { status: "pending" };
  return ((await r.json().catch(() => null)) as InstantResultView | null) ?? { status: "pending" };
}
export async function instantHealthApi(): Promise<{ open: boolean; reason: string | null }> {
  const r = await fetch(`${API()}?health=1`, { cache: "no-store" }).catch(() => null);
  if (!r?.ok) return { open: false, reason: "off" };
  const j = (await r.json().catch(() => null)) as { instant?: { open: boolean; reason: string | null } } | null;
  return j?.instant ?? { open: false, reason: "instant_off" };
}
