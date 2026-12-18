// STARKPad stocks fast lane: what the STARKPad account may sign for it without its own confirm sheet. The trade box
// shows the user the exact two calls (components/starknet/stocks/fast/view.ts signLines) and, on the click, registers
// them here; the sign policy (lib/starknet/signPolicy.ts reviewCalls) then lets through ONLY a transaction that is
// those two calls and nothing else, byte for byte, from that account, within 10 minutes:
//   [ pay-token.approve(escrow, amount_in) , escrow.open_buy | open_sell (order) ]
// or, for instant mode, within the quote's own life (at most 60 s, never longer than 10 minutes):
//   [ pay-token.approve(escrow, amount_in) , escrow.swap_buy | swap_sell (quote, min_out, [r, s]) ]
// Anything else touching the escrow falls back to the policy's normal review (an unknown contract = the confirm sheet).
// Pure, no imports: safe in the wallet bundle.
export interface FastSignCall { contract_address: string; entry_point: string; calldata: string[] }
export const FAST_SIGN_TTL_MS = 10 * 60_000;
const key = (a: unknown): string => { try { return "0x" + BigInt(a as string).toString(16); } catch { return ""; } };
const norm = (c: FastSignCall) => `${key(c.contract_address)}|${c.entry_point}|${(c.calldata ?? []).map(key).join(",")}`;
const expected: { self: string; sig: string; until: number; label: string }[] = [];

/** Is this pair the fast lane's shape at all? approve(spender, u256 below 2^128) then open_* on that same spender. */
export function fastOrderShape(calls: readonly FastSignCall[]): boolean {
  if (calls.length !== 2) return false;
  const [a, o] = calls;
  if (a.entry_point !== "approve" || a.calldata?.length !== 3 || key(a.calldata[2]) !== "0x0") return false;
  if (o.entry_point !== "open_buy" && o.entry_point !== "open_sell") return false;
  if (o.calldata?.length !== 10 || !key(a.calldata[0]) || key(a.calldata[0]) !== key(o.contract_address)) return false;
  // the approval is exactly the order's amount_in (field 4), and the order's user (field 1) is checked by the caller
  return key(a.calldata[1]) === key(o.calldata[4]) && key(a.calldata[1]) !== "0x0";
}
/** Is this pair an instant swap's shape? approve(spender, exactly quote.amount_in) then swap_* on that same spender, with
 *  the quote's side matching the entry point, a non-zero min_out and a two-felt signature. For a sell the approved token
 *  is the quote's token; for a buy the page registers USDC (checked byte for byte at registration). */
/** Quote calldata positions: MUST equal stockFastAbi.ts QUOTE_IX (this file takes no imports; a test pins the two). */
export const SIGN_QUOTE_IX = { side: 0, user: 1, token: 2, amountIn: 3, expiry: 7, len: 10 } as const;
export function fastSwapShape(calls: readonly FastSignCall[]): boolean {
  if (calls.length !== 2) return false;
  const [a, o] = calls;
  if (a.entry_point !== "approve" || a.calldata?.length !== 3 || key(a.calldata[2]) !== "0x0") return false;
  if (o.entry_point !== "swap_buy" && o.entry_point !== "swap_sell") return false;
  const d = o.calldata ?? [];
  const Q = SIGN_QUOTE_IX, minOut = d[Q.len], sigLen = d[Q.len + 1];
  if (d.length !== Q.len + 4 || !key(a.calldata[0]) || key(a.calldata[0]) !== key(o.contract_address)) return false;
  if (key(d[Q.side]) !== (o.entry_point === "swap_buy" ? "0x1" : "0x2") || key(sigLen) !== "0x2" || key(minOut) === "0x0" || !key(minOut)) return false;
  if (o.entry_point === "swap_sell" && key(a.contract_address) !== key(d[Q.token])) return false;
  return key(a.calldata[1]) === key(d[Q.amountIn]) && key(a.calldata[1]) !== "0x0";
}
/** The page the user just pressed Buy / Sell on says: this account is about to sign exactly these two calls. */
export function expectStockFastOrder(self: string, calls: readonly FastSignCall[], label: string, now: number = Date.now()): boolean {
  if (!key(self) || !fastOrderShape(calls) || key(calls[1].calldata[1]) !== key(self)) return false;
  return remember(self, calls, label, now + FAST_SIGN_TTL_MS, now);
}
/** Instant mode: the same registration for the exact swap pair. It lapses at the quote's own expiry (unix s, which the
 *  calldata carries), so an expired quote is never auto-approved, and never later than FAST_SIGN_TTL_MS. */
export function expectStockFastSwap(self: string, calls: readonly FastSignCall[], label: string, now: number = Date.now()): boolean {
  if (!key(self) || !fastSwapShape(calls) || key(calls[1].calldata[SIGN_QUOTE_IX.user]) !== key(self)) return false;
  let expiryMs: number;
  try { expiryMs = Number(BigInt(calls[1].calldata[SIGN_QUOTE_IX.expiry])) * 1000; } catch { return false; }
  if (!(expiryMs > now)) return false;
  return remember(self, calls, label, Math.min(expiryMs, now + FAST_SIGN_TTL_MS), now);
}
function remember(self: string, calls: readonly FastSignCall[], label: string, until: number, now: number): boolean {
  for (let i = expected.length - 1; i >= 0; i--) if (expected[i].until <= now) expected.splice(i, 1);
  expected.push({ self: key(self), sig: calls.map(norm).join(";"), until, label: label.slice(0, 120) });
  if (expected.length > 16) expected.shift();
  return true;
}
/** For reviewCalls: the registered label when `calls` is exactly a registered order (or instant swap) of `self`, else null. */
export function stockFastExpected(self: string, calls: readonly FastSignCall[], now: number = Date.now()): string | null {
  if (!fastOrderShape(calls) && !fastSwapShape(calls)) return null;
  const sig = calls.map(norm).join(";"), me = key(self);
  return expected.find((e) => e.until > now && e.self === me && e.sig === sig)?.label ?? null;
}
/** Tests: forget every expected order. */
export const clearStockFastExpect = (): void => { expected.length = 0; };
