import "server-only";
// A Starknet TWAP slice counts as filled only once its transaction LANDED (the landed-only rule), read by the server from
// the chain: execution SUCCEEDED, sent BY the order's account (an INVOKE from the maker), and the token's Transfer moved
// it to the maker (a buy) or from it (a sell). The amount comes from those events (both Transfer layouts).
import { formatUnits } from "viem";
import { selector, snRpc } from "./rpc";
import { snKey } from "@/lib/starknet/conditions";
import type { SliceCheck } from "@/lib/server/live/sliceReceipt";

type Ev = { from_address: string; keys: string[]; data: string[] };
type Rcpt = { execution_status?: string; finality_status?: string; events?: Ev[] };
type Tx = { sender_address?: string; type?: string };
const TRANSFER = BigInt(selector("Transfer"));

/** Pure: the token amount this receipt moved for `maker` (both layouts: keys [T, from, to] + data [lo, hi], or keys [T]
 *  + data [from, to, lo, hi]). */
export function snSliceFromReceipt(rc: Rcpt | null, tx: Tx | null, maker: string, token: string, side: "buy" | "sell"): { ok: true; raw: bigint } | { ok: false; error: string; retry?: boolean } {
  if (!rc || !tx) return { ok: false, error: "That swap hasn't landed yet.", retry: true };
  if (rc.execution_status !== "SUCCEEDED") return { ok: false, error: "That swap reverted, so the slice wasn't filled." };
  if (snKey(tx.sender_address) !== snKey(maker)) return { ok: false, error: "That swap wasn't sent by this order's account." };
  const me = snKey(maker), t = snKey(token);
  let moved = 0n;
  for (const e of rc.events ?? []) {
    if (snKey(e.from_address) !== t || !e.keys.length || BigInt(e.keys[0]) !== TRANSFER) continue;
    let f: string, to: string, lo: string, hi: string;
    if (e.keys.length === 3 && e.data.length >= 2) [f, to, lo, hi] = [e.keys[1], e.keys[2], e.data[0], e.data[1]];
    else if (e.keys.length === 1 && e.data.length >= 4) [f, to, lo, hi] = [e.data[0], e.data[1], e.data[2], e.data[3]];
    else continue;
    const v = BigInt(lo) + (BigInt(hi) << 128n);
    if (side === "buy" && snKey(to) === me) moved += v;
    if (side === "sell" && snKey(f) === me) moved += v;
  }
  if (moved <= 0n) return { ok: false, error: `That transaction didn't ${side === "buy" ? "deliver the token to" : "take the token from"} this order's account.` };
  return { ok: true, raw: moved };
}

export async function checkSnSliceReceipt(hash: string, maker: string, token: string, decimals: number, side: "buy" | "sell"): Promise<SliceCheck> {
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(hash)) return { ok: false, error: "Send the swap's transaction hash." };
  const [rc, tx] = await Promise.all([
    snRpc<Rcpt>("starknet_getTransactionReceipt", { transaction_hash: hash }).catch(() => null),
    snRpc<Tx>("starknet_getTransactionByHash", { transaction_hash: hash }).catch(() => null),
  ]);
  const s = snSliceFromReceipt(rc, tx, maker, token, side);
  return s.ok ? { ok: true, tokens: formatUnits(s.raw, decimals) } : s;
}
