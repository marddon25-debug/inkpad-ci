// What a bridge transfer's state IS, from the source receipt and the provider's status answer -
// and the links that let the user check it themselves. PURE (no React, no wallet, no network) so
// the node test pins every case, and the card, the history and the watcher read one set of rules.
//
// The failure modes this exists for (user report 2026-10-28: "it shows that it's making the tx
// but it's not working"):
//   - the source tx reverts after the wallet signs   -> "failed", with its hash + explorer link
//   - the source tx is dropped / never mined         -> "stuck" after SOURCE_STUCK_MS, still watched
//   - the source tx was replaced/cancelled in the wallet -> "failed" (cancelled)
//   - the source lands but the provider never fills  -> "stuck" after DELIVERY_STUCK_MS, provider link
//   - the provider says failed / refunded            -> "failed" / "refunded", with its reason
//   - the provider status endpoint never answers     -> stays "delivering", then "stuck"; never "done"
import { assetChainById } from "@/lib/assets";
import { fmtAmount, fmtDuration } from "@/lib/format";

export type BridgeState = "confirming" | "delivering" | "done" | "failed" | "refunded" | "stuck";

/** A source tx not mined after this is reported stuck (it may be dropped; the user can check). */
export const SOURCE_STUCK_MS = 10 * 60_000;
/** A delivery not finished after this is reported stuck (still watched; provider link shown). */
export const DELIVERY_STUCK_MS = 45 * 60_000;

const RELAY_SOLANA = 792703809;
const LIFI_SOLANA = 1151111081099710;

/** A source/destination tx's explorer page, or undefined when the chain has no known explorer. */
export function explorerTxUrl(chainId: number | undefined, hash: string | undefined): string | undefined {
  if (!chainId || !hash) return undefined;
  if (chainId === RELAY_SOLANA || chainId === LIFI_SOLANA) return `https://solscan.io/tx/${hash}`;
  const ex = assetChainById(chainId)?.explorer?.replace(/\/+$/, "");
  return ex ? `${ex}/tx/${hash}` : undefined;
}

/** The provider's own public status page for a transfer. */
export function providerStatusUrl(engine: "relay" | "lifi", ref: string): string {
  return engine === "relay" ? `https://relay.link/transaction/${ref}` : `https://scan.li.fi/tx/${ref}`;
}

export interface Delivery { state: BridgeState; note?: string; outTx?: string }

// ── speed (user rule 2026-11-02: "for the bridges, always go for the fast ones") ──
/** Bridges whose payout is done by an off-chain service and can lag well past the quoted ETA:
 *  measured 2026-11-02, a 467 USDT BSC -> Arc transfer via Layerswap sat at "transfer pending" for
 *  15+ min while Across quoted ~1 s for the same pair. Avoided when any other route exists. */
export const SLOW_TOOLS: ReadonlySet<string> = new Set(["layerswap"]);
/** A quoted ETA past this is "slow" (warned before signing). */
export const SLOW_ETA_S = 10 * 60;
export const isSlowRoute = (tool: string | undefined, etaS?: number): boolean =>
  SLOW_TOOLS.has(String(tool ?? "").toLowerCase()) || (Number(etaS) > SLOW_ETA_S);

/** "Stuck" for a delivery: past 4x the bridge's own ETA (at least 15 min); 45 min when unknown. */
export function deliveryStuckAfterMs(etaS?: number, tool?: string): number {
  if (SLOW_TOOLS.has(String(tool ?? "").toLowerCase())) return 15 * 60_000;
  return Number(etaS) > 0 ? Math.max(15 * 60_000, Number(etaS) * 4_000) : DELIVERY_STUCK_MS;
}

/** What to do when a delivery is past due - plain, and naming who holds the funds. */
export function stuckAdvice(tool?: string): string {
  const t = /^relay/i.test(tool ?? "") ? "Relay" : tool ? tool.replace(/^\w/, (c) => c.toUpperCase()) : "The bridge";
  const help = t === "Relay" ? "Relay's support (support.relay.link)" : "LI.FI support (help.li.fi)";
  return `Over ${t === "The bridge" ? "the bridge's" : `${t}'s`} usual time. Your funds are with ${t}: it either pays out or refunds - nothing is lost. Check the status links; if it is still pending after an hour, contact ${help} with the source transaction hash.`;
}

/** LI.FI's substatus codes in plain words (its own messages are developer-facing). */
const LIFI_SUBSTATUS: Record<string, string> = {
  WAIT_SOURCE_CONFIRMATIONS: "Waiting for the source chain to confirm the deposit.",
  WAIT_DESTINATION_TRANSACTION: "Deposit received. Waiting for the bridge to pay out on the destination chain.",
  BRIDGE_NOT_AVAILABLE: "The bridge is temporarily unavailable; the payout resumes when it is back.",
  CHAIN_NOT_AVAILABLE: "The destination chain is not reachable right now; the payout resumes when it is.",
  REFUND_IN_PROGRESS: "The bridge is refunding you on the source chain.",
  UNKNOWN_ERROR: "The bridge reported an unknown error. Check its status page.",
  COMPLETED: "Delivered.",
  PARTIAL: "Delivered, but as a different token than asked (the route's fallback).",
  REFUNDED: "Refunded on the source chain.",
};
export const lifiSubstatusText = (sub?: string, fallback?: string): string | undefined =>
  LIFI_SUBSTATUS[String(sub ?? "").toUpperCase()] ?? (fallback ? fallback.slice(0, 160) : undefined);

const STABLE = /^(USDC(\.E)?|USDT0?|USD₮0|DAI|USDG|PYUSD|FDUSD|USDE|USDS)$/i;
/** A sent amount for people: stablecoins to the cent (floored), everything else by fmtAmount's
 *  rules. "467.197242077070597615" -> "467.19". A string that isn't a number is returned as is. */
export function fmtBridgeAmount(v: string | number, symbol?: string): string {
  const n = typeof v === "number" ? v : Number(String(v).replace(/,/g, ""));
  if (!Number.isFinite(n)) return String(v);
  if (symbol && STABLE.test(symbol) && n >= 0.01) return (Math.floor(n * 100 + 1e-9) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return fmtAmount(n);
}
/** A route's usual time, for "via X · usually ~Y". */
export const fmtEta = (etaS?: number): string => (Number(etaS) > 0 ? `~${fmtDuration(Number(etaS))}` : "");

/**
 * LI.FI GET /status -> our state. LI.FI: status NOT_FOUND | INVALID | PENDING | DONE | FAILED, with
 * substatus on DONE: COMPLETED (the asked-for token arrived) | PARTIAL (a different token arrived)
 * | REFUNDED (sent back on the source chain). NOT_FOUND right after sending is normal (indexing).
 */
export function lifiDelivery(j: { status?: string; substatus?: string; substatusMessage?: string; receiving?: { txHash?: string } } | null | undefined): Delivery {
  const st = String(j?.status ?? "").toUpperCase();
  const sub = String(j?.substatus ?? "").toUpperCase();
  const msg = lifiSubstatusText(j?.substatus, j?.substatusMessage ? String(j.substatusMessage) : undefined);
  const outTx = j?.receiving?.txHash || undefined;
  if (st === "DONE") {
    if (sub === "REFUNDED") return { state: "refunded", note: msg ?? "The bridge refunded you on the source chain.", outTx };
    if (sub === "PARTIAL") return { state: "done", note: msg ?? "Delivered, but as a different token than asked (the route's fallback).", outTx };
    return { state: "done", outTx };
  }
  if (st === "FAILED") return { state: "failed", note: msg ?? "The bridge reported the transfer as failed.", outTx };
  if (st === "INVALID") return { state: "failed", note: msg ?? "LI.FI doesn't recognise this transaction as a bridge transfer." };
  return { state: "delivering", note: msg };
}

/** Relay /intents/status -> our state. Relay: waiting | pending | submitted | delayed | success | failure | refund. */
export function relayDelivery(j: { status?: string; outTx?: string; details?: string } | null | undefined): Delivery {
  const st = String(j?.status ?? "").toLowerCase();
  const note = j?.details ? String(j.details).slice(0, 160) : undefined;
  if (st === "success") return { state: "done", outTx: j?.outTx };
  if (st === "refund") return { state: "refunded", note: note ?? "Relay couldn't fill it and refunded you on the source chain.", outTx: j?.outTx };
  if (st === "failure") return { state: "failed", note: note ?? "Relay reported the transfer as failed.", outTx: j?.outTx };
  return { state: "delivering", note: st === "delayed" ? "Relay reports a delay." : note };
}

/** Whether a still-open transfer has been open too long for its phase. */
export function isStuck(state: BridgeState, since: number, now = Date.now(), etaS?: number, tool?: string): boolean {
  if (state === "confirming") return now - since > SOURCE_STUCK_MS;
  if (state === "delivering") return now - since > deliveryStuckAfterMs(etaS, tool);
  return false;
}

/** Final states are never polled again. */
export const isFinal = (s: BridgeState | undefined): boolean => s === "done" || s === "failed" || s === "refunded";

/** The short label the card and the history show for a state. */
export const STATE_LABEL: Record<BridgeState, string> = {
  confirming: "Confirming", delivering: "Delivering", done: "Delivered", failed: "Failed", refunded: "Refunded", stuck: "Stuck",
};
