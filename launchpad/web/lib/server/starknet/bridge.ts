import "server-only";
import { hexFelt, snAddress, u256 } from "../../starknet/encode";
import { feeConfig, feeOf } from "./fees";
import { normalizeSolanaTx, parseSolanaTx, splTransferTotal } from "../../solanaTx";
import { evmReceiptOk, evmRpcs } from "./bridgeRpc";
import { deliveredStatus, LS_NO_ROUTE, pairsByGroup, type BridgePair, type BridgeToken } from "../../starknet/bridgeFallback";
import { layerswapDepositProblem, layerswapSequence } from "../../starknet/layerswap";
import { Budget, budgetPerMin, isDegraded, Joiner, laneOf, limitVerdict, markDegraded, SwrCache, type PairLimit } from "../../starknet/lsBudget";
import SNAPSHOT from "./bridgeSnapshot.json";

/**
 * Bridging into and out of Starknet through Layerswap (keyless API v2): 55 EVM chains (BSC,
 * Base, Arbitrum, Ethereum, Robinhood, Arc, ...) plus Solana, Tron, TON and Bitcoin by deposit
 * address. Layerswap delivers straight to the Starknet address (no claim step; works for
 * accounts not deployed yet) and can "refuel" a little gas on arrival.
 *
 * The user's own wallet signs the deposit. Before any deposit leaves this server it is CHECKED:
 * the token, the amount and the call shape must be exactly a transfer of what the user asked to
 * bridge, so a changed or malicious answer never reaches a wallet.
 */
const LS = "https://api.layerswap.io/api/v2";
export const STARKNET_NET = "STARKNET_MAINNET";
const bad = (m: string, status = 400) => Object.assign(new Error(m), { status, expose: true });

/** The sentence (and code) when Layerswap is rate-limiting this server, or our own budget for it is spent. */
export const LS_BUSY = "the bridge is busy right now - try again in a minute";
const busy = () => Object.assign(bad(LS_BUSY, 503), { code: "RATE_LIMITED" });

/** The server's share of Layerswap (lib/starknet/lsBudget.ts): listings and quotes stop spending when it is used up
 *  (cached answers are served instead), a transfer's creation and status always go through. Made on first use so the
 *  key is read at run time. */
let budget: Budget | null = null;
const lsBudget = () => (budget ??= new Budget({ perMin: budgetPerMin(!!process.env.LAYERSWAP_API_KEY, process.env.LAYERSWAP_BUDGET_PER_MIN) }));

async function ls<T>(path: string, init?: RequestInit, timeoutMs = 15_000): Promise<T> {
  // Layerswap's docs ask partners to send their key (X-LS-APIKEY); without one the public mainnet access is used.
  const key = process.env.LAYERSWAP_API_KEY;
  // Out of budget (or cooling down after Layerswap's own 429): say "busy" now, without spending a request.
  if (!lsBudget().take(laneOf(path, init?.method))) throw busy();
  const go = () => fetch(`${LS}${path}`, { ...init, cache: "no-store", headers: { "content-type": "application/json", ...(key ? { "X-LS-APIKEY": key } : {}), ...(init?.headers ?? {}) }, signal: AbortSignal.timeout(timeoutMs) });
  // One retry on a network failure (not on an answer): a connect stall is common and brief. A
  // request that already used its whole timeout is not retried, so a slow Layerswap costs one
  // timeout, not two.
  let r = await go().catch((e) => (lsTimedOut(e) ? Promise.reject(e) : go())).catch(() => {
    throw bad("couldn't reach the bridge - try again", 503);
  });
  // 429 = Layerswap is rate-limiting this server (keyless access shares a small budget). Wait what it asks
  // (at most 2 s) and ask once more; if it still refuses, say so in words instead of "bridge unavailable (429)".
  if (r.status === 429) {
    const wait = Math.min(2000, Math.max(300, Number(r.headers.get("retry-after") ?? 0) * 1000 || 800));
    await new Promise((res) => setTimeout(res, wait));
    r = await go().catch(() => r);
    if (r.status === 429) {
      // Twice in a row: stop spending for a while (Retry-After, 15 s to 2 min) so the budget can recover.
      lsBudget().cool(Number(r.headers.get("retry-after") ?? 0) * 1000 || 30_000);
      throw busy();
    }
  }
  const j = (await r.json().catch(() => null)) as { data?: T; error?: { message?: string; code?: string; metadata?: { AmountLimit?: number } } } | null;
  if (!r.ok || !j || j.error) {
    const e = j?.error;
    // Below / above the route's limits: say the number, not "bridge: Amount is less than min".
    if (e?.code === "LESS_THAN_MIN_ERROR" && e.metadata?.AmountLimit) throw limitError(e.code, e.metadata.AmountLimit);
    if ((e?.code === "GREATER_THAN_MAX_ERROR" || e?.code === "MORE_THAN_MAX_ERROR") && e.metadata?.AmountLimit) throw limitError(e.code, e.metadata.AmountLimit);
    // "Route not found" for a pair Layerswap normally moves means its routing is down, not that the user did
    // something wrong: say who and what, and let the planner fall over to Circle CCTP where it can.
    if (e?.code === "ROUTE_NOT_FOUND_ERROR") throw Object.assign(bad(LS_NO_ROUTE, 503), { code: e.code });
    throw Object.assign(bad(e?.message ? `bridge: ${e.message}` : `bridge unavailable (${r.status})`, r.status >= 500 ? 503 : 400), { code: e?.code });
  }
  return j.data as T;
}

export { LS_NO_ROUTE, pairsByGroup };
export type { BridgeToken, BridgePair };
export interface BridgeNetwork { name: string; display: string; type: string; chainId: string | null; logo: string; nodes: string[]; explorerTx: string; native: string; tokens: BridgeToken[]; depositMethods: string[] }

interface RawToken { symbol: string; decimals: number; contract: string | null; logo: string; price_in_usd?: number; group?: string | null }
interface RawNetwork { name: string; display_name: string; type: string; chain_id: string | null; logo: string; node_url?: string | null; nodes?: string[]; transaction_explorer_template?: string | null; token?: Partial<RawToken> | null; tokens?: RawToken[]; deposit_methods?: string[] | null }
const tok = (t: RawToken): BridgeToken => ({ symbol: t.symbol, decimals: t.decimals, contract: t.contract ?? null, logo: t.logo, priceUsd: Number(t.price_in_usd ?? 0), ...(t.group ? { group: t.group } : {}) });
const net = (n: RawNetwork): BridgeNetwork => ({
  name: n.name, display: n.display_name, type: n.type, chainId: n.chain_id, logo: n.logo,
  nodes: (n.nodes ?? (n.node_url ? [n.node_url] : [])).filter((u) => /^https:\/\//.test(u)).slice(0, 3),
  explorerTx: n.transaction_explorer_template ?? "", native: n.token?.symbol ?? "", tokens: (n.tokens ?? []).map(tok),
  // How a deposit can be made: "wallet" (signed in a connected wallet) and/or "deposit_address".
  depositMethods: n.deposit_methods ?? ["wallet", "deposit_address"],
});

type Routes = { into: BridgeNetwork[]; out: BridgeNetwork[]; starknet: BridgeToken[] };
/** Listings: fresh 10 min, then served stale (up to 6 h) while ONE background refresh runs; concurrent first loads
 *  are joined. A snapshot answer (Layerswap down on a cold start) is stored as if 9 min old: refreshed within a minute. */
const LIST_TTL_MS = 600_000;
const LIST_STALE_MS = 6 * 3_600_000;
const routesSwr = new SwrCache<Routes>({ ttlMs: LIST_TTL_MS, staleMs: LIST_STALE_MS, max: 2, degraded: isDegraded });
let routesCache: { at: number; v: Routes } | null = null;

/** Every network that can send to Starknet ("into") and receive from it ("out"), each with the
 *  tokens that route; cached 10 min, then stale-while-revalidate. */
export async function bridgeRoutes(): Promise<Routes> {
  return routesSwr.get("routes", loadRoutes);
}
async function loadRoutes(): Promise<Routes> {
  let partial = false;
  // Layerswap retired /sources and /destinations (404 "Route not found", measured 2026-10-26): when they fail,
  // every network it lists is offered both ways and the quote itself says whether a pair routes.
  const fetched = await Promise.all([
    ls<RawNetwork[]>(`/sources?destination_network=${STARKNET_NET}`).catch(() => null),
    ls<RawNetwork[]>(`/destinations?source_network=${STARKNET_NET}`).catch(() => null),
    ls<RawNetwork[]>(`/networks`),
  ]).then(([a, b, all]) => { partial = !a || !b; return [a ?? all, b ?? all, all] as const; }).catch(() => {
    if (routesCache) return null; // a blip: keep serving the last good routes
    // Cold start while Layerswap's network list is down: the checked-in snapshot keeps the chains on screen,
    // so Circle CCTP routes (which don't need Layerswap) still plan, and quotes say what Layerswap can't do.
    const all = SNAPSHOT.networks as unknown as RawNetwork[];
    return [all, all, all] as const;
  });
  if (!fetched) return markDegraded(routesCache!.v);
  const [into, out, all] = fetched;
  const sn = all.find((n) => n.name === STARKNET_NET);
  const meta = new Map(all.map((n) => [n.name, n]));
  const merge = (n: RawNetwork) => net({ ...meta.get(n.name), ...n, tokens: n.tokens } as RawNetwork);
  const v = { into: into.filter((n) => n.name !== STARKNET_NET).map(merge), out: out.filter((n) => n.name !== STARKNET_NET).map(merge), starknet: (sn?.tokens ?? []).map(tok) };
  // A snapshot answer is cached for 1 minute only, so the live list returns as soon as Layerswap does.
  if (all === (SNAPSHOT.networks as unknown)) return markDegraded(v);
  if (partial) return markDegraded(v);
  routesCache = { at: Date.now(), v };
  return v;
}

let pairsCache: { at: number; v: BridgePair[] } | null = null;
// (a list built while some of its listing calls failed - Layerswap busy - is kept, but asked again within a minute)
const pairsSwr = new SwrCache<BridgePair[]>({ ttlMs: LIST_TTL_MS, staleMs: LIST_STALE_MS, max: 2, degraded: isDegraded });

/** Every (network, source token) -> Starknet token pair Layerswap routes; cached 10 min, then stale-while-revalidate. */
export async function bridgePairs(): Promise<BridgePair[]> {
  return pairsSwr.get("in", loadPairs);
}
async function loadPairs(): Promise<BridgePair[]> {
  const routes = await bridgeRoutes();
  const res = await Promise.allSettled(routes.starknet.map((d) => ls<RawNetwork[]>(`/sources?destination_network=${STARKNET_NET}&destination_token=${encodeURIComponent(d.symbol)}`).then((nets) => ({ d, nets }))));
  const v: BridgePair[] = [];
  for (const x of res) {
    if (x.status !== "fulfilled") continue;
    for (const n of x.value.nets) for (const t of n.tokens ?? []) if (n.name !== STARKNET_NET) v.push({ network: n.name, src: tok(t), dest: x.value.d });
  }
  const partial = res.some((x) => x.status === "rejected");
  if (!v.length) {
    if (pairsCache) return markDegraded(pairsCache.v);
    // Fallback (Layerswap retired /sources): pairs from the route list itself, by asset family.
    v.push(...pairsByGroup(routes.into, routes.starknet, "in"));
  }
  // Layerswap's swap pairs into Starknet USDC (SOL, ARB, PENDLE, cbBTC... swapped by Layerswap itself, one
  // signature): added after the plain pairs, never replacing one.
  const snUsdc = routes.starknet.find((t) => t.symbol === "USDC");
  if (snUsdc) {
    const have = new Set(v.map((p) => `${p.network}|${p.src.symbol}|${p.dest.symbol}`));
    for (const n of await swapListings("in", "USDC").catch(() => [] as SwapListing[]))
      for (const t of n.tokens) if (!have.has(`${n.network}|${t.symbol}|USDC`)) { have.add(`${n.network}|${t.symbol}|USDC`); v.push({ network: n.network, src: t, dest: snUsdc }); }
  }
  if (partial) return markDegraded(v);
  pairsCache = { at: Date.now(), v };
  return v;
}

/** Out of Starknet: Starknet `src` arrives on `network` as `dest`. */
let outPairsCache: { at: number; v: BridgePair[] } | null = null;
export async function bridgeOutPairs(): Promise<BridgePair[]> {
  return pairsSwr.get("out", loadOutPairs);
}
async function loadOutPairs(): Promise<BridgePair[]> {
  const routes = await bridgeRoutes();
  const res = await Promise.allSettled(routes.starknet.map((s) => ls<RawNetwork[]>(`/destinations?source_network=${STARKNET_NET}&source_token=${encodeURIComponent(s.symbol)}`).then((nets) => ({ s, nets }))));
  const meta = new Map(routes.out.map((n) => [n.name, n]));
  const v: BridgePair[] = [];
  for (const x of res) {
    if (x.status !== "fulfilled") continue;
    for (const n of x.value.nets) for (const t of n.tokens ?? []) if (n.name !== STARKNET_NET && meta.has(n.name)) v.push({ network: n.name, src: x.value.s, dest: { ...tok(t), logo: t.logo || meta.get(n.name)!.tokens.find((y) => y.symbol === t.symbol)?.logo || "" } });
  }
  const partial = res.some((x) => x.status === "rejected");
  if (!v.length && outPairsCache) return markDegraded(outPairsCache.v);
  // Layerswap retired /destinations (404 for every query, measured 2026-12-08): without this the out-of-Starknet
  // network list was EMPTY, so no destination could be picked at all, not even the Circle CCTP ones.
  if (!v.length) v.push(...pairsByGroup(routes.out, routes.starknet, "out"));
  if (partial) return markDegraded(v);
  outPairsCache = { at: Date.now(), v };
  return v;
}


/**
 * Layerswap's SWAP listings (include_swaps=true): every coin it delivers from one Starknet token (Starknet USDC ->
 * SOL on Solana, ETH on Base, hundreds of Base/Ethereum coins...) or takes into one, priced and ranked. One signature
 * on the source side; Layerswap swaps and delivers. Cached 10 min; on failure the last good answer is kept.
 */
export interface SwapListing { network: string; display: string; type: string; chainId: string | null; logo: string; native: string; refuel: boolean; tokens: (BridgeToken & { rank?: number })[] }
type RawListToken = RawToken & { destination_rank?: number; source_rank?: number; status?: string };
type RawListNet = Omit<RawNetwork, "tokens"> & { refuel_asset?: unknown; tokens?: RawListToken[] };
const swapCache = new Map<string, { at: number; v: SwapListing[] }>();
const swapSwr = new SwrCache<SwapListing[]>({ ttlMs: LIST_TTL_MS, staleMs: LIST_STALE_MS, max: 16, degraded: isDegraded });
export async function swapListings(direction: "out" | "in", starknetToken = "USDC"): Promise<SwapListing[]> {
  if (!/^[A-Za-z0-9.$_-]{1,20}$/.test(starknetToken)) throw bad("pick the tokens");
  return swapSwr.get(`${direction}:${starknetToken}`, () => loadSwapListings(direction, starknetToken));
}
async function loadSwapListings(direction: "out" | "in", starknetToken: string): Promise<SwapListing[]> {
  const key = `${direction}:${starknetToken}`;
  const hit = swapCache.get(key);
  const path = direction === "out"
    ? `/destinations?source_network=${STARKNET_NET}&source_token=${encodeURIComponent(starknetToken)}&include_swaps=true`
    : `/sources?destination_network=${STARKNET_NET}&destination_token=${encodeURIComponent(starknetToken)}&include_swaps=true`;
  try {
    const nets = await ls<RawListNet[]>(path, undefined, 12_000);
    const v = nets.filter((n) => n.name !== STARKNET_NET).map((n) => ({
      network: n.name, display: n.display_name, type: n.type, chainId: n.chain_id, logo: n.logo, native: n.token?.symbol ?? "", refuel: !!n.refuel_asset,
      tokens: (n.tokens ?? []).filter((t) => !t.status || t.status === "active").map((t) => ({ ...tok(t), rank: direction === "out" ? t.destination_rank : t.source_rank })),
    }));
    if (!v.length && hit) return hit.v;
    swapCache.set(key, { at: Date.now(), v });
    return v;
  } catch (e) {
    if (hit) return markDegraded(hit.v);
    throw e;
  }
}

export interface BridgeRequest { direction: unknown; network: unknown; sourceToken: unknown; destinationToken: unknown; amount: unknown; starknetAddress: unknown; otherAddress?: unknown; refuel?: unknown }
/** Server-side options a client can't set: the out-of-Starknet planner takes its own fee. */
export interface BridgeOpts { noFee?: boolean }

function parse(r: BridgeRequest) {
  const direction: "in" | "out" = r.direction === "out" ? "out" : "in";
  const network = String(r.network ?? "");
  if (!/^[A-Z0-9_]{3,40}$/.test(network) || network === STARKNET_NET) throw bad("pick a network");
  const sourceToken = String(r.sourceToken ?? "");
  const destinationToken = String(r.destinationToken ?? "");
  if (!/^[A-Za-z0-9.$_-]{1,20}$/.test(sourceToken) || !/^[A-Za-z0-9.$_-]{1,20}$/.test(destinationToken)) throw bad("pick the tokens");
  const amount = Number(r.amount);
  if (!(amount > 0) || amount > 1e12) throw bad("enter an amount");
  const starknet = snAddress(r.starknetAddress);
  if (!starknet) throw bad("connect a Starknet wallet (or paste a Starknet address)");
  const other = String(r.otherAddress ?? "").trim();
  return { direction, network, sourceToken, destinationToken, amount, starknet, other, refuel: r.refuel === true };
}

const legs = (p: ReturnType<typeof parse>) =>
  p.direction === "in"
    ? { source_network: p.network, source_token: p.sourceToken, destination_network: STARKNET_NET, destination_token: p.destinationToken }
    : { source_network: STARKNET_NET, source_token: p.sourceToken, destination_network: p.network, destination_token: p.destinationToken };

export interface BridgeQuote {
  receive: number; minReceive: number; feeUsd: number; fee: number; seconds: number;
  /** Layerswap's own split (source-token units): its service fee and the network fees it pays. */
  serviceFee?: number; networkFee?: number;
  refuel?: { amount: number; symbol: string; usd?: number };
}

/** Quotes are read-only and Layerswap's answer moves slowly: the same quote within 20 s is
 *  reused (a route plan, its re-plan on a wallet change, two tabs). Errors are not cached. */
const QUOTE_TTL_MS = 20_000;
/** A quote is the slowest call on the page path: it gets 6 s, then the page moves on. */
export const QUOTE_TIMEOUT_MS = 6_000;
/** Concurrent and repeated identical quotes join one request (bounded: the oldest of 400 goes first). */
const quotes = new Joiner<BridgeQuote>({ ttlMs: QUOTE_TTL_MS, max: 400 });
/** Each pair's min / max as Layerswap last stated them (10 min): a later quote outside them is answered here, without
 *  spending a request. Learned only from Layerswap's own LESS_THAN_MIN / GREATER_THAN_MAX answers. */
const pairLimits = new SwrCache<PairLimit>({ ttlMs: 600_000, staleMs: 600_000, max: 500 });
const pairKey = (l: ReturnType<typeof legs>) => `${l.source_network}|${l.source_token}|${l.destination_network}|${l.destination_token}`;

export async function bridgeQuote(r: BridgeRequest): Promise<BridgeQuote> {
  const p = parse(r);
  const l = legs(p);
  const known = limitVerdict(p.amount, pairLimits.peek(pairKey(l)));
  if (known) throw limitError(known.code, known.limit);
  const q = new URLSearchParams({ ...l, amount: String(p.amount), refuel: String(p.refuel) });
  return quotes.run(q.toString(), () => quoteOnce(q).catch((e: Error & { code?: string; limit?: number }) => {
    if (e.limit && (e.code === "LESS_THAN_MIN_ERROR" || e.code === "GREATER_THAN_MAX_ERROR" || e.code === "MORE_THAN_MAX_ERROR")) {
      const k = pairKey(l), was = pairLimits.peek(k) ?? {};
      pairLimits.set(k, e.code === "LESS_THAN_MIN_ERROR" ? { ...was, min: e.limit } : { ...was, max: e.limit });
    }
    throw e;
  }));
}

/** Below / above a route's limits, in the same words as Layerswap's own answer (ls()). */
function limitError(code: string, limit: number) {
  return code === "LESS_THAN_MIN_ERROR"
    ? Object.assign(bad(`too small to bridge - the minimum is ${limit}`), { code, limit })
    : Object.assign(bad(`too large to bridge in one go - the maximum is ${limit}`), { code, limit });
}

async function quoteOnce(q: URLSearchParams): Promise<BridgeQuote> {
  const d = await ls<{ quote: { receive_amount: number; min_receive_amount: number; total_fee: number; total_fee_in_usd: number; service_fee?: number; blockchain_fee?: number; avg_completion_time: string }; refuel?: { amount: number; amount_in_usd?: number; token?: { symbol: string } } }>(`/quote?${q}`, undefined, QUOTE_TIMEOUT_MS);
  return {
    receive: d.quote.receive_amount, minReceive: d.quote.min_receive_amount, fee: d.quote.total_fee, feeUsd: d.quote.total_fee_in_usd, seconds: hms(d.quote.avg_completion_time),
    serviceFee: d.quote.service_fee, networkFee: d.quote.blockchain_fee,
    refuel: d.refuel ? { amount: d.refuel.amount, symbol: d.refuel.token?.symbol ?? "", usd: d.refuel.amount_in_usd } : undefined,
  };
}

/** Raw units -> a number with at most 6 decimals, rounded DOWN exactly (a float floor(x * 1e6)
 *  drops a whole unit ~4% of the time: 1.026630 -> 1.026629). */
export const rawTo6 = (raw: bigint, decimals: number) => Number(decimals > 6 ? raw / 10n ** BigInt(decimals - 6) : raw * 10n ** BigInt(6 - decimals)) / 1e6;

const lsTimedOut = (e: unknown) => (e as { name?: string })?.name === "TimeoutError";

const hms = (s: string) => {
  const m = /^(\d+):(\d+):(\d+)/.exec(s ?? "");
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
};

/** What the user's wallet is asked to sign. */
export type Deposit =
  | { kind: "evm"; chainId: number; to: string; data: string; value: string; network: BridgeNetwork }
  | { kind: "starknet"; calls: { contract_address: string; entry_point: string; calldata: string[] }[] }
  | { kind: "address"; to: string; amount: number; symbol: string; network: string }
  | { kind: "solana"; tx: string };

export async function createBridge(r: BridgeRequest, opts: BridgeOpts = {}): Promise<{ id: string; deposit: Deposit; quote: BridgeQuote }> {
  const p = parse(r);
  const routes = await bridgeRoutes();
  const network = (p.direction === "in" ? routes.into : routes.out).find((n) => n.name === p.network);
  if (!network) throw bad("that network doesn't route to Starknet right now");
  const srcTokens = p.direction === "in" ? network.tokens : routes.starknet;
  const src = srcTokens.find((t) => t.symbol === p.sourceToken)
    ?? (p.direction === "in" ? (await swapListings("in", "USDC").catch(() => [] as SwapListing[])).find((n) => n.network === p.network)?.tokens.find((t) => t.symbol === p.sourceToken) : undefined);
  if (!src) throw bad(`${p.sourceToken} can't be bridged on that route`);
  const otherType = network.type;
  if (p.direction === "out" && !p.other) throw bad(`paste the ${network.display} address to receive on`);
  if (p.direction === "in" && otherType === "evm" && !/^0x[0-9a-fA-F]{40}$/.test(p.other)) throw bad("connect the wallet you're sending from");
  if (p.direction === "out" && otherType === "evm" && !/^0x[0-9a-fA-F]{40}$/.test(p.other)) throw bad(`that isn't a ${network.display} address`);
  // EVM and Starknet sources sign in the app; any other chain (Solana, Tron, TON, Bitcoin) or a
  // CEX sends to a one-time deposit address.
  // Solana with a connected wallet signs Layerswap's own deposit transaction in the app.
  const solWallet = p.direction === "in" && otherType === "solana" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(p.other);
  // EVM sources pay a Layerswap DEPOSIT ADDRESS with a plain transfer (standard calldata, so
  // MetaMask can preview "-10 USDT" instead of "Estimated changes: not available").
  const evmDepositAddress = p.direction === "in" && otherType === "evm" && network.depositMethods.includes("deposit_address");
  const useDepositAddress = p.direction === "in" && (otherType === "evm" ? evmDepositAddress : !solWallet);
  // Out of Starknet: STARKPad's 1% rides in the deposit transaction; Layerswap moves the rest.
  const fee = feeConfig();
  const grossRaw = BigInt(Math.round(p.amount * 1e6)) * 10n ** BigInt(src.decimals) / 1_000_000n;
  const outFee = p.direction === "out" && fee.bps && !opts.noFee ? feeOf(grossRaw, fee.bps) : 0n;
  const netAmount = outFee > 0n ? rawTo6(grossRaw - outFee, src.decimals) : p.amount;
  // Out of Starknet the funds leave the user's Starknet account; into Starknet they leave the connected
  // source wallet (EVM or Solana). A one-time deposit address with no wallet connected has no known sender.
  const refundAddress = p.direction === "out" ? p.starknet : (otherType === "evm" && /^0x[0-9a-fA-F]{40}$/.test(p.other)) || solWallet ? p.other : "";
  const body = {
    ...legs(p),
    amount: netAmount,
    refuel: p.refuel,
    destination_address: p.direction === "in" ? p.starknet : p.other,
    // Layerswap refuses a route with a swap in it ("Please provide a refund address ...") unless it knows
    // where to return the funds: always the user's OWN address on the source chain, when we know it.
    ...(refundAddress ? { refund_address: refundAddress } : {}),
    ...(useDepositAddress ? { use_deposit_address: true, ...(evmDepositAddress ? { source_address: p.other } : {}) } : { source_address: p.direction === "in" ? p.other : p.starknet }),
  };
  const d = await ls<{ swap: { id: string; destination_address?: string; destination_network?: { name?: string } | string; metadata?: { sequence_number?: unknown } | null }; deposit_actions: RawAction[]; quote: { receive_amount: number; min_receive_amount: number; total_fee: number; total_fee_in_usd: number; avg_completion_time: string } }>(`/swaps`, { method: "POST", body: JSON.stringify(body) });
  // The swap Layerswap made must pay the address the user gave (or, into Starknet, the user's
  // account), on the network asked: a changed answer never reaches a wallet.
  if (!sameDest(d.swap?.destination_address, body.destination_address, p.direction === "in" ? "starknet" : otherType)) throw bad("the bridge's swap didn't check out (destination) - nothing was sent", 502);
  // "transfer" = the wallet signs it here; "manual_transfer" = send to a deposit address.
  const a = d.deposit_actions?.find((x) => x.step === "deposit" && x.type === (useDepositAddress ? "manual_transfer" : "transfer"));
  if (!a) throw bad("the bridge returned no deposit to sign", 503);
  const raw = BigInt(Math.round(netAmount * 1e6)) * 10n ** BigInt(src.decimals) / 1_000_000n;
  let deposit: Deposit;
  if (solWallet) {
    // The deposit is a Solana transaction: the signer must pay for it, and its SPL transfers
    // must add up to exactly the amount being bridged.
    let tx;
    const wire = normalizeSolanaTx(String(a.call_data ?? ""));
    try {
      tx = parseSolanaTx(wire);
    } catch {
      throw bad("the bridge's deposit didn't check out (unreadable) - nothing was sent", 502);
    }
    if (tx.feePayer !== p.other) throw bad("the bridge's deposit didn't check out (payer) - nothing was sent", 502);
    if (splTransferTotal(tx) !== raw) throw bad("the bridge's deposit didn't check out (amount) - nothing was sent", 502);
    deposit = { kind: "solana", tx: wire };
  } else if (evmDepositAddress) deposit = evmPlainDeposit(a, { src, raw, chainId: network.chainId, network });
  else {
    // Out of Starknet the watch call must carry THIS swap's sequence number: from the create answer, else read back.
    let sequence: unknown = d.swap?.metadata?.sequence_number;
    if (p.direction === "out" && layerswapSequence(sequence) === null)
      sequence = await ls<{ swap?: { metadata?: { sequence_number?: unknown } | null } }>(`/swaps/${encodeURIComponent(String(d.swap?.id ?? ""))}`).then((x) => x?.swap?.metadata?.sequence_number, () => null);
    deposit = checkDeposit(a, { direction: p.direction, useDepositAddress, src, raw, chainId: network.chainId, network, sequence });
  }
  if (outFee > 0n && deposit.kind === "starknet" && src.contract)
    deposit = { kind: "starknet", calls: [{ contract_address: snAddress(src.contract), entry_point: "transfer", calldata: [hexFelt(BigInt(fee.starknet)), ...u256(outFee)] }, ...deposit.calls] };
  const quote: BridgeQuote = { receive: d.quote.receive_amount, minReceive: d.quote.min_receive_amount, fee: d.quote.total_fee, feeUsd: d.quote.total_fee_in_usd, seconds: hms(d.quote.avg_completion_time) };
  return { id: d.swap.id, deposit, quote };
}

/**
 * A plain EVM deposit to Layerswap's deposit address: transfer(depositAddress, amount) on the
 * token, or a native send. Built HERE from the checked address and our own amount, so nothing
 * Layerswap returns ends up in the calldata except the address it told us to pay.
 */
export function evmPlainDeposit(a: RawAction, w: { src: BridgeToken; raw: bigint; chainId: string | null; network: BridgeNetwork }): Deposit {
  const refuse = (why: string) => bad(`the bridge's deposit didn't check out (${why}) - nothing was sent`, 502);
  const chainId = Number(w.chainId);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw refuse("chain");
  if (!/^0x[0-9a-fA-F]{40}$/.test(a.to_address ?? "") || /^0x0{40}$/i.test(a.to_address)) throw refuse("address");
  if (a.amount_in_base_units && BigInt(a.amount_in_base_units) !== w.raw) throw refuse("amount");
  if (!a.amount_in_base_units && Math.abs(Number(a.amount) - Number(w.raw) / 10 ** w.src.decimals) > 1e-9 * Math.max(1, Number(a.amount))) throw refuse("amount");
  if (a.token?.symbol && a.token.symbol !== w.src.symbol) throw refuse("token");
  const to = a.to_address;
  if (w.src.contract) {
    if (to.toLowerCase() === w.src.contract.toLowerCase()) throw refuse("address");
    const data = "0x" + ERC20_TRANSFER + to.slice(2).toLowerCase().padStart(64, "0") + w.raw.toString(16).padStart(64, "0");
    return { kind: "evm", chainId, to: w.src.contract, data, value: "0", network: w.network };
  }
  return { kind: "evm", chainId, to, data: "0x", value: "0x" + w.raw.toString(16), network: w.network };
}

/** The same destination address, in the network's own form (hex case-blind, base58 exact). */
export function sameDest(got: string | undefined, want: string, type: string): boolean {
  if (!got) return false;
  if (type === "starknet") return /^0x[0-9a-fA-F]{1,64}$/.test(got) && BigInt(got) === BigInt(want);
  if (type === "evm") return got.toLowerCase() === want.toLowerCase();
  return got === want;
}

interface RawAction { type: string; step: string; to_address: string; amount: number; amount_in_base_units: string; call_data: string | null; token?: { symbol?: string; contract?: string | null; decimals?: number } }

const ERC20_TRANSFER = "a9059cbb";
/** transferWithMemo(address,uint256,bytes32): Tempo's stablecoin deposit (same amount slot). */
const ERC20_TRANSFER_MEMO = "95777d59";

/** The deposit must be EXACTLY a transfer of the requested amount of the requested token. */
export function checkDeposit(a: RawAction, w: { direction: "in" | "out"; useDepositAddress: boolean; src: BridgeToken; raw: bigint; chainId: string | null; network: BridgeNetwork; sequence?: unknown }): Deposit {
  const refuse = (why: string) => bad(`the bridge's deposit didn't check out (${why}) - nothing was sent`, 502);
  if (w.useDepositAddress) {
    if (!a.to_address || a.to_address.length > 120) throw refuse("address");
    if (Math.abs(Number(a.amount) - Number(w.raw) / 10 ** w.src.decimals) > 1e-9 * Math.max(1, Number(a.amount))) throw refuse("amount");
    return { kind: "address", to: a.to_address, amount: Number(a.amount), symbol: w.src.symbol, network: w.network.display };
  }
  if (w.direction === "out") {
    // Starknet: [token.transfer(Layerswap's deposit wallet, amount), watchdog.watch(this swap's sequence number)]:
    // the token, amount, recipient, watch contract and watch argument all pinned (lib/starknet/layerswap.ts).
    let calls: { contractAddress: string; entrypoint: string; calldata: string[] }[];
    try {
      calls = JSON.parse(a.call_data ?? "[]");
    } catch {
      throw refuse("calls");
    }
    const why = layerswapDepositProblem(calls, { token: w.src.contract, raw: w.raw, sequence: w.sequence });
    if (why) throw refuse(why);
    const hex = (x: string) => "0x" + BigInt(x).toString(16);
    return { kind: "starknet", calls: calls.map((c) => ({ contract_address: snAddress(c.contractAddress), entry_point: c.entrypoint, calldata: c.calldata.map(hex) })) };
  }
  // EVM source: an ERC-20 transfer(deposit, amount) with the swap id appended, or a native send.
  const chainId = Number(w.chainId);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw refuse("chain");
  const data = String(a.call_data ?? "0x");
  if (!/^0x[0-9a-fA-F]*$/.test(data)) throw refuse("calldata");
  if (w.src.contract) {
    if (a.to_address.toLowerCase() !== w.src.contract.toLowerCase()) throw refuse("token contract");
    const sel = data.slice(2, 10).toLowerCase();
    if ((sel !== ERC20_TRANSFER && sel !== ERC20_TRANSFER_MEMO) || data.length < 2 + 8 + 128) throw refuse("transfer");
    const amount = BigInt("0x" + data.slice(2 + 8 + 64, 2 + 8 + 128));
    if (amount !== w.raw) throw refuse("amount");
    return { kind: "evm", chainId, to: a.to_address, data, value: "0", network: w.network };
  }
  if (BigInt(a.amount_in_base_units || "0") !== w.raw) throw refuse("amount");
  return { kind: "evm", chainId, to: a.to_address, data, value: "0x" + w.raw.toString(16), network: w.network };
}

type StatusOut = { status: string; fail?: string; verified?: boolean; txs: { type: string; hash: string; url: string }[] };
/** Status reads of one transfer within 3 s (several tabs, a re-render) join one Layerswap request. */
const statuses = new Joiner<StatusOut>({ ttlMs: 3_000, max: 500 });
export async function bridgeStatus(id: unknown): Promise<StatusOut> {
  const s = String(id ?? "");
  if (!/^[0-9a-f-]{36}$/.test(s)) throw bad("not a bridge id");
  return statuses.run(s, () => statusOnce(s));
}
async function statusOnce(s: string): Promise<StatusOut> {
  const d = await ls<{ swap: { status: string; fail_reason?: string | null; destination_network?: { name?: string } | string; transactions?: { type: string; transaction_hash: string; network?: { name?: string; transaction_explorer_template?: string } }[] } }>(`/swaps/${s}`);
  const txs = (d.swap.transactions ?? []).map((t) => ({ type: t.type, hash: t.transaction_hash, url: (t.network?.transaction_explorer_template ?? "").replace("{0}", t.transaction_hash) }));
  const fail = d.swap.fail_reason ?? undefined;
  if (d.swap.status !== "completed") return { status: d.swap.status, fail, txs };
  // "completed" is Layerswap's word: it is shown as delivered only once the OUTPUT transaction's receipt is read on
  // the destination chain and succeeded. Until then it stays "on its way" (the engines poll for "completed").
  const output = (d.swap.transactions ?? []).find((t) => t.type === "output");
  const destName = (typeof d.swap.destination_network === "string" ? d.swap.destination_network : d.swap.destination_network?.name) ?? output?.network?.name ?? "";
  const landed = output ? await outputLanded(destName, output.transaction_hash).catch(() => null) : null;
  return { ...deliveredStatus(d.swap.status, landed), fail, txs };
}

/** Did the bridge's delivery land? true / false = read from the chain; null = not visible yet (or nobody answered);
 *  "unverifiable" = a chain this server has no reader for (Bitcoin, TON, Tron...): Layerswap's word stands there. */
export async function outputLanded(network: string, hash: string): Promise<boolean | null | "unverifiable"> {
  if (network === STARKNET_NET) {
    const { snRpc } = await import("./rpc");
    const rc = await snRpc<{ execution_status?: string; finality_status?: string }>("starknet_getTransactionReceipt", { transaction_hash: hexFelt(BigInt(hash)) }).catch(() => null);
    if (!rc) return null;
    return rc.execution_status === "SUCCEEDED" ? true : rc.execution_status === "REVERTED" ? false : null;
  }
  const routes = await bridgeRoutes();
  const n = [...routes.out, ...routes.into].find((x) => x.name === network);
  if (n?.type === "evm") return evmReceiptOk(evmRpcs(n.nodes, Number(n.chainId) || null), hash);
  if (n?.type === "solana") return solanaLanded(hash);
  return "unverifiable";
}

/** A Solana signature: true = confirmed, false = failed, null = not seen yet or unknown. */
export async function solanaLanded(sig: string): Promise<boolean | null> {
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(sig)) return null;
  const { SOL_RPCS } = await import("./srcswap");
  for (const url of SOL_RPCS()) {
    try {
      const r = await fetch(url, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSignatureStatuses", params: [[sig], { searchTransactionHistory: true }] }), signal: AbortSignal.timeout(6000) });
      const j = (await r.json()) as { result?: { value?: ({ err: unknown; confirmationStatus?: string } | null)[] } };
      const v = j.result?.value?.[0];
      if (j.result === undefined) continue;
      if (!v) return null;
      if (v.err) return false;
      return v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized" ? true : null;
    } catch {
      /* next endpoint */
    }
  }
  return null;
}
