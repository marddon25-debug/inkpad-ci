// Where the page offers a rescue (design §5.7, STOCK_ROUTE_B_DEPLOY.md §8 item 11) and the plain words around one.
// Pure: tested in scripts/starknet-stocks-b-ui.test.mjs. The server decides whether one is open (GET /rescue answers
// 409 with the reason when it isn't); the page only chooses where to show the form and how loudly.
import { DASH, fmtWei } from "@/lib/format";
import { LS_REFUND_RISK } from "@/lib/starknet/stockRouteB";
import type { LsRescueView } from "@/lib/client/stocksApi";
import { stateInfo, type Side } from "./timeline";

/** "open" = the order needs it now (past its deadline, or a state whose next step is a refund or return): shown up
 *  front. "check" = unfinished and before the deadline with its value still on Robinhood Chain: a quiet "Stuck?" form,
 *  because a rescue opens early only when deliveries to Starknet stall; also a pending request, which a newer one may
 *  replace (to fix the address it pays). "none" = finished, unsigned, unknown, a rescue about to run, or a Layerswap
 *  rescue that already ran (rescue_ls: the box is empty, Layerswap holds the money). */
export type RescueOffer = "open" | "check" | "none";

/** Before the deadline the server opens a rescue only for these (lib/starknet/stockRouteB.ts rescueOpen: valueAtBox or a
 *  pending request; pinned by the test), less "confirmed": nothing the page saw was signed yet. */
export const EARLY_STATES: Record<Side, readonly string[]> = {
  buy: ["submitted", "ls_pending", "funded", "expired", "rescue_requested"],
  sell: ["submitted", "burned", "held", "released", "returning", "rescue_requested"],
};

export function rescueOffer(side: Side, state: string, endS: number | null = null, nowS = Math.floor(Date.now() / 1000)): RescueOffer {
  const i = stateInfo(side, state);
  if (i.title === "-" || i.final || state === "quoted" || state === "rescue_ready" || state === "rescue_ls") return "none";
  if (state === "rescue_requested") return "check";
  if (i.action.kind === "rescue" || (endS !== null && nowS > endS)) return "open";
  return EARLY_STATES[side].includes(state) ? "check" : "none";
}

/** The saved order's last second: a buy's deadline; a sale's deadline or its Layerswap expiry, whichever is first. */
export function orderEndS(side: Side, wire: unknown): number | null {
  const o = (wire ?? {}) as { deadline?: unknown; lsExpiry?: unknown };
  const n = (v: unknown) => { const x = Number(v); return v !== undefined && v !== null && v !== "" && Number.isFinite(x) && x > 0 ? x : null; };
  const d = n(o.deadline), l = side === "sell" ? n(o.lsExpiry) : null;
  return d === null ? null : l !== null && l < d ? l : d;
}

export const WHY_WORDS: Record<"expired" | "lane_dead", string> = {
  expired: "The order passed its deadline without finishing.",
  lane_dead: "Deliveries from the stock chain to Starknet have stalled, so you can rescue before the deadline.",
};
export const PAUSE_WORDS = "Once your request reaches the stock chain, the order is paused: no fill and no refund. It stays paused until the rescue runs, or until the guardian vetoes it and the order carries on.";
export const PENDING_WORDS = "A rescue request is pending for this order, so it is paused: no fill and no refund until the rescue runs or the guardian vetoes it.";
export const REPLACE_WORDS = "A rescue request is already pending for this order. This one replaces it.";
export const FREE_WORDS = "No Hyperlane fee: you pay only Starknet's network fee.";
export const KEEPER_WORDS = "STARKPad completes the rescue for you once it's ready: you need no ETH on the stock chain.";
export const EARLY_WORDS = "Before the deadline a rescue opens only if deliveries from the stock chain to Starknet stall. Check, and the page tells you whether it's open.";

/** The two rescues (design §5.7). A buy box's USDG may also go back to the user's own Starknet wallet through
 *  Layerswap (action 2); a sale's box holds stock, so only the pay rescue covers it. */
export type RescueHow = "pay" | "layerswap";
export const rescueChoices = (side: Side): readonly RescueHow[] => (side === "buy" ? ["pay", "layerswap"] : ["pay"]);
export const HOW_LABEL: Record<RescueHow, string> = { pay: "Pay an EVM address", layerswap: "To my Starknet wallet, through Layerswap" };
/** A rescue's safety delay on Robinhood Chain, by where it pays (RhStockRoute RESCUE_DELAY_EVM / RESCUE_DELAY as the
 *  deploy kit sets them; the exact second comes from the chain: the server's runsAfter, then rescueOf(box).notBefore). */
export const DELAY_WORDS: Record<RescueHow, string> = { pay: "a 12-hour safety delay", layerswap: "a 2-hour safety delay" };
/** The delay in words from the server's seconds (the route's own immutables), or the kit's words when it sent none. */
export function delayWords(how: RescueHow, delayS: number | null | undefined): string {
  if (delayS === null || delayS === undefined || !Number.isFinite(delayS) || delayS <= 0) return DELAY_WORDS[how];
  const h = delayS / 3600;
  return Number.isInteger(h) ? `a ${h}-hour safety delay` : `a ${Math.ceil(delayS / 60)}-minute safety delay`;
}
/** Where the funds go, after "after <delayWords>". */
export const HOW_WORDS: Record<RescueHow, string> = {
  pay: "the funds go to the EVM address you enter. Nobody else can redirect them.",
  layerswap: "your buy box's USDG goes to your Starknet wallet through Layerswap, as USDC. Only your own wallet can receive it.",
};
export const LS_SEND_BY_WORDS = "Send it before this time: the Layerswap swap expires 5 hours after it was made, and the rescue must run before that. Later, check again for a new one.";
export const LS_HELD_WORDS = "Nothing to sign.";
export { LS_REFUND_RISK };

/** "in 42 min" until the send-by second (rounded down: never more time than there is), "passed" after; unknown = "-". */
export function sendByIn(sendByS: number | null, nowS = Math.floor(Date.now() / 1000)): string {
  if (sendByS === null || !Number.isFinite(sendByS) || sendByS <= 0) return DASH;
  const left = sendByS - nowS;
  return left < 0 ? "passed" : `in ${Math.floor(left / 60)} min`;
}

/** A raw 6-dp amount (USDG, USDC) for display, rounded down; unknown or malformed = "-", never 0. */
export const fmt6 = (raw: string | null | undefined, sym: string): string => (typeof raw === "string" && /^\d{1,40}$/.test(raw) ? fmtWei(BigInt(raw), 6, sym) : DASH);

/** A Layerswap rescue's record as the order shows it: unknown = "-", never 0. The amount is USDG (6 dp). */
export function lsRescueView(r: LsRescueView | null): { tx: string; lsId: string; amount: string; swapId: string; support: string | null } | null {
  if (!r) return null;
  return { tx: r.tx ?? DASH, lsId: r.lsId ?? DASH, amount: fmt6(r.amount, "USDG"), swapId: r.swapId ?? DASH, support: r.support };
}

/** "in about 40 min" / "in about 2 h" / "now"; unknown = "-". */
export function runsIn(runsAfterS: number | null, nowS = Math.floor(Date.now() / 1000)): string {
  if (runsAfterS === null || !Number.isFinite(runsAfterS) || runsAfterS <= 0) return "-";
  const left = runsAfterS - nowS;
  if (left <= 0) return "now";
  const min = Math.ceil(left / 60);
  return min < 90 ? `in about ${min} min` : `in about ${Math.round(min / 60)} h`;
}
