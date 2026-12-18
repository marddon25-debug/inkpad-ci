import "server-only";
// A TWAP slice counts as filled only once its swap LANDED (owner rule: nothing shows as filled before its success
// receipt). The server reads the receipt itself instead of trusting the page: success, sent BY the order's maker, and
// the token actually moved to the maker (a buy) or from it (a sell). The token amount comes from the receipt's own
// Transfer logs. EVM chains only; other families get their own check when their TWAP ships.
import { decodeEventLog, erc20Abi, formatUnits, getAddress, type Hex } from "viem";
import { clientsFor } from "@/lib/server/client";

export type SliceCheck = { ok: true; tokens: string } | { ok: false; error: string; retry?: boolean };

export async function checkSliceReceipt(chain: string, hash: string, maker: string, token: string, side: "buy" | "sell"): Promise<SliceCheck> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) return { ok: false, error: "Send the swap's transaction hash." };
  const pub = clientsFor(chain).publicClient;
  const h = hash as Hex;
  const [rc, tx] = await Promise.all([pub.getTransactionReceipt({ hash: h }).catch(() => null), pub.getTransaction({ hash: h }).catch(() => null)]);
  if (!rc || !tx) return { ok: false, error: "That swap hasn't landed yet.", retry: true };
  if (rc.status !== "success") return { ok: false, error: "That swap reverted, so the slice wasn't filled." };
  const me = getAddress(maker);
  if (getAddress(tx.from) !== me) return { ok: false, error: "That swap wasn't sent by this order's wallet." };
  const t = getAddress(token);
  let moved = 0n;
  for (const l of rc.logs) {
    if (getAddress(l.address) !== t) continue;
    try {
      const ev = decodeEventLog({ abi: erc20Abi, data: l.data, topics: l.topics });
      if (ev.eventName !== "Transfer") continue;
      const { from, to, value } = ev.args as { from: string; to: string; value: bigint };
      if (side === "buy" && getAddress(to) === me) moved += value;
      if (side === "sell" && getAddress(from) === me) moved += value;
    } catch { /* not a Transfer */ }
  }
  if (moved <= 0n) return { ok: false, error: `That transaction didn't ${side === "buy" ? "deliver the token to" : "take the token from"} this order's wallet.` };
  const dec = Number(await pub.readContract({ address: t, abi: erc20Abi, functionName: "decimals" }).catch(() => 18));
  return { ok: true, tokens: formatUnits(moved, dec) };
}
