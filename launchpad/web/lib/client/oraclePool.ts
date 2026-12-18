"use client";
// Trading a multi-chain token on a non-home chain: a signed quote at the home price from /api/multichain/quote, a
// preview from the pool's own reserve view, then one transaction (buy = gas coin in, sell = approve + tokens in). The
// fill is instant there; UniPad's keeper replays it onto the home pool within seconds, so every chain shows one price.
import { erc20Abi, maxUint256, parseAbi, type Address, type Hex } from "viem";
import { readContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureChain } from "@/lib/client/exec";
import { withBase } from "@/lib/basePath";
import { oracleBuyOut, oracleSellOut, parseOracleQuote, type OracleQuote } from "@/lib/multichain/oracle";

const Q = "(address taker,uint256 tokenReserve,uint256 quoteReserve,uint64 mirrored,uint64 issuedAt,uint64 expiry,uint16 feeBps,uint8 side,uint256 maxIn,uint256 nonce)";
export const ORACLE_POOL_ABI = parseAbi([
  `function buy(${Q} q, bytes sig, uint256 minOut, address to) payable returns (uint256)`,
  `function sell(${Q} q, bytes sig, uint256 amountIn, uint256 minOut, address to) returns (uint256)`,
  "function reservesFor(uint256 tokenReserve, uint256 quoteReserve, uint64 mirrored) view returns (uint256, uint256)",
  "function paused() view returns (bool)",
]);

export interface SignedQuote { quote: OracleQuote; sig: Hex | null; pool: Address }

/** A quote is for one side and at most `maxIn` (gas coin for a buy, tokens for a sell): it is not an option on both. */
/** `preview`: the same price and reserves, unsigned (the card's live display; costs no wallet's quote budget). */
export async function fetchOracleQuote(chainId: number, token: Address, taker: Address, side: "buy" | "sell", maxIn: bigint, preview = false, retry = true): Promise<SignedQuote> {
  const r = await fetch(withBase("/api/multichain/quote"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chainId, token, taker, side, maxIn: maxIn.toString(), preview }) });
  const j = (await r.json().catch(() => null)) as { quote?: Record<string, string | number>; sig?: Hex | null; pool?: Address; error?: string; code?: string } | null;
  if (retry && j?.code === "slow_down") {
    await new Promise((res) => setTimeout(res, 1_700));
    return fetchOracleQuote(chainId, token, taker, side, maxIn, preview, false);
  }
  if (!r.ok || !j?.quote || !j.pool || (!preview && !j.sig)) throw new Error(j?.error ?? "No price right now; try again in a moment.");
  return { quote: parseOracleQuote(j.quote), sig: j.sig ?? null, pool: j.pool };
}

/** What this fill returns right now (the pool's reserves after local unmirrored fills). */
export async function previewOracle(chainId: number, q: SignedQuote, side: "buy" | "sell", amountIn: bigint): Promise<bigint> {
  const [T, Qr] = await readContract(wagmiConfig, { chainId, address: q.pool, abi: ORACLE_POOL_ABI, functionName: "reservesFor", args: [q.quote.tokenReserve, q.quote.quoteReserve, q.quote.mirrored] });
  return side === "buy" ? oracleBuyOut(T, Qr, amountIn, q.quote.feeBps) : oracleSellOut(T, Qr, amountIn, q.quote.feeBps);
}

/** Send the fill with a floor `slippageBps` under the preview. Returns the transaction hash once it is mined. */
export async function tradeOracle(p: { chainId: number; token: Address; account: Address; side: "buy" | "sell"; amountIn: bigint; slippageBps?: number; onStage?: (s: string) => void }): Promise<Hex> {
  await ensureChain(p.chainId);
  const pool = (await fetchOracleQuote(p.chainId, p.token, p.account, p.side, p.amountIn, true)).pool;
  if (p.side === "sell") {
    const a = await readContract(wagmiConfig, { chainId: p.chainId, address: p.token, abi: erc20Abi, functionName: "allowance", args: [p.account, pool] });
    if (a < p.amountIn) {
      p.onStage?.("Approve in your wallet…");
      const h = await writeContract(wagmiConfig, { chainId: p.chainId, account: p.account, address: p.token, abi: erc20Abi, functionName: "approve", args: [pool, maxUint256] } as Parameters<typeof writeContract>[1]);
      await waitForTransactionReceipt(wagmiConfig, { chainId: p.chainId, hash: h });
    }
  }
  // the signed quote is fetched right before the wallet prompt (after any approval), so its whole life is left for
  // the prompt and the block
  const fresh = await fetchOracleQuote(p.chainId, p.token, p.account, p.side, p.amountIn);
  const out = await previewOracle(p.chainId, fresh, p.side, p.amountIn);
  const minOut = (out * BigInt(10_000 - (p.slippageBps ?? 100))) / 10_000n;
  p.onStage?.("Confirm in your wallet…");
  const hash = p.side === "buy"
    ? await writeContract(wagmiConfig, { chainId: p.chainId, account: p.account, address: fresh.pool, abi: ORACLE_POOL_ABI, functionName: "buy", args: [fresh.quote, fresh.sig!, minOut, p.account], value: p.amountIn })
    : await writeContract(wagmiConfig, { chainId: p.chainId, account: p.account, address: fresh.pool, abi: ORACLE_POOL_ABI, functionName: "sell", args: [fresh.quote, fresh.sig!, p.amountIn, minOut, p.account] });
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.chainId, hash });
  if (rc.status !== "success") throw new Error("The fill reverted (the quote expired or the price moved): try again.");
  return hash;
}
