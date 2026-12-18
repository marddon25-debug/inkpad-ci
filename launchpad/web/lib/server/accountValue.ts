import "server-only";
// What the connected accounts hold, in USD, for the shared wallet panel. Public addresses in,
// numbers out; read-only RPC calls to public mainnet endpoints, nothing signed.
//
// Scope, said plainly in the panel too: the NATIVE coin on each network (every served EVM
// mainnet and the bridge's EVM mainnets for the one EVM address), plus Starknet's core tokens
// and launches (lib/server/starknet/tokens balancesOf). A network whose read failed comes back
// `usd: null` with the reason, never as $0 ("untested is not clean").
import { BRIDGE_CHAINS, CHAINS } from "@/lib/chains";
import { quoteUsdInfo } from "./prices";
import { balancesCached } from "./starknet/tokens";
import { LruMap } from "@/lib/lruMap";
import { isAddressFor, type Network } from "@/lib/client/wallets/core";

export interface NetValue { usd: number | null; unread?: string; detail?: string }

const TIMEOUT = 3500;
async function post<T>(url: string, body: unknown): Promise<T> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store", signal: AbortSignal.timeout(TIMEOUT) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.json()) as T;
}
async function rpc<T>(urls: string[], method: string, params: unknown): Promise<T> {
  let last: unknown = null;
  for (const u of urls) {
    try {
      const j = await post<{ result?: T; error?: { message?: string; data?: unknown; cause?: { name?: string } } }>(u, { jsonrpc: "2.0", id: 1, method, params });
      // publicnode answers rate limits as an error INSIDE a 200: that is a failed read. NEAR puts
      // the real reason (UNKNOWN_ACCOUNT) in `cause`/`data`, behind a generic "Server error".
      if (j.error) throw new Error([j.error.cause?.name, j.error.message, typeof j.error.data === "string" ? j.error.data : ""].filter(Boolean).join(": ") || "rpc error");
      if (j.result === undefined) throw new Error("no result");
      return j.result;
    } catch (e) {
      last = e;
    }
  }
  throw last ?? new Error("no endpoint");
}
const units = (raw: bigint, dec: number) => Number(raw) / 10 ** dec;

/** Every EVM mainnet the app serves or bridges from, once each. */
function evmChains() {
  const seen = new Set<number>();
  const out: { id: number; label: string; rpc: string; symbol: string }[] = [];
  const add = (id: number, label: string, rpc: string, symbol: string) => {
    if (!id || seen.has(id) || !/^https:\/\//.test(rpc)) return;
    seen.add(id);
    out.push({ id, label, rpc, symbol });
  };
  for (const c of CHAINS) if (c.kind !== "move" && c.mainnet) add(c.chainId, c.label, c.rpcUrl, c.nativeSymbol);
  for (const b of Object.values(BRIDGE_CHAINS)) if (b.mainnet) add(b.chainId, b.label, b.rpc, b.native);
  return out.slice(0, 30);
}

async function priced(symbol: string): Promise<number> {
  const p = await quoteUsdInfo(symbol);
  return p.usd;
}

async function evmValue(addr: string): Promise<NetValue> {
  const chains = evmChains();
  const reads = await Promise.all(chains.map(async (c) => {
    try {
      const hex = await rpc<string>([c.rpc], "eth_getBalance", [addr, "latest"]);
      return { c, amount: units(BigInt(hex), 18) };
    } catch {
      return { c, amount: null as number | null };
    }
  }));
  const ok = reads.filter((r) => r.amount !== null);
  if (!ok.length) return { usd: null, unread: "no EVM endpoint answered" };
  let usd = 0;
  const held: string[] = [];
  for (const r of ok) {
    if (!r.amount) continue;
    const px = await priced(r.c.symbol);
    usd += r.amount * px;
    held.push(`${r.c.label} ${r.amount.toPrecision(4)} ${r.c.symbol}`);
  }
  const missed = reads.length - ok.length;
  return { usd, detail: `${held.length ? held.slice(0, 6).join(" · ") : "no native balance"} (${ok.length}/${reads.length} chains read${missed ? `, ${missed} unread` : ""})` };
}

async function solanaValue(addr: string): Promise<NetValue> {
  const r = await rpc<{ value: number }>(["https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"], "getBalance", [addr]);
  const sol = r.value / 1e9;
  return { usd: sol * (await priced("SOL")), detail: `${sol.toPrecision(4)} SOL` };
}

// Sui's public fullnodes no longer serve JSON-RPC (measured 2026-10-16: "-32601 … deprecated,
// migrate to gRPC or GraphQL"); GraphQL is what lib/move/suiLaunchpad.ts reads as well.
async function suiValue(addr: string): Promise<NetValue> {
  const j = await post<{ data?: { address?: { balance?: { totalBalance?: string } | null } | null }; errors?: { message?: string }[] }>(
    "https://graphql.mainnet.sui.io/graphql",
    { query: "query($a: SuiAddress!) { address(address: $a) { balance(coinType: \"0x2::sui::SUI\") { totalBalance } } }", variables: { a: addr } },
  );
  if (j.errors?.length) throw new Error(j.errors[0].message ?? "graphql error");
  const sui = units(BigInt(j.data?.address?.balance?.totalBalance ?? "0"), 9);
  return { usd: sui * (await priced("SUI")), detail: `${sui.toPrecision(4)} SUI` };
}

let aptPx: { at: number; usd: number } | null = null;
async function aptUsd(): Promise<number> {
  if (aptPx && Date.now() - aptPx.at < 120_000) return aptPx.usd;
  const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=aptos&vs_currencies=usd", { cache: "no-store", signal: AbortSignal.timeout(TIMEOUT) });
  const usd = Number(((await r.json()) as { aptos?: { usd?: number } })?.aptos?.usd);
  if (!(usd > 0)) throw new Error("no APT price");
  aptPx = { at: Date.now(), usd };
  return usd;
}
async function aptosValue(addr: string): Promise<NetValue> {
  const out = await post<string[]>("https://api.mainnet.aptoslabs.com/v1/view", {
    function: "0x1::coin::balance", type_arguments: ["0x1::aptos_coin::AptosCoin"], arguments: [addr],
  }).catch(async (e) => {
    // A brand-new account has no CoinStore: that is a zero balance, not a failed read.
    if (/HTTP 400/.test(String(e))) return ["0"];
    throw e;
  });
  const apt = units(BigInt(out?.[0] ?? "0"), 8);
  return { usd: apt ? apt * (await aptUsd()) : 0, detail: `${apt.toPrecision(4)} APT` };
}

async function nearValue(addr: string): Promise<NetValue> {
  try {
    const r = await rpc<{ amount: string }>(["https://free.rpc.fastnear.com", "https://rpc.mainnet.near.org"], "query", { request_type: "view_account", finality: "final", account_id: addr });
    const near = units(BigInt(r.amount), 24);
    return { usd: near * (await priced("NEAR")), detail: `${near.toPrecision(4)} NEAR` };
  } catch (e) {
    if (/does not exist|UNKNOWN_ACCOUNT/i.test(String((e as Error)?.message))) return { usd: 0, detail: "account not on mainnet" };
    throw e;
  }
}

async function stellarValue(addr: string): Promise<NetValue> {
  const r = await fetch(`https://horizon.stellar.org/accounts/${addr}`, { cache: "no-store", signal: AbortSignal.timeout(TIMEOUT) });
  if (r.status === 404) return { usd: 0, detail: "account not funded on mainnet" };
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = (await r.json()) as { balances?: { asset_type: string; balance: string }[] };
  const xlm = Number(j.balances?.find((b) => b.asset_type === "native")?.balance ?? 0);
  return { usd: xlm * (await priced("XLM")), detail: `${xlm.toPrecision(4)} XLM` };
}

async function tronValue(addr: string): Promise<NetValue> {
  const j = await post<{ balance?: number; Error?: string }>("https://api.trongrid.io/wallet/getaccount", { address: addr, visible: true });
  if (j.Error) throw new Error(j.Error);
  const trx = (j.balance ?? 0) / 1e6;
  return { usd: trx * (await priced("TRX")), detail: `${trx.toPrecision(4)} TRX` };
}

/** Starknet's value: through the balances route's own read (single-flight, 5 s cache, a real deadline). It called
 *  balancesOf with no deadline, so every wait inside was setTimeout(Infinity), which Node runs after 1 ms (2,071
 *  TimeoutOverflowWarnings in the self-host log, 2026-12-07): holdings came back unpriced and every panel open ran a
 *  fresh uncached read. Kept STARKNET_VALUE_TTL_MS per address on top (the panel refreshes every 60 s). */
export const STARKNET_VALUE_MS = 6_000;
export const STARKNET_VALUE_TTL_MS = 30_000;
const snValueMemo = new LruMap<string, { at: number; v: NetValue }>(2_000);
async function starknetValue(addr: string): Promise<NetValue> {
  const k = addr.trim().toLowerCase();
  const hit = snValueMemo.get(k);
  if (hit && Date.now() - hit.at < STARKNET_VALUE_TTL_MS) return hit.v;
  const b = await balancesCached(addr, [], STARKNET_VALUE_MS);
  const v = valueOf(b.holdings);
  if (!b.partial && !b.stale) snValueMemo.set(k, { at: Date.now(), v }); // an incomplete read is not kept
  return v;
}
function valueOf(holdings: Awaited<ReturnType<typeof balancesCached>>["holdings"]): NetValue {
  const held = holdings.filter((h) => h.amount > 0);
  const withUsd = held.filter((h) => typeof h.usd === "number");
  const usd = withUsd.reduce((s, h) => s + (h.usd ?? 0), 0);
  const unpriced = held.length - withUsd.length;
  return { usd, detail: `${held.length} token${held.length === 1 ? "" : "s"} held${unpriced ? `, ${unpriced} without a USD price` : ""}` };
}

const READ: Record<Network, (a: string) => Promise<NetValue>> = {
  evm: evmValue, solana: solanaValue, sui: suiValue, aptos: aptosValue, starknet: starknetValue, near: nearValue, stellar: stellarValue, tron: tronValue,
};

const cache = new Map<string, { at: number; v: NetValue }>();
const TTL = 45_000;

/** The value of each given address. Malformed addresses are dropped, never read. */
export async function accountValues(input: Partial<Record<Network, unknown>>): Promise<Partial<Record<Network, NetValue>>> {
  const out: Partial<Record<Network, NetValue>> = {};
  await Promise.all((Object.keys(READ) as Network[]).map(async (net) => {
    const a = input[net];
    if (!isAddressFor(net, a)) return;
    const key = `${net}:${a}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < TTL) { out[net] = hit.v; return; }
    try {
      const v = await READ[net](a);
      out[net] = v;
      if (v.usd !== null) {
        cache.set(key, { at: Date.now(), v });
        if (cache.size > 2000) cache.delete(cache.keys().next().value!);
      }
    } catch (e) {
      out[net] = { usd: null, unread: String((e as Error)?.message ?? e).slice(0, 120) || "read failed" };
    }
  }));
  return out;
}
