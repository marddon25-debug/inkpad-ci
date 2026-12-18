// /tools: USDC on an EVM chain → native HYPE on HyperEVM, one Relay deposit per recipient, signed by the sending
// wallet's key in this tab. The quote and its safety check come from /api/tools/hype (only Relay's own contracts).
import { erc20Abi, type Address, type Hex } from "viem";
import { withBase } from "@/lib/basePath";
import type { BulkChain } from "@/lib/bulk/chains";
import { evmConfirm, keyWalletFor } from "@/lib/client/bulk";
import { relayHypeQuote, relayStatus } from "@/lib/client/relayDirect";

const NATIVE: Address = "0x0000000000000000000000000000000000000000";
export interface HypeQuote { approval: { token: Address; spender: Address; amount: string } | null; txs: Array<{ to: Address; data: Hex; value: Hex }>; requestId: Hex; out: string; min: string; usd: string | null }

/** What Relay takes from `c` for `usdc` (app units, 6 dp): Arc's native USDC (18 dp), else the chain's USDC token. */
const originOf = (c: BulkChain, usdc: bigint) => (c.gasInUsdc ? { currency: NATIVE, amount: usdc * 10n ** 12n } : { currency: c.usdc!, amount: usdc * 10n ** BigInt((c.usdcDecimals ?? 6) - 6) });

export async function quoteHype(c: BulkChain, user: Address, recipient: Address, usdc: bigint): Promise<HypeQuote> {
  const o = originOf(c, usdc);
  // Relay straight from this browser first (the visitor's own quota); UniPad's route only if that cannot answer
  try { return await relayHypeQuote({ user, recipient, chainId: c.chainId!, currency: o.currency, amount: o.amount }) as HypeQuote; }
  catch (e) { if (/didn't check out/.test((e as Error).message)) throw e; /* a refused route is final; anything else: try the server */ }
  const r = await fetch(withBase("/api/tools/hype"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user, recipient, chainId: c.chainId, currency: o.currency, amount: o.amount.toString() }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`HYPE route: ${(j as { error?: string }).error ?? `HTTP ${r.status}`}`);
  return j as HypeQuote;
}

/** Sign and send one leg with `key`: the approval (when Relay asks for one), then the deposit. Returns the deposit. */
export async function sendHype(c: BulkChain, key: Hex, q: HypeQuote): Promise<Hex> {
  const w = keyWalletFor(c, key);
  if (q.approval) await evmConfirm(c, await w.writeContract({ address: q.approval.token, abi: erc20Abi, functionName: "approve", args: [q.approval.spender, BigInt(q.approval.amount)] } as never));
  let last: Hex = "0x";
  for (const t of q.txs) { last = await w.sendTransaction({ to: t.to, data: t.data, value: BigInt(t.value) } as never); await evmConfirm(c, last); }
  return last;
}

/** Relay's fill status for a leg, until it settles (about 2 s on HyperEVM; give up waiting after 5 minutes). */
export async function hypeFilled(requestId: Hex): Promise<"success" | "failure" | "refund" | "pending"> {
  const until = Date.now() + 300_000;
  for (let d = 1_500; Date.now() < until; d = Math.min(d * 1.4, 6_000)) {
    const direct = await relayStatus(requestId);
    const s = direct !== "unknown" ? { status: direct } : await fetch(withBase(`/api/tools/hype?requestId=${requestId}`)).then((r) => r.json()).catch(() => null) as { status?: string } | null;
    if (s?.status === "success" || s?.status === "failure" || s?.status === "refund") return s.status;
    await new Promise((r) => setTimeout(r, d));
  }
  return "pending";
}
