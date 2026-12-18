"use client";
// MULTI-CHAIN TOKENS: the token's Starknet market (UniOracleExtension v3, cairo/oracle_pool/src/oracle_ext.cairo), path B:
// `trade` fills exactly as the same swap on the token's home pool on Arc (v4's math on Arc's pushed state). Reads go
// through the app's Starknet relay (mainnet) or a public Sepolia RPC (testnet entries); trades through the user's Starknet
// wallet, one multicall (approve + trade). Nothing here holds a key.
import { hash } from "starknet";
import { withBase } from "@/lib/basePath";
import { executeStarknet, type Connected } from "@/lib/client/communityWallets";
import { sendStarknet } from "@/lib/client/multichainStarknet";
import { hexFelt, u256, type SnCall } from "@/lib/starknet/encode";
import { STARKNET_WARP } from "@/lib/multichain/starknet";
import type { OraclePoolEntry } from "@/lib/multichain/oraclePools";

const SEPOLIA_RPC = "https://starknet-sepolia-rpc.publicnode.com"; // measured fastest keyless Sepolia node (drpc ≈2× slower)
const P = 2n ** 251n + 17n * 2n ** 192n + 1n;
/** the market's Fill event key (the viewer's own fill read off their receipt) */
export const SN_FILL_SELECTOR = hash.getSelectorFromName("Fill");
const signed = (f: string) => { const v = BigInt(f); return v > P / 2n ? v - P : v; };
const asU256 = (r: string[], i = 0) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);
const sel = new Map<string, string>();
const selector = (fn: string) => { let s = sel.get(fn); if (!s) { s = hash.getSelectorFromName(fn); sel.set(fn, s); } return s; };
const net = (e: OraclePoolEntry) => (e.testnet ? STARKNET_WARP.testnet : STARKNET_WARP.mainnet);

async function rpc<T>(e: OraclePoolEntry, method: string, params: unknown): Promise<T> {
  const url = e.testnet ? SEPOLIA_RPC : withBase("/api/starknet/rpc");
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(String(j.error.message ?? "Starknet read failed"));
  return j.result as T;
}
const call = (e: OraclePoolEntry, fn: string, calldata: bigint[] = [], to: string = e.pool) =>
  rpc<string[]>(e, "starknet_call", { request: { contract_address: to, entry_point_selector: selector(fn), calldata: calldata.map(hexFelt) }, block_id: "latest" });

export interface StarknetMarketState {
  /** USD per whole token at Arc's live price (Arc's quote is 6-dp USDC) */
  usd: number | null;
  buyFeeBps: number;
  sellFeeBps: number;
  ageS: number;
  maxAge: number;
  paused: boolean;
}

/** The market's live state: Arc's price with every local fill in it, the fee Arc charges, freshness and pause. */
export async function readStarknetMarket(e: OraclePoolEntry, decimals = 18): Promise<StarknetMarketState> {
  const [home, live, fees, limits, paused, block] = await Promise.all([
    call(e, "home"), call(e, "live"), call(e, "fees"), call(e, "limits"), call(e, "paused"),
    rpc<{ timestamp: number }>(e, "starknet_getBlockWithTxHashes", { block_id: "latest" }),
  ]);
  const epoch = BigInt(home[6]);
  const layout = await call(e, "layout_of", [epoch]);
  const tokenIs0 = BigInt(layout[1]) === 1n;
  const sqrt = Number(asU256(live)) / 2 ** 96;
  const pRaw = sqrt > 0 ? (tokenIs0 ? sqrt * sqrt : 1 / (sqrt * sqrt)) : 0; // Arc quote units per token wei
  const pushedAt = Number(BigInt(home[5]));
  return {
    usd: pRaw > 0 ? (pRaw * 10 ** decimals) / 1e6 : null,
    buyFeeBps: Number(BigInt(fees[0]) + BigInt(fees[1])),
    sellFeeBps: Number(BigInt(fees[2]) + BigInt(fees[3])),
    ageS: pushedAt > 0 ? block.timestamp - pushedAt : Infinity,
    maxAge: Number(BigInt(limits[6])), // Limits: 5 u128 caps, window, max_age, ...
    paused: BigInt(paused[0]) === 1n,
  };
}

/** What `trade` gives now for an exact input (the contract refuses while paused or stale: then this throws). */
export async function quoteStarknet(e: OraclePoolEntry, side: "buy" | "sell", amountIn: bigint): Promise<bigint> {
  const r = await call(e, "quote", [side === "buy" ? 1n : 0n, 1n, ...u256(amountIn).map(BigInt)]);
  return asU256(r, 2);
}

export const starknetBalance = (e: OraclePoolEntry, token: string, owner: string) =>
  call(e, "balance_of", [BigInt(owner)], token).then((r) => asU256(r));

/** The calls of one trade: approve exactly the input, then `trade` (exact in, `minOut` floor, proceeds to the trader). */
export function starknetTradeCalls(e: OraclePoolEntry, side: "buy" | "sell", amountIn: bigint, minOut: bigint, account: string): SnCall[] {
  const tokenIn = side === "buy" ? net(e).strk : e.copy;
  return [
    { contract_address: tokenIn, entry_point: "approve", calldata: [hexFelt(BigInt(e.pool)), ...u256(amountIn)] },
    { contract_address: e.pool, entry_point: "trade", calldata: [side === "buy" ? "0x1" : "0x0", "0x1", ...u256(amountIn), ...u256(minOut), hexFelt(BigInt(account))] },
  ];
}

/** One trade through the user's wallet, on the market's own network (a testnet market goes to Sepolia: the shared
 *  mainnet path would make the wallet switch to mainnet), waited for. Throws with the chain's reason on a revert. */
type SnEvent = { from_address: string; keys: string[]; data: string[] };
/** `onConfirmed`: the receipt's events, the moment it executed (the viewer's fill on the home chart at once) */
export async function tradeStarknet(conn: Connected, e: OraclePoolEntry, side: "buy" | "sell", amountIn: bigint, minOut: bigint, onConfirmed?: (events: SnEvent[], hash: string) => void): Promise<string> {
  const calls = starknetTradeCalls(e, side, amountIn, minOut, conn.address);
  if (!e.testnet) {
    const h = await sendStarknet(conn, calls);
    if (onConfirmed) void rpc<{ events?: SnEvent[] } | null>(e, "starknet_getTransactionReceipt", { transaction_hash: h }).then((r) => r?.events && onConfirmed(r.events, h)).catch(() => {});
    return h;
  }
  const h = await executeStarknet(conn, calls, net(e).chainId);
  // the receipt exists from pre-confirmation (≈1 s after submit): poll fast, so the fill shows as soon as it executed
  for (const end = Date.now() + 180_000; Date.now() < end;) {
    const r = await rpc<{ execution_status?: string; revert_reason?: string; events?: SnEvent[] } | null>(e, "starknet_getTransactionReceipt", { transaction_hash: h }).catch(() => null);
    if (r?.execution_status === "SUCCEEDED") { onConfirmed?.(r.events ?? [], h); return h; }
    if (r?.execution_status === "REVERTED") throw new Error(`Starknet reverted it${r.revert_reason ? `: ${String(r.revert_reason).slice(0, 160)}` : ""}`);
    await new Promise((res) => setTimeout(res, 250));
  }
  throw new Error("Starknet hasn't confirmed it yet; check again in a minute.");
}

/** A home swap amount as the keeper replays it (negative = exact in), for display and checks. */
export const homeSpecified = (felt: string) => signed(felt);
