// AVNU (Starknet's aggregator) call checks, pure so they are unit-tested. The app never passes
// AVNU's calls to a wallet without this check.
import { sameAddress, type SnCall } from "./encode";

/** AVNU's exchange contract on mainnet (the spender of its approve). */
export const AVNU_EXCHANGE = "0x04270219d365d6b017231b52e92b3fb5d7c8378b05e9abc97724537a80e93b0f";

/** AVNU's two calls must be exactly: approve(exchange, amount) on the sell token, then
 *  multi_route_swap(sell, amount, buy, quoted, min, beneficiary = taker, fee 0, recipient 0, routes...). */
export function verifyAvnu(calls: SnCall[], w: { taker: string; sell: string; buy: string; amount: bigint; feeBps?: number; feeRecipient?: string }): boolean {
  if (calls.length !== 2) return false;
  const [ap, sw] = calls;
  if (!sameAddress(ap.contract_address, w.sell) || ap.entry_point !== "approve" || ap.calldata.length !== 3) return false;
  if (!sameAddress(ap.calldata[0], AVNU_EXCHANGE) || BigInt(ap.calldata[1]) + (BigInt(ap.calldata[2]) << 128n) !== w.amount) return false;
  if (!sameAddress(sw.contract_address, AVNU_EXCHANGE) || sw.entry_point !== "multi_route_swap" || sw.calldata.length < 12) return false;
  const d = sw.calldata;
  if (!sameAddress(d[0], w.sell) || BigInt(d[1]) + (BigInt(d[2]) << 128n) !== w.amount || !sameAddress(d[3], w.buy)) return false;
  // Beneficiary = the user; the integrator fee is exactly STARKPad's (or none), to STARKPad's wallet.
  if (!sameAddress(d[8], w.taker)) return false;
  const bps = BigInt(w.feeBps ?? 0);
  if (BigInt(d[9]) !== bps) return false;
  if (bps === 0n ? BigInt(d[10]) !== 0n : !w.feeRecipient || !sameAddress(d[10], w.feeRecipient)) return false;
  return true;
}

