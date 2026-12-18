// "Pending transfers": every unfinished bridge transfer of a wallet, from the providers' OWN records
// (not only this browser's history), so a transfer sent from another device, a closed tab or a
// bulk run still shows up with its state and links. PURE: maps LI.FI's per-wallet transfer list
// (/v1/analytics/transfers) and Relay's (/requests/v2?user=) into one shape; the server fetches,
// the panel renders, the node test pins the mapping.
//
// Why (2026-11-02, user: "some tokens are stuck from bsc to arc"): a 467 USDT BSC -> Arc transfer
// routed by LI.FI through Layerswap sat at "ls_transfer_pending" - deposit received, payout to Arc
// not yet sent - and the page had no way to show it unless the same tab had sent it.
import { deliveryStuckAfterMs, explorerTxUrl, fmtBridgeAmount, lifiSubstatusText, providerStatusUrl, stuckAdvice, type BridgeState } from "@/lib/bridge/txStatus";

export interface PendingTransfer {
  /** Stable key: the provider and its own id. */
  id: string;
  provider: "lifi" | "relay";
  /** The bridge that carries it (LI.FI's tool: across, layerswap, mayan…; "relay" for Relay). */
  tool: string;
  state: BridgeState;
  /** Plain status text from the provider, when it gave one. */
  note?: string;
  fromChainId: number; toChainId: number;
  fromSymbol: string; toSymbol: string;
  /** Human amount sent (source token units). */
  amount: string;
  /** Unix seconds the source transaction was seen. */
  at: number;
  srcHash?: string; dstHash?: string;
  /** The provider's status page, the bridge's own explorer when known, and the source tx. */
  links: { label: string; href: string }[];
  /** Relay's request id (its status key). */
  requestId?: string;
}

/** Transfers older than this are not "pending" any more (a final state is long overdue: shown stuck). */
export const PENDING_WINDOW_S = 7 * 86400;
/** A transfer still open after this many seconds is reported stuck (provider + explorer links shown). */
export const PENDING_STUCK_S = 45 * 60;

const human = (raw: unknown, decimals: unknown, symbol?: string): string => {
  try { return fmtBridgeAmount(Number(BigInt(String(raw ?? "0"))) / 10 ** Number(decimals ?? 18), symbol); } catch { return "?"; }
};

/** A bridge's own public explorer, for the tools whose page is keyed by the source tx hash. */
export function bridgeExplorer(tool: string, srcHash: string | undefined): { label: string; href: string } | null {
  if (!srcHash) return null;
  const t = tool.toLowerCase();
  if (t === "layerswap") return { label: "Layerswap", href: `https://layerswap.io/explorer/${srcHash}` };
  if (t === "across" || t === "acrossv4") return { label: "Across", href: `https://app.across.to/transactions` };
  if (t === "mayan" || t.startsWith("mayan")) return { label: "Mayan", href: `https://explorer.mayan.finance/swap/${srcHash}` };
  return null;
}

/** One LI.FI analytics transfer -> a pending item, or null when it is finished (or too old). */
export function fromLifi(t: any, now = Math.floor(Date.now() / 1000)): PendingTransfer | null {
  const st = String(t?.status ?? "").toUpperCase();
  const sub = String(t?.substatus ?? "").toUpperCase();
  const s = t?.sending ?? {}, r = t?.receiving ?? {};
  const at = Number(s.timestamp ?? 0);
  if (!s.txHash || !at || now - at > PENDING_WINDOW_S) return null;
  if (st === "DONE" && sub !== "REFUNDED") return null; // delivered (PARTIAL too: something arrived)
  const tool = String(t?.tool ?? "lifi");
  const late = now - at > Math.min(PENDING_STUCK_S, deliveryStuckAfterMs(undefined, tool) / 1000);
  const state: BridgeState = st === "FAILED" || st === "INVALID" ? "failed" : st === "DONE" ? "refunded" : late ? "stuck" : "delivering";
  // Failed / refunded ones are worth showing only while fresh (the user wants to know where it went).
  if ((state === "failed" || state === "refunded") && now - at > 86400) return null;
  const links = [{ label: "LI.FI status", href: String(t?.lifiExplorerLink || providerStatusUrl("lifi", s.txHash)) }];
  const ext = bridgeExplorer(tool, s.txHash); if (ext) links.push(ext);
  const src = explorerTxUrl(Number(s.chainId), s.txHash); if (src) links.push({ label: "source tx", href: src });
  return {
    id: `lifi:${s.txHash}`, provider: "lifi", tool, state,
    note: state === "stuck" ? stuckAdvice(tool) : lifiSubstatusText(t?.substatus, t?.substatusMessage ? String(t.substatusMessage) : undefined),
    fromChainId: Number(s.chainId), toChainId: Number(r.chainId ?? t?.toChainId ?? 0),
    fromSymbol: String(s.token?.symbol ?? "?"), toSymbol: String(r.token?.symbol ?? s.token?.symbol ?? "?"),
    amount: human(s.amount, s.token?.decimals, s.token?.symbol), at, srcHash: s.txHash, dstHash: r.txHash || undefined, links,
  };
}

/** One Relay request -> a pending item, or null when it is finished (or too old). */
export function fromRelay(q: any, now = Math.floor(Date.now() / 1000)): PendingTransfer | null {
  const st = String(q?.status ?? "").toLowerCase();
  const at = Math.floor(Date.parse(String(q?.createdAt ?? "")) / 1000);
  if (!q?.id || !at || now - at > PENDING_WINDOW_S || st === "success") return null;
  const state: BridgeState = st === "failure" ? "failed" : st === "refund" ? "refunded" : now - at > PENDING_STUCK_S ? "stuck" : "delivering";
  if ((state === "failed" || state === "refunded") && now - at > 86400) return null;
  const m = q?.data?.metadata ?? {};
  const inTx = q?.data?.inTxs?.[0], outTx = q?.data?.outTxs?.[0];
  const fromChainId = Number(m.currencyIn?.currency?.chainId ?? inTx?.chainId ?? 0);
  const links = [{ label: "Relay status", href: providerStatusUrl("relay", q.id) }];
  const src = explorerTxUrl(fromChainId, inTx?.hash); if (src) links.push({ label: "source tx", href: src });
  return {
    id: `relay:${q.id}`, provider: "relay", tool: "relay", state, requestId: q.id,
    note: q?.data?.failReason && q.data.failReason !== "N/A" ? String(q.data.failReason).slice(0, 160) : st === "delayed" ? "Relay reports a delay." : undefined,
    fromChainId, toChainId: Number(m.currencyOut?.currency?.chainId ?? outTx?.chainId ?? 0),
    fromSymbol: String(m.currencyIn?.currency?.symbol ?? "?"), toSymbol: String(m.currencyOut?.currency?.symbol ?? "?"),
    amount: fmtBridgeAmount(String(m.currencyIn?.amountFormatted ?? "?"), m.currencyIn?.currency?.symbol), at, srcHash: inTx?.hash, dstHash: outTx?.hash, links,
  };
}

/** Both providers' lists -> the unfinished ones, newest first, de-duplicated by source tx. */
export function pendingFrom(lifi: unknown[], relay: unknown[], now?: number): PendingTransfer[] {
  const out: PendingTransfer[] = [];
  const seen = new Set<string>();
  for (const x of [...lifi.map((t) => fromLifi(t, now)), ...relay.map((q) => fromRelay(q, now))]) {
    if (!x) continue;
    const k = (x.srcHash ?? x.id).toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k); out.push(x);
  }
  return out.sort((a, b) => b.at - a.at);
}
