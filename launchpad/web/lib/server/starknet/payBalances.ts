// "Pay with" balances: every other-chain coin the picker offers, for one EVM and/or one Solana address, keyless.
//
//   - EVM: ONE eth_call per chain (Multicall3 aggregate3: getEthBalance + balanceOf for each coin, allowFailure), over
//     the chain's public nodes (the bridge's own list, then publicnode), each node 4 s; a chain whose Multicall3 call
//     fails falls back to one JSON-RPC batch on the same node list.
//   - Solana: getBalance + getTokenAccountsByOwner(SPL Token program), two calls, summed per mint.
//   - Prices: the bridge's token lists (cached by the router), stablecoins at $1 when a list has no price.
//   - Cached 15 s per address pair, in-flight reads shared: the picker polls it in the background.
// A balance that could not be read comes back as null (unknown), never as 0 ("untested is not clean").
import { decodeFunctionResult, encodeFunctionData, type Hex } from "viem";
import { chainTokens, sourceChains } from "@/lib/server/starknet/router";
import { SOL_RPCS } from "@/lib/server/starknet/srcswap";
import { ALL_CHAIN_SOURCES, isNativeSource, type PaySource } from "@/lib/starknet/payWith";

type Src = Extract<PaySource, { where: "chain" }>;
export interface PayBalRow { key: string; raw: string | null; decimals: number; priceUsd?: number }
export interface PayBalances { at: number; rows: PayBalRow[]; unread: string[] }

const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;
const MC_ABI = [
  { type: "function", name: "aggregate3", stateMutability: "payable", inputs: [{ name: "calls", type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "allowFailure", type: "bool" }, { name: "callData", type: "bytes" }] }], outputs: [{ name: "returnData", type: "tuple[]", components: [{ name: "success", type: "bool" }, { name: "returnData", type: "bytes" }] }] },
  { type: "function", name: "getEthBalance", stateMutability: "view", inputs: [{ name: "addr", type: "address" }], outputs: [{ name: "balance", type: "uint256" }] },
] as const;
const ERC20_BAL = (owner: string) => ("0x70a08231" + owner.slice(2).toLowerCase().padStart(64, "0")) as Hex;
/** Public nodes when the bridge's list has none (or they fail). */
const FALLBACK_RPC: Record<string, string[]> = {
  ETHEREUM_MAINNET: ["https://ethereum-rpc.publicnode.com"],
  BASE_MAINNET: ["https://base-rpc.publicnode.com", "https://mainnet.base.org"],
  ARBITRUM_MAINNET: ["https://arbitrum-one-rpc.publicnode.com", "https://arb1.arbitrum.io/rpc"],
  BSC_MAINNET: ["https://bsc-rpc.publicnode.com", "https://bsc-dataseed.bnbchain.org"],
  ARC_MAINNET: ["https://arc-rpc.publicnode.com", "https://rpc.drpc.mainnet.arc.io"],
  ROBINHOOD_MAINNET: ["https://rpc.mainnet.chain.robinhood.com", "https://robinhood.drpc.org"],
};
const SPL_TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const NODE_MS = 4_000;

async function rpc<T>(urls: string[], body: unknown): Promise<T> {
  let last: unknown = new Error("no public node");
  for (const u of urls) {
    try {
      const r = await fetch(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(NODE_MS), cache: "no-store" });
      if (!r.ok) { last = new Error(`HTTP ${r.status}`); continue; }
      const j = (await r.json()) as T | { error?: unknown };
      if (!Array.isArray(j) && (j as { error?: unknown }).error) { last = new Error("rpc error"); continue; }
      return j as T;
    } catch (e) { last = e; }
  }
  throw last;
}

async function evmChain(urls: string[], owner: string, srcs: Src[]): Promise<Map<string, bigint | null>> {
  const out = new Map<string, bigint | null>();
  const calls = srcs.map((s) => (isNativeSource(s)
    ? { target: MULTICALL3, allowFailure: true, callData: encodeFunctionData({ abi: MC_ABI, functionName: "getEthBalance", args: [owner as Hex] }) }
    : { target: s.address as Hex, allowFailure: true, callData: ERC20_BAL(owner) }));
  try {
    const data = encodeFunctionData({ abi: MC_ABI, functionName: "aggregate3", args: [calls] });
    const j = await rpc<{ result?: Hex }>(urls, { jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: MULTICALL3, data }, "latest"] });
    if (!j.result || j.result === "0x") throw new Error("no multicall");
    const res = decodeFunctionResult({ abi: MC_ABI, functionName: "aggregate3", data: j.result }) as readonly { success: boolean; returnData: Hex }[];
    srcs.forEach((s, i) => { const r = res[i]; out.set(s.key, r?.success && r.returnData.length >= 66 ? BigInt(r.returnData.slice(0, 66)) : null); });
    return out;
  } catch { /* no Multicall3 there, or the node refused it: one JSON-RPC batch instead */ }
  try {
    const batch = srcs.map((s, i) => (isNativeSource(s)
      ? { jsonrpc: "2.0", id: i, method: "eth_getBalance", params: [owner, "latest"] }
      : { jsonrpc: "2.0", id: i, method: "eth_call", params: [{ to: s.address, data: ERC20_BAL(owner) }, "latest"] }));
    const j = await rpc<{ id: number; result?: string }[]>(urls, batch);
    srcs.forEach((s, i) => { const r = Array.isArray(j) ? j.find((x) => x.id === i)?.result : undefined; out.set(s.key, r && /^0x[0-9a-fA-F]*$/.test(r) ? (r === "0x" ? 0n : BigInt(r.slice(0, 66))) : null); });
  } catch { srcs.forEach((s) => out.set(s.key, null)); }
  return out;
}

async function solana(owner: string, srcs: Src[]): Promise<Map<string, bigint | null>> {
  const out = new Map<string, bigint | null>();
  const urls = SOL_RPCS();
  const [bal, accts] = await Promise.all([
    rpc<{ result?: { value: number } }>(urls, { jsonrpc: "2.0", id: 1, method: "getBalance", params: [owner] }).catch(() => null),
    rpc<{ result?: { value: { account: { data: { parsed: { info: { mint: string; tokenAmount: { amount: string } } } } } }[] } }>(urls, { jsonrpc: "2.0", id: 2, method: "getTokenAccountsByOwner", params: [owner, { programId: SPL_TOKEN }, { encoding: "jsonParsed" }] }).catch(() => null),
  ]);
  const byMint = new Map<string, bigint>();
  for (const a of accts?.result?.value ?? []) {
    const i = a.account.data.parsed.info;
    byMint.set(i.mint, (byMint.get(i.mint) ?? 0n) + BigInt(i.tokenAmount.amount));
  }
  for (const s of srcs) {
    if (isNativeSource(s)) out.set(s.key, bal?.result ? BigInt(bal.result.value) : null);
    else out.set(s.key, accts?.result ? byMint.get(s.address) ?? 0n : null);
  }
  return out;
}

async function priceOf(s: Src): Promise<number | undefined> {
  try {
    const list = await Promise.race([chainTokens(s.chain), new Promise<never>((_, no) => setTimeout(() => no(new Error("slow")), 3_000))]);
    const t = list.find((x) => x.address.toLowerCase() === s.address.toLowerCase() || (isNativeSource(s) && x.symbol === s.symbol));
    if (t?.priceUsd) return t.priceUsd;
  } catch { /* fall through */ }
  return /^(USD|DAI)/.test(s.symbol) ? 1 : undefined;
}

async function readAll(evm: string | null, sol: string | null): Promise<PayBalances> {
  const chains = await sourceChains().then((c) => c.list).catch(() => []);
  const groups = new Map<string, Src[]>();
  for (const s of ALL_CHAIN_SOURCES) {
    if ((s.wallet === "evm" && !evm) || (s.wallet === "solana" && !sol)) continue;
    groups.set(s.chain, [...(groups.get(s.chain) ?? []), s]);
  }
  const raw = new Map<string, bigint | null>();
  await Promise.all([...groups].map(async ([chain, srcs]) => {
    const got = srcs[0].wallet === "solana"
      ? await solana(sol!, srcs)
      : await evmChain([...(chains.find((c) => c.key === chain)?.rpc ?? []).filter((u) => /^https:\/\//.test(u)).slice(0, 2), ...(FALLBACK_RPC[chain] ?? [])], evm!, srcs);
    for (const [k, v] of got) raw.set(k, v);
  }));
  const read = ALL_CHAIN_SOURCES.filter((s) => raw.has(s.key));
  // prices only for what is held (the lists are cached; a held coin's USD value orders the picker)
  const rows = await Promise.all(read.map(async (s): Promise<PayBalRow> => {
    const v = raw.get(s.key) ?? null;
    return { key: s.key, raw: v === null ? null : v.toString(), decimals: s.decimals, priceUsd: v !== null && v > 0n ? await priceOf(s) : undefined };
  }));
  const unread = [...new Set(read.filter((s) => raw.get(s.key) === null).map((s) => s.chain))];
  return { at: Date.now(), rows, unread };
}

const TTL_MS = 15_000;
const cache = new Map<string, { at: number; p: Promise<PayBalances> }>();
export const EVM_RE = /^0x[0-9a-fA-F]{40}$/;
export const SOL_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function payBalances(evm: string | null, sol: string | null): Promise<PayBalances> {
  const e = evm && EVM_RE.test(evm) ? evm.toLowerCase() : null;
  const s = sol && SOL_RE.test(sol) ? sol : null;
  const k = `${e ?? ""}|${s ?? ""}`;
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.p;
  if (cache.size > 1_000) for (const [ck, v] of cache) if (Date.now() - v.at >= TTL_MS) cache.delete(ck);
  const p = readAll(e, s);
  cache.set(k, { at: Date.now(), p });
  p.catch(() => cache.delete(k));
  return p;
}
