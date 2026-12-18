import "server-only";
/**
 * Wallet balances for the unified bridge's "pick from what you hold" — read on the SERVER so one
 * place owns the RPC budget (the net layer handles DNS/keep-alive; Arc rate-limits per IP), there
 * is no browser CORS across 25 chains, and a flaky chain degrades to "unknown" instead of a wrong 0.
 *
 * For each requested catalog chain we read the user's balance of every token the bridge offers on
 * it: EVM via ONE Multicall3 round-trip (native via Multicall3.getEthBalance, ERC-20 via balanceOf),
 * falling back to individual eth_calls on a chain without Multicall3 (the measured trap: a declared-
 * but-undeployed multicall silently zeroes every balance). Solana via getBalance + getTokenAccounts-
 * ByOwner. A chain that can't be read returns `null` for its whole map — the UI shows "—", never 0.
 *
 * Read-only and keyless: no wallet, no key, no state. Balances are public data.
 */
import { createPublicClient, defineChain, fallback, getAddress, http, parseAbi, type Address, type PublicClient } from "viem";
import { READ_FALLBACKS, clientsFor } from "./client";
import { CHAINS } from "../chains";
import { ARC_CHAIN_ID } from "../cctp";
import { type BridgeToken } from "../bridge/route";
import { balanceKey as tokKey, tokensForChain, type ChainBalances, type TokenBalance } from "../bridge/balances";
import { assetChainById } from "../assets";
import { NATIVE_EVM, RELAY_SOLANA, SOL_NATIVE } from "../relayBuy";
import { SOL_RPCS } from "./starknet/srcswap";

export type { ChainBalances, TokenBalance };

/** The canonical Multicall3, at the same address on every chain that has one. */
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as Address;
const MC3_ABI = parseAbi(["function getEthBalance(address addr) view returns (uint256)"]);
const ERC20_ABI = parseAbi(["function balanceOf(address) view returns (uint256)"]);

const clientCache = new Map<number, PublicClient>();

function evmClient(chainId: number): PublicClient | null {
  const hit = clientCache.get(chainId);
  if (hit) return hit;
  const meta = assetChainById(chainId); // every catalog EVM chain is a LI.FI chain with a real RPC
  if (!meta || meta.type !== "EVM" || !meta.rpc) return null;
  // Arc: our own measured read nodes first. LI.FI's catalog RPC for Arc (arc-rpc.transferto.xyz)
  // answers 403 to every call (measured 2026-10-27), which made every Arc balance "unknown".
  const urls = [...new Set([...(chainId === ARC_CHAIN_ID ? READ_FALLBACKS["arc-mainnet"] ?? [] : []), meta.rpc])];
  const chain = defineChain({ id: chainId, name: meta.name, nativeCurrency: { name: meta.coin, symbol: meta.coin, decimals: meta.decimals }, rpcUrls: { default: { http: urls } } });
  const opts = { timeout: urls.length > 1 ? 3_000 : 6_000, retryCount: urls.length > 1 ? 0 : 3, fetchOptions: { cache: "no-store" as const } };
  const transport = urls.length > 1 ? fallback(urls.map((u) => http(u, opts))) : http(meta.rpc, opts);
  const c = createPublicClient({ chain, transport, batch: { multicall: false } }) as PublicClient;
  clientCache.set(chainId, c);
  return c;
}

/** The site's own read client for a chain it runs on (configured RPC + measured fallbacks): first
 *  choice, since a LI.FI catalog RPC can refuse the server's IP (Robinhood from Fly, 2026-10-27). */
function siteClient(chainId: number): PublicClient | null {
  const cfg = CHAINS.find((c) => c.chainId === chainId && c.mainnet && c.kind !== "move");
  if (!cfg) return null;
  try { return clientsFor(cfg.key).publicClient; } catch { return null; }
}

async function readEvmChain(chainId: number, owner: Address, tokens: BridgeToken[]): Promise<ChainBalances> {
  const own = siteClient(chainId);
  if (own) {
    const got = await readEvmWith(own, chainId, owner, tokens);
    if (got) return got;
  }
  const c = evmClient(chainId);
  if (!c) return null;
  return readEvmWith(c, chainId, owner, tokens);
}

async function readEvmWith(c: PublicClient, chainId: number, owner: Address, tokens: BridgeToken[]): Promise<ChainBalances> {
  const contracts = tokens.map((t) =>
    t.currency.toLowerCase() === NATIVE_EVM
      ? ({ address: MULTICALL3, abi: MC3_ABI, functionName: "getEthBalance", args: [owner] } as const)
      : ({ address: getAddress(t.currency), abi: ERC20_ABI, functionName: "balanceOf", args: [owner] } as const),
  );
  const out = (results: readonly { status: string; result?: unknown }[]): ChainBalances => {
    const bal: TokenBalance[] = [];
    results.forEach((r, i) => {
      if (r.status !== "success" || typeof r.result !== "bigint") return; // a failed read is omitted, never 0
      const t = tokens[i];
      bal.push({ key: tokKey(t), chainId, symbol: t.symbol, currency: t.currency, decimals: t.decimals, raw: (r.result as bigint).toString() });
    });
    return bal;
  };
  try {
    const results = await c.multicall({ contracts, allowFailure: true, multicallAddress: MULTICALL3 });
    // All-failed usually means there is no Multicall3 here — fall back to individual reads.
    if (results.length && results.every((r) => r.status !== "success")) throw new Error("no multicall3");
    return out(results);
  } catch {
    // Individual reads: native via getBalance, ERC-20 via readContract. allSettled so one bad
    // token can't sink the chain; a chain-wide RPC failure returns null (unknown).
    try {
      const settled = await Promise.allSettled(
        tokens.map((t) =>
          t.currency.toLowerCase() === NATIVE_EVM
            ? c.getBalance({ address: owner })
            : c.readContract({ address: getAddress(t.currency), abi: ERC20_ABI, functionName: "balanceOf", args: [owner] }),
        ),
      );
      if (settled.every((s) => s.status === "rejected")) return null;
      return out(settled.map((s) => (s.status === "fulfilled" ? { status: "success", result: s.value } : { status: "failure" })));
    } catch {
      return null;
    }
  }
}

async function solPost<T>(method: string, params: unknown[]): Promise<T | null> {
  for (const url of SOL_RPCS()) {
    try {
      const r = await fetch(url, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(6_000) });
      const j = (await r.json()) as { result?: T };
      if (j && "result" in j) return j.result as T;
    } catch { /* next endpoint */ }
  }
  return null;
}

async function readSolana(owner: string, tokens: BridgeToken[]): Promise<ChainBalances> {
  const out: TokenBalance[] = [];
  let any = false;
  for (const t of tokens) {
    if (t.currency === SOL_NATIVE) {
      const r = await solPost<{ value?: number }>("getBalance", [owner, { commitment: "confirmed" }]);
      if (r && typeof r.value === "number") { any = true; out.push({ key: tokKey(t), chainId: t.chainId, symbol: t.symbol, currency: t.currency, decimals: t.decimals, raw: String(r.value) }); }
    } else {
      const r = await solPost<{ value?: { account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }[] }>(
        "getTokenAccountsByOwner",
        [owner, { mint: t.currency }, { encoding: "jsonParsed", commitment: "confirmed" }],
      );
      if (r && Array.isArray(r.value)) {
        any = true;
        const sum = r.value.reduce((s, a) => s + BigInt(a?.account?.data?.parsed?.info?.tokenAmount?.amount ?? "0"), 0n);
        out.push({ key: tokKey(t), chainId: t.chainId, symbol: t.symbol, currency: t.currency, decimals: t.decimals, raw: sum.toString() });
      }
    }
  }
  return any ? out : null; // nothing read at all -> unknown, not a row of zeros
}

export interface BridgeBalanceReq { owner?: string; solOwner?: string; chains: number[]; extra?: BridgeToken[] }

/**
 * Balances for the catalog tokens on the requested chains. EVM chains use `owner`, Solana uses
 * `solOwner`; a chain with no matching owner, or that can't be read, comes back `null`. Chains are
 * read concurrently with a hard per-chain timeout, so one slow RPC can't hang the response.
 */
export async function bridgeBalances(req: BridgeBalanceReq): Promise<Record<number, ChainBalances>> {
  const owner = req.owner && /^0x[0-9a-fA-F]{40}$/.test(req.owner) ? getAddress(req.owner) : null;
  const solOwner = req.solOwner && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(req.solOwner) ? req.solOwner : null;
  const extra = Array.isArray(req.extra) ? req.extra : [];
  const chains = [...new Set(req.chains)].filter((c) => Number.isInteger(c) && c > 0).slice(0, 16); // bound the fan-out
  const withTimeout = (p: Promise<ChainBalances>): Promise<ChainBalances> =>
    Promise.race([p, new Promise<ChainBalances>((res) => setTimeout(() => res(null), 8_000))]);
  const entries = await Promise.all(
    chains.map(async (chainId): Promise<[number, ChainBalances]> => {
      const tokens = tokensForChain(chainId, extra);
      if (!tokens.length) return [chainId, null];
      if (chainId === RELAY_SOLANA) return [chainId, solOwner ? await withTimeout(readSolana(solOwner, tokens)) : null];
      return [chainId, owner ? await withTimeout(readEvmChain(chainId, owner, tokens)) : null];
    }),
  );
  return Object.fromEntries(entries);
}
