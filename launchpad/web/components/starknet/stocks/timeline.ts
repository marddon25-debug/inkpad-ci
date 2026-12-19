// The S- order status timeline in plain words: every order state of launchpad/docs/STOCK_ROUTE_B_DESIGN.md §11.3, for
// buys and sells, with what the user can do in each (§7: refunds, returns, rescue). Pure: tested in
// scripts/starknet-stocks-b-ui.test.mjs.
// Owner rule: a trade or a balance change appears only after its success receipt. "Sent" and "relaying" are statuses
// in this timeline, never rows: `showResult` is true only for delivered / refunded / returned WITH the receipt.
import { ACTION_LAYERSWAP, ACTION_PAY_TO_EVM, ROW_STATES, type RouteBState } from "@/lib/starknet/stockRouteB";

export type Side = "buy" | "sell";
/** §11.3 has two states the server's types don't carry yet ("quoted" before confirm, "surplus_sent" as a side note). */
export type OrderState = RouteBState | "quoted" | "surplus_sent";

export const BUY_STATES = ["quoted", "confirmed", "submitted", "ls_pending", "funded", "bought", "relaying", "delivered", "ls_failed", "ls_refunded",
  "expired", "refunding", "refund_relaying", "refunded", "rescue_requested", "rescue_ready", "rescue_ls", "rescued", "abandoned"] as const;
export const SELL_STATES = ["quoted", "confirmed", "submitted", "burned", "released", "sold", "ls_pending", "delivered", "held", "returning", "returned",
  "ls_failed", "home_refunded", "flushing", "refunded", "surplus_sent", "rescue_requested", "rescue_ready", "rescue_ls", "rescued"] as const;

/** The happy path, in order. */
export const BUY_PATH: readonly OrderState[] = ["confirmed", "submitted", "ls_pending", "funded", "bought", "relaying", "delivered"];
export const SELL_PATH: readonly OrderState[] = ["confirmed", "submitted", "burned", "released", "sold", "ls_pending", "delivered"];
/** The other ways an order can end (§7), each in order. */
const BRANCHES: Record<Side, readonly (readonly OrderState[])[]> = {
  buy: [["ls_failed", "ls_refunded"], ["expired", "refunding", "refund_relaying", "refunded"], ["rescue_requested", "rescue_ready", "rescued"], ["abandoned"]],
  sell: [["returning", "returned"], ["ls_failed", "home_refunded", "flushing", "refunded"], ["rescue_requested", "rescue_ready", "rescued"], ["abandoned"]],
};
/** A Layerswap rescue (action 2) goes on past rescue_ready: rescue_ls (the box's USDG is in the user's own Layerswap
 *  swap), then rescued (USDC delivered) or refunded (Layerswap refunded to the home box, sent on as S-USDG). Drawn only
 *  for an order that reached rescue_ls. */
const LS_RESCUE_BRANCH: readonly OrderState[] = ["rescue_requested", "rescue_ready", "rescue_ls"];

export type Tone = "progress" | "done" | "wait" | "refund" | "rescue" | "ended";
/** What the user can do now. `rescue` = the Starknet rescue (§5.7) is open to them; `none` = nothing needed. */
export type ActionKind = "none" | "wait" | "rescue" | "check";
export interface StateInfo { title: string; detail: string; tone: Tone; final: boolean; action: { kind: ActionKind; text: string } }

const NONE = (text = "Nothing to do.") => ({ kind: "none" as const, text });
const WAIT = (text: string) => ({ kind: "wait" as const, text });
const RESCUE = "If it stalls, you can rescue it yourself from Starknet with one signature, free: after the 30-minute deadline, or sooner if deliveries to Starknet stall. It runs after a safety delay: 12 hours when it pays an EVM address, 2 hours through Layerswap.";

const COMMON: Partial<Record<OrderState, StateInfo>> = {
  quoted: { title: "Quote ready", detail: "Nothing is sent until you sign in your wallet.", tone: "progress", final: false, action: NONE() },
  confirmed: { title: "Waiting for your signature", detail: "Check the amounts in your wallet and sign once.", tone: "progress", final: false, action: WAIT("Sign in your wallet, or close it to cancel: nothing moves without your signature.") },
  submitted: { title: "Sent from your wallet", detail: "Waiting for Starknet to confirm your transaction.", tone: "progress", final: false, action: WAIT("Keep going: this takes a second or two.") },
  rescue_requested: { title: "Rescue requested", detail: "Your rescue request reached the stock chain. The order is paused (no fill, no refund) until the rescue runs after its safety delay (the time is shown below), or the guardian vetoes it and the order carries on.", tone: "rescue", final: false, action: WAIT("Wait for the safety delay to end. STARKPad completes the rescue for you once it's ready.") },
  rescue_ready: { title: "Rescue ready", detail: "The safety delay is over: the rescue can run now, and it pays only the EVM address you named.", tone: "rescue", final: false, action: WAIT("STARKPad completes the rescue for you once it's ready: you need no ETH on the stock chain.") },
  rescue_ls: { title: "Rescue with Layerswap", detail: "The rescue put your buy box's USDG into your own Layerswap swap. Layerswap sends it to your Starknet wallet as USDC; if Layerswap refunds it instead, the refund goes to your home box on the stock chain and STARKPad sends it on to you as S-USDG.", tone: "rescue", final: false, action: WAIT("Nothing to do while Layerswap works. If it stays stuck, contact Layerswap support with the swap id and the transaction below.") },
  rescued: { title: "Rescued", detail: "Your funds were paid to the EVM address your rescue named.", tone: "done", final: true, action: NONE() },
  abandoned: { title: "Not started", detail: "The order was never signed. Nothing moved.", tone: "ended", final: true, action: NONE() },
};

const BUY: Partial<Record<OrderState, StateInfo>> = {
  ls_pending: { title: "Moving your USDC", detail: "Layerswap is taking your USDC from Starknet to the stock chain (about 14 s).", tone: "progress", final: false, action: WAIT("No action needed.") },
  funded: { title: "Buying the stock", detail: "Your dollars arrived on the stock chain. Buying the real stock token now.", tone: "progress", final: false, action: WAIT("No action needed.") },
  bought: { title: "Stock bought and locked", detail: "The real stock token is bought and locked on the stock chain.", tone: "progress", final: false, action: WAIT("No action needed.") },
  relaying: { title: "On its way to Starknet", detail: "Hyperlane validators are signing the transfer; your S- tokens are minted on Starknet next.", tone: "progress", final: false, action: WAIT("No action needed.") },
  delivered: { title: "Delivered", detail: "Your S- tokens are in your Starknet wallet.", tone: "done", final: true, action: NONE() },
  ls_failed: { title: "Layerswap could not finish", detail: "Layerswap refunds your USDC to this Starknet wallet on its own (minus its network fee).", tone: "refund", final: false, action: WAIT("Nothing to do: the refund comes back to this wallet.") },
  ls_refunded: { title: "USDC refunded", detail: "Layerswap refunded your USDC to this Starknet wallet.", tone: "refund", final: true, action: NONE() },
  expired: { title: "Not bought in time", detail: "The stock wasn't bought within 30 minutes, so your dollars go back to you as S-USDG on Starknet.", tone: "refund", final: false, action: { kind: "rescue", text: `STARKPad sends this refund for you. If it doesn't within 24 hours of the deadline, anyone can start it. ${RESCUE}` } },
  refunding: { title: "Refunding", detail: "Your dollars are being sent back to you as S-USDG.", tone: "refund", final: false, action: { kind: "rescue", text: `No action needed. ${RESCUE}` } },
  refund_relaying: { title: "Refund on its way to Starknet", detail: "Hyperlane validators are signing your refund; S-USDG lands in this wallet next.", tone: "refund", final: false, action: WAIT("No action needed.") },
  refunded: { title: "Refunded", detail: "Your dollars are back in this Starknet wallet as S-USDG. You can sell S-USDG for USDC here.", tone: "refund", final: true, action: NONE() },
};

const SELL: Partial<Record<OrderState, StateInfo>> = {
  burned: { title: "Sent to the stock chain", detail: "Your S- tokens left your wallet; Hyperlane validators are signing the release (about 10 s).", tone: "progress", final: false, action: WAIT("No action needed.") },
  held: { title: "Waiting for release room", detail: "Sales release at most a set amount each hour (part of it is kept for sales made here), or a safety pause is on. Your stock waits safely and nothing is lost.", tone: "wait", final: false, action: WAIT("It goes through on its own when there is room.") },
  released: { title: "Selling the stock", detail: "The real stock token is released on the stock chain. Selling it for dollars now.", tone: "progress", final: false, action: WAIT("No action needed.") },
  sold: { title: "Stock sold", detail: "Sold on the stock chain. Handing the dollars to Layerswap for Starknet.", tone: "progress", final: false, action: WAIT("No action needed.") },
  ls_pending: { title: "Sending your USDC", detail: "Layerswap is sending USDC to your Starknet wallet (about 15 s).", tone: "progress", final: false, action: WAIT("No action needed.") },
  delivered: { title: "Delivered", detail: "Your USDC is in your Starknet wallet.", tone: "done", final: true, action: NONE() },
  returning: { title: "Not sold in time: returning", detail: "The stock wasn't sold within 30 minutes, so your S- tokens come back to you, free.", tone: "refund", final: false, action: { kind: "rescue", text: `No action needed. ${RESCUE}` } },
  returned: { title: "Returned", detail: "Your S- tokens are back in this Starknet wallet.", tone: "refund", final: true, action: NONE() },
  ls_failed: { title: "Layerswap could not pay out", detail: "Layerswap refunds the dollars to your own refund box on the stock chain; from there they come back to you as S-USDG.", tone: "refund", final: false, action: WAIT("Nothing to do: the refund comes back to this wallet.") },
  home_refunded: { title: "Refund received on the stock chain", detail: "Layerswap's refund is in your own refund box. Sending it to you as S-USDG.", tone: "refund", final: false, action: WAIT("No action needed: STARKPad sends it on, and it can only pay you. If it hasn't after 24 hours on public notice, anyone can.") },
  flushing: { title: "Refund on its way to Starknet", detail: "Hyperlane validators are signing your refund; S-USDG lands in this wallet next.", tone: "refund", final: false, action: WAIT("No action needed.") },
  refunded: { title: "Refunded", detail: "Your dollars are back in this Starknet wallet as S-USDG. You can sell S-USDG for USDC here.", tone: "refund", final: true, action: NONE() },
  surplus_sent: { title: "Extra sent to you", detail: "The sale filled better than the minimum; the extra was sent to you as S-USDG.", tone: "done", final: false, action: NONE() },
};

const UNKNOWN: StateInfo = { title: "-", detail: "-", tone: "progress", final: false, action: { kind: "check", text: "-" } };

/** Where the rescue's money goes, by its action (RhStockRoute: 1 = pay a Robinhood Chain address, 2 = Layerswap to the
 *  user's Starknet wallet). "Rescue ready" says it per action; with no action on record it names no destination. */
export const RESCUE_READY_DETAIL = {
  pay: "The safety delay is over: the rescue can run now, and it pays only the EVM address you named.",
  layerswap: "The safety delay is over: the rescue can run now. It sends your USDG to your Starknet wallet through Layerswap, as USDC.",
  unknown: "The safety delay is over: the rescue can run now, as your request set it.",
} as const;
/** A rescue that ended through Layerswap (rescue_ls, then rescued): what happened is in the order's note. */
export const RESCUED_LS_DETAIL = "The rescue sent your buy box's USDG into your own Layerswap swap, which pays your Starknet wallet in USDC. The note below says how it ended.";

/** The order's rescue action for the words above: 2 once a Layerswap rescue ran (its record outlives the request),
 *  else the pending request's action; null = none on record. */
export const rescueActionOf = (o: { rescue?: { action: number | null } | null; lsRescue?: unknown }): number | null =>
  o.lsRescue ? ACTION_LAYERSWAP : (o.rescue?.action ?? null);

/** Plain words, tone and the user's action for one state of one side. Unknown state = "-". `rescueAction` (the
 *  order's rescueActionOf) words rescue_ready and rescued; left out, they read as the pay rescue. */
export function stateInfo(side: Side, state: string, rescueAction: number | null = ACTION_PAY_TO_EVM): StateInfo {
  const s = state as OrderState;
  const i = (side === "buy" ? BUY[s] : SELL[s]) ?? COMMON[s] ?? UNKNOWN;
  if (s === "rescue_ready") {
    const detail = rescueAction === ACTION_LAYERSWAP ? RESCUE_READY_DETAIL.layerswap : rescueAction === ACTION_PAY_TO_EVM ? RESCUE_READY_DETAIL.pay : RESCUE_READY_DETAIL.unknown;
    return { ...i, detail };
  }
  if (s === "rescued" && rescueAction === ACTION_LAYERSWAP) return { ...i, detail: RESCUED_LS_DETAIL };
  return i;
}

export type RowStatus = "done" | "now" | "todo";
export interface TimelineRow { state: OrderState; title: string; status: RowStatus; at?: number; tx?: string; chain?: string }
export interface OrderLike { side: Side; state: string; history?: { state: string; at?: number; tx?: string; chain?: string }[]; receipts?: Partial<Record<string, string>>; receipt?: string | null; showRow?: boolean }

/** The rows to draw: the happy path while on it; once the order turns (refund, return, rescue), the steps it reached
 *  and then that branch. Sells that wait for release room show "held" between "burned" and "released". */
export function timelineRows(o: OrderLike): TimelineRow[] {
  const path = o.side === "buy" ? BUY_PATH : SELL_PATH;
  const hist = new Map((o.history ?? []).map((h) => [h.state, h]));
  const cur = o.state as OrderState;
  const row = (s: OrderState, status: RowStatus): TimelineRow => {
    const h = hist.get(s);
    return { state: s, title: stateInfo(o.side, s).title, status, ...(h?.at ? { at: h.at } : {}), ...(h?.tx ? { tx: h.tx } : {}), ...(h?.chain ? { chain: h.chain } : {}) };
  };
  let steps: OrderState[] = [...path];
  if (o.side === "sell" && (cur === "held" || hist.has("held"))) steps.splice(steps.indexOf("released"), 0, "held");
  // a Layerswap rescue: its own leg, ending rescued or (Layerswap refunded) refunded
  const viaLs = cur === "rescue_ls" || hist.has("rescue_ls");
  const branch = viaLs ? [...LS_RESCUE_BRANCH, cur === "refunded" ? "refunded" : "rescued"] as OrderState[] : BRANCHES[o.side].find((b) => b.includes(cur));
  if (branch) {
    // the happy-path steps the order really reached (by its history), then the branch
    const reached = steps.filter((s) => hist.has(s) && s !== "delivered");
    steps = [...reached, ...branch];
  }
  if (cur === "quoted") return [row("quoted", "now"), ...steps.map((s) => row(s, "todo"))];
  const at = steps.indexOf(cur);
  // a side state (surplus_sent) or one this page doesn't know: the path as far as the history goes, then the state
  if (at < 0) return steps.map((s) => row(s, hist.has(s) ? "done" : "todo")).concat(cur ? [row(cur, stateInfo(o.side, cur).tone === "done" ? "done" : "now")] : []);
  const fin = stateInfo(o.side, cur).final;
  return steps.map((s, i) => row(s, i < at || (i === at && fin) ? "done" : i === at ? "now" : "todo"));
}

/** Owner 2026-12-15: "fewer steps ... we don't need to show them what's in the backend". An order on its normal path
 *  is drawn as three plain steps and a result; a refund, return or rescue keeps the full rows (the user may have to act). */
export const SIMPLE_STEPS: Record<Side, readonly { title: string; detail: string; states: readonly OrderState[] }[]> = {
  buy: [
    { title: "Order sent", detail: "Sign once in your wallet.", states: ["confirmed"] },
    { title: "Buying the stock", detail: "Your order is being filled. No action needed.", states: ["submitted", "ls_pending", "funded"] },
    { title: "Delivering to your wallet", detail: "The stock is bought. It lands in your wallet next.", states: ["bought", "relaying"] },
    { title: "Done", detail: "Your S- tokens are in your wallet.", states: ["delivered"] },
  ],
  sell: [
    { title: "Order sent", detail: "Sign once in your wallet.", states: ["confirmed"] },
    { title: "Selling the stock", detail: "Your sale is being filled. No action needed.", states: ["submitted", "burned", "held", "released"] },
    { title: "Sending your USDC", detail: "The stock is sold. Your USDC lands in your wallet next.", states: ["sold", "ls_pending"] },
    { title: "Done", detail: "Your USDC is in your wallet.", states: ["delivered"] },
  ],
};
const simpleAt = (side: Side, state: string) => SIMPLE_STEPS[side].findIndex((g) => g.states.includes(state as OrderState));
/** The plain rows, or null when the order left its normal path (the full rows are drawn then). */
export function simpleRows(o: OrderLike): TimelineRow[] | null {
  const steps = SIMPLE_STEPS[o.side], at = simpleAt(o.side, o.state);
  if (at < 0) return null;
  const hist = new Map((o.history ?? []).map((h) => [h.state, h]));
  if ([...hist.keys()].some((s) => simpleAt(o.side, s) < 0)) return null; // it turned at some point: show everything
  const fin = at === steps.length - 1;
  return steps.map((g, i) => {
    const status: RowStatus = i < at || (i === at && fin) ? "done" : i === at ? "now" : "todo";
    // a finished step shows when the next one began (the result: when it landed)
    const next = fin && i === at ? g.states : steps[i + 1]?.states ?? [];
    const ats = status === "done" ? next.map((s) => hist.get(s)?.at ?? 0).filter((x) => x > 0) : [];
    return { state: g.states[0], title: g.title, status, ...(ats.length ? { at: Math.min(...ats) } : {}) };
  });
}
/** The plain words for the box under the rows; null off the normal path. */
export function simpleInfo(side: Side, state: string): { title: string; detail: string } | null {
  const g = SIMPLE_STEPS[side][simpleAt(side, state)];
  return g ? { title: g.title, detail: g.detail } : null;
}

/** The owner rule: the result ("you got ...") and any balance change show only for a final row state with its
 *  success receipt; every other state is a status. */
export function showResult(o: OrderLike): boolean {
  if (!ROW_STATES.has(o.state as RouteBState)) return false;
  const receipt = o.receipt ?? o.receipts?.[o.state];
  return !!receipt && o.showRow !== false;
}

/** Expected time for an order, signed to delivered, plus any wait for release room. 2026-12-19: the old 27 s / 29 s
 *  were the sum of p50 legs and never held live: the last delivered orders (Dec 15-19) took 57-73 s for a buy (one 211 s
 *  while prices were throttled) and 35-46 s for a sale (one 118 s). Page shows "~1 min" and "~45 s". */
export const ETA_S: Record<Side, number> = { buy: 60, sell: 45 };
export function etaSeconds(side: Side, waitS = 0): number {
  return ETA_S[side] + (Number.isFinite(waitS) && waitS > 0 ? Math.ceil(waitS) : 0);
}
