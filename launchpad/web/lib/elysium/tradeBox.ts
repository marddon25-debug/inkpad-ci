// The Elysium token page's trade box (components/elysium/ElysiumMarket.tsx ElysiumSwap), its pure parts: the amount
// box, the exact amount a percent / Max button means, the HYPE kept back for gas, the pool fee label, and plain-words
// errors for UniElysiumRouter's own reverts and Elysium's send path. No React, no wagmi (scripts/elysium-trade-box.test.mjs).
import { parseUnits } from "viem";
import { explainTradeError } from "@/lib/client/tradeErrors";
import type { ElysiumPool } from "./market";

/** HYPE a buy leaves in the wallet for gas: a wrapped-HYPE pool takes three transactions (wrap, approve, swap) and
 *  Elysium's gas price is ~1 gwei, so a swap costs ~0.0003 HYPE (fork 2026-11-07). */
export const GAS_KEEP_WEI = 2n * 10n ** 15n;

/** The amount box as typed: digits and ONE dot, at most `decimals` places (more would be rounded UP by parseUnits, and a
 *  pasted balance with extra digits then came back 1 wei above the balance and was refused). */
export function cleanAmountInput(raw: string, decimals: number): string {
  let s = raw.replace(/,/g, ".").replace(/[^0-9.]/g, "");
  const dot = s.indexOf(".");
  if (dot >= 0) s = s.slice(0, dot + 1) + s.slice(dot + 1).replace(/\./g, "").slice(0, decimals);
  if (s.startsWith(".")) s = "0" + s;
  return s;
}

/** The typed amount in base units, or 0n when it is empty or not a number. */
export function amountUnits(text: string, decimals: number): bigint {
  if (!text || !(Number(text) > 0)) return 0n;
  try { return parseUnits(cleanAmountInput(text, decimals), decimals); } catch { return 0n; }
}

/** What a percent button spends, from the balance in base units (never through a float). A BUY keeps GAS_KEEP_WEI back
 *  on Max and never spends into it on a smaller percent; a SELL of 100% is the whole balance to the wei. */
export function partOf(balance: bigint, pct: bigint, buy: boolean): bigint {
  if (balance <= 0n || pct <= 0n) return 0n;
  if (!buy) return pct >= 100n ? balance : (balance * pct) / 100n;
  const spendable = balance > GAS_KEEP_WEI ? balance - GAS_KEEP_WEI : 0n;
  const want = pct >= 100n ? spendable : (balance * pct) / 100n;
  return want > spendable ? spendable : want;
}

/** Why the trade can't be sent as typed (null = it can). */
export function amountProblem(amountIn: bigint, balance: bigint | null, buy: boolean, symbol: string): string | null {
  if (amountIn <= 0n || balance === null) return null;
  if (amountIn > balance) return `Not enough ${buy ? "HYPE" : symbol}`;
  if (buy && balance - amountIn < GAS_KEEP_WEI) return "Leave a little HYPE for gas";
  return null;
}

/** The pool's fee as the header shows it. The indexer's raw `fee` is wrong to print as a percent for two kinds of pool:
 *  a dynamic-fee v4 pool reports the flag 0x800000 (printed as "838.86%"), and a hooked pool reporting 0 is charged by
 *  its hook (ELYSPAD: 5%, printed as "0.00%"). */
export function poolFeeLabel(p: Pick<ElysiumPool, "v" | "fee" | "hooks">, hookBps: number | null): string {
  const hooked = p.v === "v4" && !!p.hooks && BigInt(p.hooks) !== 0n;
  if (p.fee >= 0x800000) return hooked ? "dynamic fee set by its hook" : "dynamic fee";
  const lp = p.fee / 10_000;
  if (hooked && p.fee === 0) return hookBps !== null ? `${(hookBps / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}% hook fee` : "fee set by its hook";
  return `fee ${lp.toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;
}

// UniElysiumRouter (V1 and V2 share them): pushapp/elysium/contracts/src/UniElysiumRouter.sol
const ROUTER_ERRORS: Record<string, string> = {
  "0x2c19b8b8": "The price moved past your slippage limit before this landed. Nothing was traded; try again or raise slippage.", // InsufficientOutput(uint256,uint256)
  "0x203d82d8": "This trade waited too long to land and expired. Nothing was traded; try again.", // Expired()
  "0x1f2a2005": "Enter an amount above zero.", // ZeroAmount()
  "0x0bba69fb": "The HYPE sent did not match the trade. Refresh the page and try again.", // BadValue()
  "0xcd4e6167": "The router refused the fee for this trade. Refresh the page and try again.", // FeeTooHigh()
};

function chainText(e: unknown): { text: string; codes: number[] } {
  const parts: string[] = [];
  const codes: number[] = [];
  let cur: unknown = e;
  for (let i = 0; cur && i < 8; i++) {
    const x = cur as { name?: unknown; message?: unknown; shortMessage?: unknown; details?: unknown; data?: unknown; code?: unknown; cause?: unknown };
    for (const v of [x.name, x.shortMessage, x.message, x.details, typeof x.data === "string" ? x.data : JSON.stringify(x.data ?? "")]) if (typeof v === "string") parts.push(v);
    if (typeof x.code === "number") codes.push(x.code);
    cur = x.cause;
  }
  return { text: parts.join(" "), codes };
}

/** A failed Elysium trade in plain words: the router's reverts, a wallet cancel, Elysium being busy (-32005, retryable:
 *  nothing was sent), a receipt that never came, gas; else the shared trade-error words. */
export function explainElysiumTradeError(e: unknown): string {
  const { text, codes } = chainText(e);
  const lc = text.toLowerCase();
  if (/user rejected|user denied|rejected the request|request rejected|denied transaction/i.test(text) || codes.includes(4001)) return "Cancelled in the wallet.";
  for (const [sel, words] of Object.entries(ROUTER_ERRORS)) if (lc.includes(sel)) return words;
  if (codes.includes(-32005) || /retryable|over capacity|at capacity|try again later|relay (is )?busy/i.test(text))
    return "Elysium is busy and did not take this transaction. Nothing was spent; try again in a few seconds.";
  if (/WaitForTransactionReceiptTimeout|timed out while waiting for transaction/i.test(text))
    return "Sent, but not landed after 3 minutes. Check the transaction link and your balance before trying again.";
  if (/insufficient funds/i.test(text)) return "Not enough HYPE for this trade plus its gas. Lower the amount and try again.";
  return explainTradeError(e);
}
