"use client";
// Confirming the connected wallet's own Elysium transaction (a swap, an approval, a claim) as fast as the bundle does
// (owner 2026-11-09: "needs to execute trades from my swap instantly, on elyspad and unipad"). The wallet sends through
// ElysPad's relay (the RPC lib/elysium/network.ts gives it), which now hands every tx straight to Elysium's sequencer
// (lands in about a second). The landing is then:
//  - pushed by the relay ~0.5 s after inclusion (lib/client/elysiumLanded.ts, the relay's block scan), or
//  - read from the relay's own receipts (Conduit-first reads) every 1.5 s, for a tx the relay didn't carry.
// It used to be wagmi's receipt poll through this site's /api/elysium/rpc, whose read node could lag minutes behind.
// The receipt itself decides success: the caller shows the trade only when status is "success".
import type { Hex, TransactionReceipt } from "viem";
import { ELYSPAD_VIEW } from "@/lib/bundle/specs/elysium";
import { elysiumClient, waitReceipt } from "@/lib/elysium/bundleClaims";
import { landed, watchLandings } from "@/lib/client/elysiumLanded";

const RELAY_RPC = `${ELYSPAD_VIEW}/rpc`;

/** Open the landing stream before the wallet is asked to send (a fast landing is never missed). */
export const prepareElysiumConfirm = watchLandings;

/** The tx's receipt once it is included (throws NotLandedError after `timeoutMs`). */
export function waitElysiumLanded(hash: Hex, timeoutMs = 180_000): Promise<TransactionReceipt> {
  watchLandings();
  return waitReceipt(elysiumClient(RELAY_RPC), hash, { timeoutMs, pollMs: 1_500, pushed: landed(hash) });
}
