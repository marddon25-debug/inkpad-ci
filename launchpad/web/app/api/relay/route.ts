import { NextResponse } from "next/server";
import { readJsonCapped } from "@/lib/server/apiError";
import { quoteRelayBridge, quoteRelayBuy, quoteRelayTransfer, relayPadChains, relayStatus, relayFeeBalances, relayClaimFees, relaySubmitClaim } from "@/lib/server/relay";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { sessionFrom } from "@/lib/server/account/session";
import { rateLimit } from "@/lib/server/comments";
import { SOL_RPCS } from "@/lib/server/starknet/srcswap";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// "Pay from any chain" (Relay, keyless). POST JSON, addresses in the body (never the URL):
//   { op: "chains" }                                   -> our pad chains + whether Relay fills there
//   { op: "buy", chain, token, amountIn, minOut, recipient, origin:{chainId,currency}, user, maxIn? }
//                                                      -> checked quote + the origin tx(s) to sign
//   { op: "bridge", purpose:"fund"|"gas", chain, recipient, origin, user, amount?, currency?, maxIn? }
//   { op: "transfer", origin:{chainId,currency}, dest:{chainId,currency}, user, recipient, amount, minDeliver? }
//                                                      -> universal plain bridge (any ⇄ Arc, both ways)
//   { op: "status", requestId }
// Every route is checked server-side before any wallet sees it (lib/server/relay.ts).
/** Charge `n - 1` more rate-limit tokens (the request itself took one). */
function spend(req: Request, n: number): boolean {
  for (let i = 1; i < Math.min(100, n); i++) if (!rateLimit(`relay:${callerIp(req)}`, 90, 60_000)) return false;
  return true;
}
async function quoteRelayTransfers(b: Record<string, unknown>, sessionWallet: string | null) {
  const items = Array.isArray(b.items) ? (b.items as Record<string, unknown>[]).slice(0, 100) : [];
  if (!items.length) throw Object.assign(new Error("Send 1-100 transfers."), { status: 400, expose: true });
  const out: ({ quote: Awaited<ReturnType<typeof quoteRelayTransfer>> } | { error: string })[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      try { out[i] = { quote: await quoteRelayTransfer(items[i], sessionWallet) }; }
      catch (e) { out[i] = { error: (e as Error)?.message?.slice(0, 200) ?? "quote failed" }; }
    }
  }));
  return out;
}
async function relayStatuses(ids: unknown) {
  const list = Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string" && /^0x[0-9a-fA-F]{64}$/.test(x)).slice(0, 100) : [];
  return Promise.all(list.map((id) => relayStatus(id).catch(() => ({ status: "unknown" }))));
}
async function solSendSigned(tx: unknown) {
  if (typeof tx !== "string" || tx.length < 100 || tx.length > 3_000 || !/^[A-Za-z0-9+/=]+$/.test(tx)) throw Object.assign(new Error("Send one signed Solana transaction."), { status: 400, expose: true });
  let last = "";
  for (const url of SOL_RPCS()) {
    try {
      const r = await fetch(url, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(8_000),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [tx, { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 5 }] }) });
      const j = (await r.json()) as { result?: string; error?: { message?: string } };
      if (j.result) return { signature: j.result };
      last = j.error?.message ?? `HTTP ${r.status}`;
      if (j.error) break; // the chain refused it (simulation): another node says the same
    } catch (e) { last = (e as Error).message; }
  }
  throw Object.assign(new Error(`Solana refused the transaction: ${last.slice(0, 160)}`), { status: 400, expose: true });
}

export async function POST(req: Request) {
  if (!rateLimit(`relay:${callerIp(req)}`, 90, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  let b: Record<string, unknown>;
  try {
    b = (await readJsonCapped(req, 65_536)) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "bad body" }, { status: 400 });
  }
  if (!b || typeof b !== "object" || Array.isArray(b)) return NextResponse.json({ error: "bad body" }, { status: 400 });
  const h = { headers: { "cache-control": "no-store" } };
  try {
    switch (b.op) {
      case "chains": return NextResponse.json({ chains: await relayPadChains() }, h);
      case "buy": return NextResponse.json({ quote: await quoteRelayBuy(b) }, h);
      case "bridge": return NextResponse.json({ quote: await quoteRelayBridge(b) }, h);
      // The sign-in session (if any) proves the sender: the fee wallet then bridges free to any address (lib/bridge/feeWaiver.ts).
      case "transfer": return NextResponse.json({ quote: await quoteRelayTransfer(b, await sessionFrom(req)) }, h);
      case "status": return NextResponse.json(await relayStatus(b.requestId), h);
      // Multi-wallet bridge: up to 100 checked quotes / statuses in ONE request (one rate-limit token), and the
      // broadcast of a Solana deposit a bundle key signed in the browser (the same checked route, signed locally).
      // Each extra item counts against the per-IP budget (1 request x 100 items was 100 keyless Relay calls for 1 token).
      case "transfers": if (!spend(req, Array.isArray(b.items) ? b.items.length : 1)) return NextResponse.json({ error: "Too many requests." }, { status: 429 }); return NextResponse.json({ results: await quoteRelayTransfers(b, await sessionFrom(req)) }, h);
      case "statuses": return NextResponse.json({ results: await relayStatuses(b.requestIds) }, h);
      case "sol-send": return NextResponse.json(await solSendSigned(b.tx), h);
      case "fee-balances": return NextResponse.json(await relayFeeBalances(b), h);
      case "claim-fees": return NextResponse.json(await relayClaimFees(b), h);
      case "claim-submit": return NextResponse.json(await relaySubmitClaim(b), h);
      default: return NextResponse.json({ error: "unknown op" }, { status: 400 });
    }
  } catch (e) {
    const err = e as Error & { status?: number; expose?: boolean; fallback?: boolean; requote?: boolean };
    if (err?.expose) return NextResponse.json({ error: err.message, fallback: !!err.fallback, requote: !!err.requote }, { status: err.status ?? 400 });
    return apiFail("relay", e, { error: "Relay quote failed." });
  }
}
