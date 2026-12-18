import "server-only";
// A Sui TWAP slice counts as filled only once its transaction LANDED (the owner's landed-only rule), read by the server
// from the chain, never taken from the page: success, sent BY the order's maker, and the market's coin moved to the
// maker (a buy) or from it (a sell). The coin amount comes from the transaction's own balance changes.
import { formatUnits } from "viem";
import { suiGraphql, type SuiLaunchpadConfig } from "@/lib/move/suiLaunchpad";
import { suiKey } from "@/lib/sui/conditions";
import type { SliceCheck } from "@/lib/server/live/sliceReceipt";

type TxRes = { transaction: { sender: { address: string } | null; effects: { status: string | null; balanceChanges: { nodes: { owner: { address: string } | null; coinType: { repr: string } | null; amount: string }[] } } | null } | null };
const Q = "query($d:String!){transaction(digest:$d){sender{address} effects{status balanceChanges(first:50){nodes{owner{address} coinType{repr} amount}}}}}";

/** `0x2::sui::SUI` and `0x0000…0002::sui::SUI` are the same type: compare with the address part padded to 64 hex. */
export function sameCoinType(a: string, b: string): boolean {
  const norm = (t: string) => t.trim().toLowerCase().replace(/^0x([0-9a-f]{1,64})(?=::)/, (_m, h: string) => "0x" + h.padStart(64, "0"));
  return norm(a) === norm(b);
}

/** Pure: the slice's coin amount for `maker` from a transaction's balance changes (null = the check fails, with why). */
export function suiSliceFromTx(tx: TxRes["transaction"], maker: string, coinType: string, side: "buy" | "sell"): { ok: true; raw: bigint } | { ok: false; error: string; retry?: boolean } {
  if (!tx || !tx.effects) return { ok: false, error: "That swap hasn't landed yet.", retry: true };
  if (tx.effects.status !== "SUCCESS") return { ok: false, error: "That swap failed on chain, so the slice wasn't filled." };
  if (suiKey(tx.sender?.address) !== suiKey(maker)) return { ok: false, error: "That swap wasn't sent by this order's wallet." };
  let moved = 0n;
  for (const n of tx.effects.balanceChanges.nodes) {
    if (!n.coinType || !sameCoinType(n.coinType.repr, coinType) || suiKey(n.owner?.address) !== suiKey(maker)) continue;
    moved += BigInt(n.amount);
  }
  if (side === "buy" ? moved <= 0n : moved >= 0n) return { ok: false, error: `That transaction didn't ${side === "buy" ? "deliver the coin to" : "take the coin from"} this order's wallet.` };
  return { ok: true, raw: moved < 0n ? -moved : moved };
}

export async function checkSuiSliceReceipt(cfg: SuiLaunchpadConfig, digest: string, maker: string, coinType: string, decimals: number, side: "buy" | "sell"): Promise<SliceCheck> {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(digest)) return { ok: false, error: "Send the swap's transaction digest." };
  const r = await suiGraphql<TxRes>(cfg, Q, { d: digest }).catch(() => null);
  const s = suiSliceFromTx(r?.transaction ?? null, maker, coinType, side);
  return s.ok ? { ok: true, tokens: formatUnits(s.raw, decimals) } : s;
}
