// STARKPad stock route B, the BUY funding leg (launchpad/docs/STOCK_ROUTE_B_FUNDS_LEG.md §5, STOCK_ROUTE_B_GO.md).
// Pure code shared by the browser and the server. No contract changes: the buy box still receives USDG.
//
// Two ways the user's Starknet USDC reaches the order's buy box as USDG on Robinhood Chain:
//   "usdc": Layerswap Starknet USDC -> RH USDG (the original path; its calls are unchanged byte for byte).
//   "eth" : ONE Starknet multicall: USDC -> ETH on Ekubo (to the user, at least `wei` ETH or the whole transaction
//           reverts), then Layerswap's own deposit of exactly `wei` ETH, destination RH USDG into the same box.
// Which one is chosen at quote time AND again at confirm from Layerswap's live /limits: USDC when the order fits its
// range, else ETH when it fits that range (with price headroom), else refused with the live maximum.
// Layerswap refunds in the SOURCE token to the refund address (docs.layerswap.io/concepts/swap-lifecycle): on the ETH
// path a Layerswap refund is ETH in the user's Starknet wallet, never USDC. A box refund (after the deadline) is
// S-USDG over Hyperlane, the same on both paths.
import { EKUBO } from "./constants";
import { MAX_BUY_USD6, MIN_ORDER_USD6, buyDepositCalls, type LsAction, type LsSwapView, type SnCall } from "./stockRouteB";

export const SN_ETH = "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7";
export type FundingPath = "usdc" | "eth";
/** Layerswap shows ETH with 8 decimals (`precision` in its token list): the deposit is floored to that grid so the
 *  swap's requested_amount and the signed transfer are the same number. */
export const ETH_LS_STEP = 10n ** 10n;
/** The ETH route's dollar maximum is used only up to 90% of what /limits says (the ETH price moves between reads). */
export const ETH_HEADROOM_BPS = 9_000n;
/** Layerswap's own min_receive room on ETH -> USDG (measured 2026-12-11: slippage 0.025). The order's minIn is
 *  Layerswap's min_receive itself; this is only the sanity bound a browser accepts. */
export const ETH_LS_SLIPPAGE_MAX_BPS = 300n;

export interface UsdLimits { min6: bigint; max6: bigint }
export interface FundingLimits {
  /** Starknet USDC -> RH USDG, in USDC 6 dp; null = unreadable. */
  usdc: UsdLimits | null;
  /** Starknet ETH -> RH USDG: in ETH wei and in USD 6 dp (Layerswap's own *_in_usd); null = unreadable. */
  eth: (UsdLimits & { minWei: bigint; maxWei: bigint }) | null;
}
export type FundingPick = { path: FundingPath; maxUsd6: bigint } | { refuse: string; maxUsd6: bigint };

const usd = (v: bigint) => `$${(Number(v) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
const ethCap = (l: FundingLimits["eth"]) => (l ? (l.max6 * ETH_HEADROOM_BPS) / 10_000n : 0n);

/** The largest buy the funding leg can carry right now (STARKPad's own ceiling included). Shown before the user types. */
export function fundingMaxUsd6(l: FundingLimits, ethOn: boolean): bigint {
  let m = l.usdc?.max6 ?? 0n;
  if (ethOn && ethCap(l.eth) > m) m = ethCap(l.eth);
  return m > MAX_BUY_USD6 ? MAX_BUY_USD6 : m;
}

/** USDC direct when the order fits its range, else the ETH path, else a plain refusal naming the live maximum. */
/** `preferEth`: the day-1 smoke test's switch (STOCK_ROUTE_B_FUNDING_FORCE=eth): ETH whenever it fits, so a $5 order
 *  proves the ETH path while the direct route could still carry it. */
export function pickFunding(amount6: bigint, l: FundingLimits, ethOn: boolean, preferEth = false): FundingPick {
  const maxUsd6 = fundingMaxUsd6(l, ethOn);
  // the ETH leg's floor in dollars, with the same headroom the other way (10% above Layerswap's minimum)
  const ethFits = ethOn && !!l.eth && amount6 <= ethCap(l.eth) && amount6 * 10n >= l.eth.min6 * 11n;
  if (preferEth && ethFits) return { path: "eth", maxUsd6 };
  if (l.usdc && amount6 >= l.usdc.min6 && amount6 <= l.usdc.max6) return { path: "usdc", maxUsd6 };
  if (ethFits) return { path: "eth", maxUsd6 };
  if (!l.usdc && (!ethOn || !l.eth)) return { refuse: "Couldn't read Layerswap's limits: try again shortly.", maxUsd6 };
  if (maxUsd6 < MIN_ORDER_USD6) return { refuse: `Buys are temporarily unavailable: Layerswap carries at most ${usd(maxUsd6)} right now.`, maxUsd6 };
  if (amount6 > maxUsd6) return { refuse: `Buys are temporarily limited to ${usd(maxUsd6)} (Layerswap's limit right now).`, maxUsd6 };
  return { refuse: "Too small for Layerswap right now: try a larger amount.", maxUsd6 };
}

/** The ETH the user deposits to Layerswap: the swap's guaranteed output, floored to Layerswap's 8-decimal grid. */
export const ethDepositWei = (minEthOut: bigint) => (minEthOut / ETH_LS_STEP) * ETH_LS_STEP;
/** wei -> the decimal Layerswap is sent ("0.12345678"). */
export const weiDec8 = (wei: bigint) => {
  const u = wei / ETH_LS_STEP;
  return `${u / 100_000_000n}.${(u % 100_000_000n).toString().padStart(8, "0")}`;
};
/** Layerswap's decimal ETH amount -> wei, or null when it isn't a plain decimal with at most 8 places. */
export function dec8ToWei(v: unknown): bigint | null {
  const m = /^(\d+)(?:\.(\d{1,8}))?$/.exec(String(v ?? ""));
  return m ? (BigInt(m[1]) * 100_000_000n + BigInt((m[2] ?? "").padEnd(8, "0"))) * ETH_LS_STEP : null;
}

const nm = (x: unknown) => (typeof x === "string" ? x : ((x as { name?: string; symbol?: string } | undefined)?.name ?? (x as { symbol?: string } | undefined)?.symbol ?? ""));
const sameSn = (a: unknown, b: string) => { try { return typeof a === "string" && BigInt(a) === BigInt(b); } catch { return false; } };

/** The ETH path's Layerswap swap: Starknet ETH -> RH USDG, paid to the box, refunded (in ETH) to the user's account. */
export function checkEthBuySwap(s: LsSwapView, e: { box: string; snUser: string; wei: bigint }): { problems: string[]; unchecked: string[] } {
  const problems: string[] = [], unchecked: string[] = [];
  if (nm(s.source_network) !== "STARKNET_MAINNET" || nm(s.destination_network) !== "ROBINHOOD_MAINNET") problems.push("networks");
  if (nm(s.source_token) !== "ETH" || nm(s.destination_token) !== "USDG") problems.push("tokens");
  if (typeof s.destination_address !== "string" || s.destination_address.toLowerCase() !== e.box.toLowerCase()) problems.push("destination");
  if (s.refund_address == null) unchecked.push("refund address");
  else if (!sameSn(s.refund_address, e.snUser)) problems.push("refund address");
  const amt = dec8ToWei(s.requested_amount);
  if (amt === null) unchecked.push("amount");
  else if (amt !== e.wei) problems.push("amount");
  return { problems, unchecked };
}

/** Layerswap's own ETH deposit (ETH.transfer + watchdog.watch), pinned exactly as the USDC one is. */
export function ethDepositCalls(a: LsAction, e: { wei: bigint; sequence: bigint; watchdog?: string }): SnCall[] {
  try {
    return buyDepositCalls(a, { usdc: SN_ETH, amount6: e.wei, sequence: e.sequence, ...(e.watchdog ? { watchdog: e.watchdog } : {}) });
  } catch (err) {
    throw new Error((err instanceof Error ? err.message : "Layerswap's deposit is unreadable.").replace("a USDC transfer", "an ETH transfer").replace("USDC", "ETH"));
  }
}

const SWAP_ENTRIES = new Set(["swap", "multihop_swap", "multi_multihop_swap"]);
/** The Starknet USDC -> ETH swap calls in front of the deposit, checked call by call (null = fine):
 *  - the first is USDC.transfer(Ekubo router, exactly the order's USDC): nothing else of the user's leaves;
 *  - every other call is on Ekubo's router: swaps, one clear(USDC) (unspent input back to the caller = the user) and
 *    exactly one clear_minimum_to_recipient(ETH, >= wei, the user): the chain reverts the whole transaction unless at
 *    least `wei` ETH reaches the user, so the deposit after it is always covered by this swap's own output. */
export function ethSwapProblem(calls: readonly SnCall[], e: { usdc: string; amount6: bigint; snUser: string; wei: bigint }): string | null {
  if (calls.length < 3 || calls.length > 4) return "The swap has the wrong number of calls.";
  const [t, ...rest] = calls;
  if (!sameSn(t.contract_address, e.usdc) || t.entry_point !== "transfer" || t.calldata.length !== 3) return "The swap doesn't start with a USDC transfer.";
  if (!sameSn(t.calldata[0], EKUBO.router)) return "The swap pays USDC to an address that isn't Ekubo's router.";
  if (BigInt(t.calldata[1]) + (BigInt(t.calldata[2]) << 128n) !== e.amount6) return "The swap spends a different amount of USDC.";
  let mins = 0, swaps = 0;
  for (const c of rest) {
    if (!sameSn(c.contract_address, EKUBO.router)) return "The swap calls a contract that isn't Ekubo's router.";
    if (SWAP_ENTRIES.has(c.entry_point)) { swaps++; continue; }
    if (c.entry_point === "clear") {
      if (c.calldata.length !== 1 || !sameSn(c.calldata[0], e.usdc)) return "The swap's refund clears another token.";
      continue;
    }
    if (c.entry_point === "clear_minimum_to_recipient") {
      if (c.calldata.length !== 4 || !sameSn(c.calldata[0], SN_ETH)) return "The swap's minimum isn't on ETH.";
      if (BigInt(c.calldata[1]) + (BigInt(c.calldata[2]) << 128n) < e.wei) return "The swap's guaranteed ETH is below the deposit.";
      if (!sameSn(c.calldata[3], e.snUser)) return "The swap pays ETH to another account.";
      mins++;
      continue;
    }
    return `The swap has an unexpected call (${c.entry_point}).`;
  }
  if (swaps !== 1 || mins !== 1) return "The swap's calls aren't one Ekubo swap with one minimum.";
  return null;
}

/** What a funding answer tells the browser (beside the order): the path and, on ETH, the ETH deposited and the number
 *  of swap calls in front of Layerswap's deposit. */
export interface FundingWire { path: FundingPath; wei?: string; swapCalls?: number; maxUsd6?: string }

export const ETH_REFUND_NOTE = "If this buy is refunded, the refund is ETH (minus its network fee) in this Starknet wallet, not USDC.";
export const ETH_PATH_NOTE = "This buy pays through ETH on Starknet, in the same single transaction.";
