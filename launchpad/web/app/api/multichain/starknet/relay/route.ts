import { NextResponse } from "next/server";
import { relayToStarknet, relayerConfigured } from "@/lib/server/multichain/starknetRelay";
import { FAST_ORIGINS } from "@/lib/multichain/starknetRelay";
import { readJsonCapped } from "@/lib/server/apiError";
import { redactUrls } from "@/lib/server/redactUrls";

export const dynamic = "force-dynamic";
export const maxDuration = 180;

/** What lib/server/multichain/starknetRelay.ts throws on purpose (safe to show). */
const RELAY_REFUSALS = ["No fast lane from that chain.", "The Starknet relayer isn't configured.", "Not a UniPad copy or lane: left to Hyperlane.", "That transaction sent nothing to Starknet."];

/** FAST LANE into Starknet (lib/server/multichain/starknetRelay.ts): POST { origin: 5042, tx } right after a move to
 *  Starknet confirms on Arc; answers once the message is delivered (by us, or by Hyperlane if it came first).
 *  Harmless to call for anything: it only relays messages to UniPad copies, and delivery is the chain's check. */
export async function POST(req: Request) {
  const b = (await readJsonCapped(req, 1_024).catch(() => null)) as { origin?: number; tx?: string } | null;
  const origin = Number(b?.origin ?? 5042);
  if (!FAST_ORIGINS[origin] || !/^0x[0-9a-fA-F]{64}$/.test(String(b?.tx))) return NextResponse.json({ error: "origin + tx" }, { status: 400 });
  if (!relayerConfigured()) return NextResponse.json({ error: "relayer off", delivered: false }, { status: 503 });
  try {
    const r = await relayToStarknet(origin, b!.tx as `0x${string}`);
    return NextResponse.json(r, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    // The module's own refusals say what to do; anything else (an RPC / signer failure, which can carry a node URL)
    // is logged redacted and answered generically (audit 2026-12-07 LOW-2).
    const msg = String((e as Error)?.message ?? "");
    if (RELAY_REFUSALS.includes(msg)) return NextResponse.json({ error: msg }, { status: 422 });
    console.error("[multichain] starknet relay failed", redactUrls(msg));
    return NextResponse.json({ error: "Couldn't relay that transaction right now." }, { status: 502 });
  }
}
