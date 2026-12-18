// STARKPad's bridge fee, pure (the server's bridge planners use it; tests import it directly).
//
// One rate (STARKPAD_FEE_BPS through lib/server/starknet/fees.ts feeConfig(), default 100 bps = 1%), a hard cap here
// in code, rounded DOWN, and OFF when the recipient for that chain is unset or malformed: never sent to a bad address.
// Charged ONCE per transfer, on the amount bridged, in the transaction the user signs on the source chain; a chained
// route (bridge then a swap on the destination chain) pays it on the bridge leg only.
import { STARKPAD_FEES } from "@/lib/starknet/feeSchedule";

/** The rate the owner set (bps): the fee schedule's (lib/starknet/feeSchedule.ts: 1% today, 0.3% with
 *  NEXT_PUBLIC_STARKPAD_FEES_V2). */
export const BRIDGE_FEE_BPS = STARKPAD_FEES.bridgeBps;
/** Never more than this, whatever the config says (the schedule's rate: a config can only lower it). */
export const BRIDGE_FEE_CAP_BPS = STARKPAD_FEES.bridgeBps;

/** A Starknet fee recipient: a felt (0x, 1-64 hex digits), non-zero, below 2^251. */
export function starknetRecipientOk(a: unknown): boolean {
  const s = String(a ?? "").trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(s)) return false;
  const n = BigInt(s);
  return n > 0n && n < 1n << 251n;
}

/** An EVM fee recipient: 20 bytes, not the zero address. */
export function evmRecipientOk(a: unknown): boolean {
  const s = String(a ?? "").trim();
  return /^0x[0-9a-fA-F]{40}$/.test(s) && !/^0x0{40}$/i.test(s);
}

/** The rate actually charged: the configured one, capped, 0 when the recipient isn't a valid address. */
export function bridgeFeeBps(configured: unknown, recipientOk: boolean): number {
  if (!recipientOk) return 0;
  const n = Number(configured);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), BRIDGE_FEE_CAP_BPS);
}

/** The fee on `raw` (the amount bridged, raw units), rounded down, never above the capped rate. */
export function bridgeFeeOf(raw: bigint, bps: number): bigint {
  if (raw <= 0n) return 0n;
  const b = Math.min(Math.max(0, Math.floor(Number(bps) || 0)), BRIDGE_FEE_CAP_BPS);
  return (raw * BigInt(b)) / 10_000n;
}

/** The quote's own fee line: "Platform fee (1%)" (shown as "STARKPad fee (1%)"), with the amount in the token sent. */
export function bridgeFeeLine(bps: number, amount: string, symbol: string, usd: number): { label: string; usd: number; kind: "fee"; note: string } {
  return { label: `Platform fee (${bps / 100}%)`, usd, kind: "fee", note: `${amount} ${symbol}, in the transaction you sign` };
}
