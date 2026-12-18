import "server-only";
import { normalizeSolanaTx, parseSolanaTx } from "../../solanaTx";
import { kyberCalldataProblem } from "../../starknet/kyberCheck";
import { relayKeyRejected, relayV3ToV2, v3Body } from "../../relayQuoteV3";

/**
 * The bridge router's SOURCE-chain leg: swap any token into one Layerswap can bridge, or hop
 * from a chain Layerswap doesn't reach to USDC on Arbitrum/Base. Three keyless providers:
 *
 *   relay - Relay (api.relay.link): EVM chains, same-chain swaps and cross-chain hops. No tight
 *           quota, so it is asked first;
 *   lifi  - LI.FI: more chains, but keyless /quote is ~75 per 2 h per IP, so it is the fallback
 *           (and is skipped while LI.FI says the quota is spent). LIFI_API_KEY lifts that;
 *   kyber - KyberSwap's aggregator: same-chain swaps on ~20 major EVM chains, asked alongside
 *           Relay (the larger output wins);
 *   jup   - Jupiter (lite-api): any Solana token, same-chain.
 *
 * Quotes are cached briefly (typing re-asks the same thing). Transactions are fetched FRESH
 * when their leg runs and CHECKED here (the contracts they call, the chain, the value, who
 * pays) before any wallet sees them.
 */
const RELAY = "https://api.relay.link";
const LIFI = "https://li.quest/v1";
const JUP = "https://lite-api.jup.ag/swap/v1";
export const SOLANA_LIFI_ID = 1151111081099710;
export const NATIVE_EVM = "0x0000000000000000000000000000000000000000";
const SOL_NATIVE = "11111111111111111111111111111111"; // LI.FI's id for SOL
const WSOL = "So11111111111111111111111111111111111111112";
const bad = (m: string, status = 400) => Object.assign(new Error(m), { status, expose: true });
const isNativeEvm = (a: string) => /^0x0{40}$/i.test(a) || /^0xe{40}$/i.test(a);

export type Provider = "relay" | "lifi" | "jup" | "kyber";
export interface SrcReq { fromChain: number; toChain: number; fromToken: string; toToken: string; fromAmount: string; address: string; order?: "CHEAPEST" | "FASTEST" }
export interface SrcQuote {
  provider: Provider; toAmount: string; toAmountMin: string; toDecimals: number; seconds: number; tool: string;
  /** USD as the router reports it (when it does): what goes in, what comes out, its fee, the gas. */
  usd?: { in?: number; out?: number; fee?: number; gas?: number; topup?: number };
}

async function call(url: string, init: RequestInit = {}, ms = 15_000): Promise<{ status: number; json: unknown; headers: Headers }> {
  const go = () => fetch(url, { ...init, cache: "no-store", headers: { accept: "application/json", ...(init.body ? { "content-type": "application/json" } : {}), ...(init.headers ?? {}) }, signal: AbortSignal.timeout(ms) });
  // One retry on a dropped connection, never on a timeout: a stalled router must fail over
  // to the next one in seconds, not make the user wait twice.
  const r = await go()
    .catch((e) => (e?.name === "TimeoutError" || e?.name === "AbortError" ? null : go()))
    .catch(() => null);
  if (!r) return { status: 0, json: null, headers: new Headers() };
  return { status: r.status, json: await r.json().catch(() => null), headers: r.headers };
}

// ── Quote cache (and remembered failures, so a dead route isn't re-asked every keystroke) ───
const qcache = new Map<string, { at: number; v?: SrcQuote; err?: Error }>();
async function cached(key: string, ttl: number, f: () => Promise<SrcQuote>): Promise<SrcQuote> {
  const hit = qcache.get(key);
  if (hit && Date.now() - hit.at < (hit.err ? 8_000 : ttl)) {
    if (hit.err) throw hit.err;
    return hit.v!;
  }
  try {
    const v = await f();
    qcache.set(key, { at: Date.now(), v });
    if (qcache.size > 2000) qcache.delete(qcache.keys().next().value!);
    return v;
  } catch (e) {
    qcache.set(key, { at: Date.now(), err: e as Error });
    throw e;
  }
}

// ── Relay ─────────────────────────────────────────────────────────────────────────────────────
interface RelayChain { id: number; name: string; displayName: string; vmType: string; disabled?: boolean; depositEnabled?: boolean; httpRpcUrl?: string; explorerUrl?: string; iconUrl?: string; currency?: { symbol: string; decimals: number }; contracts?: Record<string, unknown>; protocol?: { v2?: { depository?: string } } }
let relayChainsCache: { at: number; list: RelayChain[] } | null = null;
export async function relayChains(): Promise<RelayChain[]> {
  if (relayChainsCache && Date.now() - relayChainsCache.at < 3_600_000) return relayChainsCache.list;
  const r = await call(`${RELAY}/chains`);
  const list = ((r.json as { chains?: RelayChain[] })?.chains ?? []).filter((c) => !c.disabled && c.depositEnabled !== false);
  if (list.length) relayChainsCache = { at: Date.now(), list };
  return relayChainsCache?.list ?? [];
}

/** Relay's own contracts on a chain: the only addresses a Relay transaction may call. */
export function relayContracts(c: RelayChain | undefined): Set<string> {
  const out = new Set<string>();
  const add = (v: unknown) => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) && out.add(v.toLowerCase());
  const k = c?.contracts ?? {};
  for (const n of ["relayReceiver", "erc20Router", "approvalProxy"]) add(k[n]);
  const v3 = (k.v3 ?? {}) as Record<string, unknown>;
  add(v3.erc20Router);
  add(v3.approvalProxy);
  add(c?.protocol?.v2?.depository);
  return out;
}

interface RelayItem { data?: { from?: string; to?: string; data?: string; value?: string; chainId?: number; instructions?: unknown } }
type UsdAmt = { amountUsd?: string };
export interface RelayQuoteRes { steps?: { id: string; kind: string; requestId?: string; items: RelayItem[] }[]; fees?: { gas?: UsdAmt; relayer?: UsdAmt; app?: UsdAmt }; details?: { recipient?: string; currencyIn?: UsdAmt; currencyOut?: { amount: string; minimumAmount: string; currency: { decimals: number }; amountUsd?: string }; currencyGasTopup?: UsdAmt; timeEstimate?: number }; message?: string; errorCode?: string }
const num = (x: unknown) => (Number.isFinite(Number(x)) && x !== null && x !== undefined && x !== "" ? Number(x) : undefined);

// Relay throttles keyless /quote since 2026-12-11 and retires it 2027-02-23: with RELAY_API_KEY set, quotes go to
// /quote/v3 (keyed) and come back in the v2 shape (relayV3ToV2), so checkRelaySteps and every caller stay unchanged.
// A rejected key goes keyless for 10 minutes (the log says to replace it) rather than failing every quote.
let relayKeyOffUntil = 0;
const relayKey = () => (Date.now() < relayKeyOffUntil ? "" : process.env.RELAY_API_KEY?.trim() ?? "");
export async function relayQuoteCall(body: Record<string, unknown>, ms: number): Promise<{ status: number; json: unknown }> {
  const key = relayKey();
  if (key) {
    const r = await call(`${RELAY}/quote/v3`, { method: "POST", body: JSON.stringify(v3Body(body)), headers: { "x-api-key": key } }, ms);
    if (!relayKeyRejected(r.status, r.json)) return { status: r.status, json: r.status === 0 ? r.json : relayV3ToV2(r.json) };
    relayKeyOffUntil = Date.now() + 10 * 60_000;
    console.warn("[srcswap] Relay rejected RELAY_API_KEY - going keyless for 10 min; replace the key");
  }
  return call(`${RELAY}/quote`, { method: "POST", body: JSON.stringify(body) }, ms);
}

async function relayQuoteRaw(p: SrcReq, ms = 9_000): Promise<RelayQuoteRes> {
  const body = { user: p.address, recipient: p.address, originChainId: p.fromChain, destinationChainId: p.toChain, originCurrency: isNativeEvm(p.fromToken) ? NATIVE_EVM : p.fromToken, destinationCurrency: isNativeEvm(p.toToken) ? NATIVE_EVM : p.toToken, amount: p.fromAmount, tradeType: "EXACT_INPUT", slippageTolerance: "50",
    // A hop lands on the hub where the user then signs the bridge deposit: bring ~$0.25 of its gas along.
    ...(p.fromChain !== p.toChain ? { topupGas: true, topupGasAmount: "250000" } : {}) };
  const r = await relayQuoteCall(body, ms);
  const j = r.json as RelayQuoteRes | null;
  if (r.status === 0) throw bad("the swap router didn't answer - try again", 503);
  if (r.status !== 200 || !j?.details?.currencyOut) throw bad(j?.message ? `swap: ${j.message}` : `swap router answered ${r.status}`, r.status === 429 ? 503 : 400);
  return j;
}

async function relayQuote(p: SrcReq): Promise<SrcQuote> {
  const chains = await relayChains();
  if (!chains.some((c) => c.id === p.fromChain) || !chains.some((c) => c.id === p.toChain)) throw bad("Relay doesn't serve that chain");
  const j = await relayQuoteRaw(p);
  const o = j.details!.currencyOut!;
  const fee = (num(j.fees?.relayer?.amountUsd) ?? 0) + (num(j.fees?.app?.amountUsd) ?? 0);
  return { provider: "relay", toAmount: o.amount, toAmountMin: o.minimumAmount || o.amount, toDecimals: o.currency.decimals, seconds: Number(j.details!.timeEstimate ?? 5), tool: "relay",
    usd: { in: num(j.details?.currencyIn?.amountUsd), out: num(o.amountUsd), fee, gas: num(j.fees?.gas?.amountUsd), topup: num(j.details?.currencyGasTopup?.amountUsd) } };
}

// ── LI.FI ─────────────────────────────────────────────────────────────────────────────────────
let lifiPausedUntil = 0;
/** LI.FI refusing LIFI_API_KEY (2026-10-28: "Unauthorized" on every call from the live key) must
 *  not take this route down: requests go keyless for 10 minutes and the log says to replace it. */
let lifiKeyRejectedUntil = 0;
const lifiKey = () => (Date.now() < lifiKeyRejectedUntil ? "" : process.env.LIFI_API_KEY?.trim() ?? "");
const keyRejected = (r: { status: number; json: unknown }) =>
  r.status === 401 || r.status === 403 || /unauthori[sz]ed|invalid api key/i.test(String((r.json as { message?: string } | null)?.message ?? ""));
async function lifiCall(url: string, ms?: number): Promise<{ status: number; json: unknown; headers: Headers }> {
  const key = lifiKey();
  const r = await call(url, key ? { headers: { "x-lifi-api-key": key } } : {}, ms);
  if (key && keyRejected(r)) {
    lifiKeyRejectedUntil = Date.now() + 10 * 60_000;
    console.warn("[srcswap] LI.FI rejected LIFI_API_KEY - going keyless for 10 min; replace the key");
    return call(url, {}, ms);
  }
  return r;
}
interface LifiQuote {
  tool: string;
  estimate: { toAmount: string; toAmountMin: string; executionDuration: number; approvalAddress: string; fromAmountUSD?: string; toAmountUSD?: string; gasCosts?: { amountUSD?: string }[]; feeCosts?: { amountUSD?: string }[] };
  action: { toToken: { decimals: number }; toAddress?: string };
  transactionRequest?: { to: string; data: string; value: string; chainId: number };
}
async function lifiQuoteRaw(p: SrcReq, ms = 12_000): Promise<LifiQuote> {
  if (Date.now() < lifiPausedUntil) throw bad("the backup swap router is busy - try again in a few minutes", 503);
  const q = new URLSearchParams({ fromChain: String(p.fromChain), toChain: String(p.toChain), fromToken: p.fromToken, toToken: p.toToken, fromAmount: p.fromAmount, fromAddress: p.address, toAddress: p.address, slippage: "0.005", order: p.order ?? "CHEAPEST" });
  const r = await lifiCall(`${LIFI}/quote?${q}`, ms);
  if (r.status === 429) {
    // The keyless quota is spent: stop asking until LI.FI says it resets.
    const reset = Number(r.headers.get("ratelimit-reset") ?? 600);
    lifiPausedUntil = Date.now() + Math.min(Math.max(reset, 30), 7200) * 1000;
    throw bad("the backup swap router is busy - try again in a few minutes", 503);
  }
  const j = r.json as (LifiQuote & { message?: string }) | null;
  if (r.status === 0) throw bad("the swap router didn't answer - try again", 503);
  if (r.status !== 200 || !j?.estimate) throw bad(j?.message ? `swap: ${j.message}` : `swap router answered ${r.status}`, 400);
  return j;
}
async function lifiQuote(p: SrcReq): Promise<SrcQuote> {
  const j = await lifiQuoteRaw(p);
  const sum = (l?: { amountUSD?: string }[]) => (l ?? []).reduce((a, x) => a + (num(x.amountUSD) ?? 0), 0);
  return { provider: "lifi", toAmount: j.estimate.toAmount, toAmountMin: j.estimate.toAmountMin, toDecimals: j.action.toToken.decimals, seconds: j.estimate.executionDuration ?? 0, tool: j.tool,
    usd: { in: num(j.estimate.fromAmountUSD), out: num(j.estimate.toAmountUSD), fee: sum(j.estimate.feeCosts), gas: sum(j.estimate.gasCosts) } };
}

// ── Jupiter (Solana) ─────────────────────────────────────────────────────────────────────────
const jupMint = (a: string) => (a === SOL_NATIVE ? WSOL : a);
interface JupQuote { outAmount: string; otherAmountThreshold: string; routePlan?: unknown[]; error?: string }
async function jupQuoteRaw(p: SrcReq, ms = 8_000): Promise<JupQuote> {
  const q = new URLSearchParams({ inputMint: jupMint(p.fromToken), outputMint: jupMint(p.toToken), amount: p.fromAmount, slippageBps: "50", restrictIntermediateTokens: "true" });
  const r = await call(`${JUP}/quote?${q}`, {}, ms);
  const j = r.json as JupQuote | null;
  if (r.status === 0) throw bad("couldn't reach Jupiter - try again", 503);
  if (r.status !== 200 || !j?.outAmount) throw bad(j?.error ? `swap: ${j.error}` : `Jupiter answered ${r.status}`, r.status === 429 ? 503 : 400);
  return j;
}
async function jupQuote(p: SrcReq, toDecimals: number): Promise<SrcQuote> {
  const j = await jupQuoteRaw(p);
  return { provider: "jup", toAmount: j.outAmount, toAmountMin: j.otherAmountThreshold, toDecimals, seconds: 15, tool: "jupiter" };
}

// ── KyberSwap (same-chain EVM) ─────────────────────────────────────────────────────────────────
const KYBER = "https://aggregator-api.kyberswap.com";
/** KyberSwap's MetaAggregationRouterV2: the same address on every chain it serves. */
export const KYBER_ROUTER = "0x6131b5fae19ea4f9d964eac0408e4408b66337b5";
const KYBER_CHAINS: Record<number, string> = { 1: "ethereum", 10: "optimism", 56: "bsc", 130: "unichain", 137: "polygon", 143: "monad", 146: "sonic", 999: "hyperevm", 2020: "ronin", 4326: "megaeth", 4663: "robinhood", 5042: "arc", 8453: "base", 9745: "plasma", 42161: "arbitrum", 42793: "etherlink", 43114: "avalanche", 59144: "linea", 80094: "berachain" };
const kyberTok = (a: string) => (isNativeEvm(a) ? "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" : a);
interface KyberRoute { routeSummary: Record<string, unknown> & { amountOut: string; amountInUsd?: string; amountOutUsd?: string; gasUsd?: string } }
async function kyberRouteRaw(p: SrcReq, ms = 7_000): Promise<KyberRoute> {
  const slug = KYBER_CHAINS[p.fromChain];
  if (!slug || p.fromChain !== p.toChain) throw bad("KyberSwap doesn't serve that route");
  const q = new URLSearchParams({ tokenIn: kyberTok(p.fromToken), tokenOut: kyberTok(p.toToken), amountIn: p.fromAmount });
  const r = await call(`${KYBER}/${slug}/api/v1/routes?${q}`, { headers: { "x-client-id": "starkpad" } }, ms);
  const j = r.json as { data?: KyberRoute; message?: string } | null;
  if (r.status === 0) throw bad("the swap router didn't answer - try again", 503);
  if (r.status !== 200 || !j?.data?.routeSummary?.amountOut) throw bad(j?.message ? `swap: ${j.message}` : `swap router answered ${r.status}`, r.status === 429 ? 503 : 400);
  return j.data;
}
const minOut = (a: string) => ((BigInt(a) * 995n) / 1000n).toString(); // 0.5% slippage
async function kyberQuote(p: SrcReq, toDecimals: number): Promise<SrcQuote> {
  const j = await kyberRouteRaw(p);
  return { provider: "kyber", toAmount: j.routeSummary.amountOut, toAmountMin: minOut(j.routeSummary.amountOut), toDecimals, seconds: 5, tool: "kyberswap",
    usd: { in: num(j.routeSummary.amountInUsd), out: num(j.routeSummary.amountOutUsd), fee: 0, gas: num(j.routeSummary.gasUsd) } };
}

// ── Pick a provider ──────────────────────────────────────────────────────────────────────────
/**
 * The best keyless quote for a source leg: Relay (EVM) / Jupiter (Solana, same-chain) first,
 * LI.FI when those can't. With LIFI_API_KEY set both are asked and the larger output wins.
 */
export async function srcQuote(p: SrcReq, toDecimals: number): Promise<SrcQuote> {
  const key = JSON.stringify(p);
  return cached(key, 20_000, async () => {
    const solana = p.fromChain === SOLANA_LIFI_ID;
    const same = p.fromChain === p.toChain;
    const relays = await relayChains().catch(() => []);
    const relayServes = relays.some((c) => c.id === p.fromChain) && relays.some((c) => c.id === p.toChain);
    // The primary (keyless, roomy) routers for this leg, asked together; the larger output wins.
    const first: (() => Promise<SrcQuote>)[] = solana
      ? same ? [() => jupQuote(p, toDecimals)] : []
      : [...(relayServes ? [() => relayQuote(p)] : []), ...(same && KYBER_CHAINS[p.fromChain] ? [() => kyberQuote(p, toDecimals)] : [])];
    if (lifiKey()) first.push(() => lifiQuote(p));
    const all = await Promise.allSettled(first.map((f) => f()));
    const ok = all.flatMap((x) => (x.status === "fulfilled" ? [x.value] : []));
    if (ok.length) return ok.reduce((a, b) => (BigInt(b.toAmount) > BigInt(a.toAmount) ? b : a));
    const firstErr = (all.find((x) => x.status === "rejected") as PromiseRejectedResult | undefined)?.reason as Error | undefined;
    if (lifiKey()) throw firstErr ?? bad("no swap route");
    // Keyless LI.FI last: its quota is small.
    try {
      return await lifiQuote(p);
    } catch (e) {
      // The primary router's reason (liquidity, amount) beats the backup's ("busy", "chain not
      // supported", schema errors) whenever there was a primary.
      throw firstErr ?? e;
    }
  });
}

// ── The leg's transactions, fetched fresh and CHECKED ─────────────────────────────────────────

export interface EvmTx { to: string; data: string; value: string; chainId: number }
export type SrcLegTx = SrcLegBuilt & { provider?: Provider };
type SrcLegBuilt =
  | { kind: "evm"; approval: { token: string; spender: string; amount: string } | null; txs: EvmTx[]; track: string; toAmount: string; toAmountMin: string; toDecimals: number; crossChain: boolean }
  | { kind: "solana"; tx: string; track: string; toAmount: string; toAmountMin: string; toDecimals: number; crossChain: boolean };

const APPROVE = "0x095ea7b3";
const refuse = (why: string) => bad(`the swap route didn't check out (${why}) - nothing was sent`, 502);

/** Relay's steps → (approval, txs) when every call is to Relay's own contracts on this chain. */
export function checkRelaySteps(j: RelayQuoteRes, w: { chainId: number; user: string; fromToken: string; amount: bigint; allowed: Set<string> }): { approval: { token: string; spender: string; amount: string } | null; txs: EvmTx[]; requestId: string } {
  const native = isNativeEvm(w.fromToken);
  let approval: { token: string; spender: string; amount: string } | null = null;
  const txs: EvmTx[] = [];
  let requestId = "";
  let value = 0n;
  if (!j.steps?.length) throw refuse("no steps");
  for (const s of j.steps) {
    if (s.kind !== "transaction") throw refuse(`${s.kind} step`);
    requestId = requestId || s.requestId || "";
    for (const it of s.items) {
      const d = it.data;
      if (!d || typeof d.to !== "string" || typeof d.data !== "string") throw refuse("call");
      if (Number(d.chainId) !== w.chainId) throw refuse("chain");
      if (d.from && d.from.toLowerCase() !== w.user.toLowerCase()) throw refuse("sender");
      const to = d.to.toLowerCase();
      if (d.data.toLowerCase().startsWith(APPROVE) && !w.allowed.has(to)) {
        // approve(spender, amount) on the token: the spender must be Relay's, the amount no more than the swap's.
        const spender = "0x" + d.data.slice(10 + 24, 10 + 64).toLowerCase();
        const amt = BigInt("0x" + (d.data.slice(10 + 64, 10 + 128) || "0"));
        if (!w.allowed.has(spender)) throw refuse("spender");
        if (amt > w.amount) throw refuse("approval amount");
        if (BigInt(d.value ?? "0") !== 0n) throw refuse("value");
        approval = { token: d.to, spender, amount: String(amt) };
        continue;
      }
      if (!w.allowed.has(to)) throw refuse("contract");
      value += BigInt(d.value ?? "0");
      txs.push({ to: d.to, data: d.data, value: "0x" + BigInt(d.value ?? "0").toString(16), chainId: w.chainId });
    }
  }
  if (!txs.length) throw refuse("no swap");
  if (value !== (native ? w.amount : 0n)) throw refuse("value");
  return { approval, txs, requestId };
}

/** The leg's transactions from its planned router, else (that router can't build it right
 *  now) from the next one that can: a hiccup at one router never stops the bridge. */
export async function srcLegTx(l: Parameters<typeof srcLegTxFrom>[0], lifiDiamond: (chainId: number) => Promise<string | undefined>): Promise<SrcLegTx> {
  const planned = String(l.provider);
  const solana = Number(l.fromChainId) === SOLANA_LIFI_ID;
  // `avoid`: routers whose swap just failed its dry run in the wallet - try the others.
  const avoid = new Set(Array.isArray((l as { avoid?: unknown }).avoid) ? ((l as { avoid?: unknown[] }).avoid ?? []).map(String) : []);
  const order = [planned, ...(solana ? ["jup", "lifi"] : ["relay", "kyber", "lifi"]).filter((x) => x !== planned)].filter((x) => !avoid.has(x));
  let first: unknown = null;
  for (const provider of order) {
    if (provider === "kyber" && (Number(l.fromChainId) !== Number(l.toChainId) || !KYBER_CHAINS[Number(l.fromChainId)])) continue;
    if (provider === "jup" && Number(l.toChainId) !== SOLANA_LIFI_ID) continue;
    try {
      return { ...(await srcLegTxFrom({ ...l, provider }, lifiDiamond)), provider: provider as Provider };
    } catch (e) {
      first = first ?? e;
      // A check that refused the transaction is final: never route around a safety refusal.
      if (/didn't check out/.test((e as Error).message)) throw e;
    }
  }
  throw first;
}

async function srcLegTxFrom(l: { provider: unknown; fromChainId: unknown; toChainId: unknown; fromToken: unknown; toToken: unknown; fromAmount: unknown; toDecimals?: unknown; evmAddress?: unknown; solanaAddress?: unknown; order?: unknown }, lifiDiamond: (chainId: number) => Promise<string | undefined>): Promise<SrcLegBuilt> {
  const provider = String(l.provider);
  const fromChain = Number(l.fromChainId), toChain = Number(l.toChainId);
  const amount = String(l.fromAmount ?? "");
  if (!/^\d{1,60}$/.test(amount) || BigInt(amount) <= 0n) throw bad("bad amount");
  const fromToken = String(l.fromToken ?? ""), toToken = String(l.toToken ?? "");
  const crossChain = fromChain !== toChain;

  if (fromChain === SOLANA_LIFI_ID) {
    const sol = String(l.solanaAddress ?? "");
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(sol)) throw bad("connect the Solana wallet you're sending from");
    let tx = "", toAmount = "", toAmountMin = "", toDecimals = Number(l.toDecimals ?? 6);
    if (provider === "jup") {
      const q = await jupQuoteRaw({ fromChain, toChain, fromToken, toToken, fromAmount: amount, address: sol }, 15_000);
      const r = await call(`${JUP}/swap`, { method: "POST", body: JSON.stringify({ quoteResponse: q, userPublicKey: sol, wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: "auto" }) }, 20_000);
      tx = String((r.json as { swapTransaction?: string })?.swapTransaction ?? "");
      if (!tx) throw bad("Jupiter couldn't build the swap - try again", 503);
      toAmount = q.outAmount;
      toAmountMin = q.otherAmountThreshold;
    } else {
      const q = await lifiQuoteRaw({ fromChain, toChain, fromToken, toToken, fromAmount: amount, address: sol, order: l.order === "FASTEST" ? "FASTEST" : "CHEAPEST" }, 20_000);
      tx = q.transactionRequest?.data ?? "";
      if (q.action?.toAddress !== sol) throw refuse("recipient");
      toAmount = q.estimate.toAmount;
      toAmountMin = q.estimate.toAmountMin;
      toDecimals = q.action.toToken.decimals;
    }
    tx = normalizeSolanaTx(tx);
    let payer = "";
    try {
      payer = parseSolanaTx(tx).feePayer;
    } catch {
      /* unreadable */
    }
    if (payer !== sol) throw refuse("payer");
    return { kind: "solana", tx, track: "", toAmount, toAmountMin, toDecimals, crossChain };
  }

  const evm = String(l.evmAddress ?? "");
  if (!/^0x[0-9a-fA-F]{40}$/.test(evm)) throw bad("connect the wallet you're sending from");
  const native = isNativeEvm(fromToken);
  if (provider === "relay") {
    const chains = await relayChains();
    const allowed = relayContracts(chains.find((c) => c.id === fromChain));
    if (!allowed.size) throw bad("that chain isn't routable right now");
    const j = await relayQuoteRaw({ fromChain, toChain, fromToken, toToken, fromAmount: amount, address: evm }, 15_000);
    const { approval, txs, requestId } = checkRelaySteps(j, { chainId: fromChain, user: evm, fromToken, amount: BigInt(amount), allowed });
    // What the route pays out goes to the user's own address (the contracts are checked above).
    if (String(j.details?.recipient ?? "").toLowerCase() !== evm.toLowerCase()) throw refuse("recipient");
    const o = j.details!.currencyOut!;
    return { kind: "evm", approval, txs, track: requestId, toAmount: o.amount, toAmountMin: o.minimumAmount || o.amount, toDecimals: o.currency.decimals, crossChain };
  }
  if (provider === "kyber") {
    const route = await kyberRouteRaw({ fromChain, toChain, fromToken, toToken, fromAmount: amount, address: evm }, 12_000);
    const r = await call(`${KYBER}/${KYBER_CHAINS[fromChain]}/api/v1/route/build`, { method: "POST", headers: { "x-client-id": "starkpad" }, body: JSON.stringify({ routeSummary: route.routeSummary, sender: evm, recipient: evm, slippageTolerance: 50 }) }, 15_000);
    const b = (r.json as { data?: { data: string; routerAddress: string; amountOut: string; transactionValue?: string } } | null)?.data;
    if (!b?.data) throw bad("KyberSwap couldn't build the swap - try again", 503);
    // The call must go to KyberSwap's router, carry exactly the amount (native) or nothing.
    if (b.routerAddress.toLowerCase() !== KYBER_ROUTER) throw refuse("contract");
    if (BigInt(b.transactionValue ?? "0") !== (native ? BigInt(amount) : 0n)) throw refuse("value");
    // ...and pay the user, for exactly these tokens and this amount, with a sane minimum.
    const wrong = kyberCalldataProblem(b.data, { user: evm, fromToken, toToken, amount: BigInt(amount), amountOut: BigInt(b.amountOut) });
    if (wrong) throw refuse(wrong);
    return {
      kind: "evm",
      approval: native ? null : { token: fromToken, spender: KYBER_ROUTER, amount },
      txs: [{ to: b.routerAddress, data: b.data, value: "0x" + BigInt(b.transactionValue ?? "0").toString(16), chainId: fromChain }],
      track: "", toAmount: b.amountOut, toAmountMin: minOut(b.amountOut), toDecimals: Number(l.toDecimals ?? 18), crossChain,
    };
  }
  const diamond = await lifiDiamond(fromChain);
  if (!diamond) throw bad("that chain isn't routable right now");
  const q = await lifiQuoteRaw({ fromChain, toChain, fromToken, toToken, fromAmount: amount, address: evm, order: l.order === "FASTEST" ? "FASTEST" : "CHEAPEST" }, 20_000);
  const tx = q.transactionRequest;
  // The call must go to LI.FI's own contract on that chain, carry exactly the amount (native)
  // or nothing (ERC-20, pulled after approve), and be for the chain the user is on.
  if (!tx || tx.to.toLowerCase() !== diamond.toLowerCase()) throw refuse("contract");
  if (Number(tx.chainId) !== fromChain) throw refuse("chain");
  if (BigInt(tx.value ?? "0") !== (native ? BigInt(amount) : 0n)) throw refuse("value");
  if (!native && q.estimate.approvalAddress.toLowerCase() !== diamond.toLowerCase()) throw refuse("spender");
  if (String(q.action?.toAddress ?? "").toLowerCase() !== evm.toLowerCase()) throw refuse("recipient");
  return {
    kind: "evm",
    approval: native ? null : { token: fromToken, spender: q.estimate.approvalAddress, amount },
    txs: [{ to: tx.to, data: tx.data, value: "0x" + BigInt(tx.value ?? "0").toString(16), chainId: fromChain }],
    track: "", toAmount: q.estimate.toAmount, toAmountMin: q.estimate.toAmountMin, toDecimals: q.action.toToken.decimals, crossChain,
  };
}

// ── Progress ──────────────────────────────────────────────────────────────────────────────────
export const SOL_RPCS = () => [process.env.SOLANA_RPC_URL, "https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"].filter((u): u is string => !!u);

/** DONE / FAILED / PENDING for a source leg: Relay request id, LI.FI tx hash, or Solana signature. */
export async function srcStatus(p: { provider: unknown; id: unknown; fromChainId: unknown; toChainId: unknown }): Promise<{ status: "DONE" | "FAILED" | "PENDING"; received: string | null }> {
  const id = String(p.id ?? "");
  const provider = String(p.provider ?? "");
  if (provider === "relay") {
    if (!/^0x[0-9a-fA-F]{64}$/.test(id)) throw bad("bad request id");
    const r = await call(`${RELAY}/intents/status/v3?requestId=${id}`);
    const s = String((r.json as { status?: string })?.status ?? "");
    return { status: s === "success" ? "DONE" : s === "failure" || s === "refund" || s === "refunded" ? "FAILED" : "PENDING", received: null };
  }
  const solSig = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(id);
  if (!solSig && !/^0x[0-9a-fA-F]{64}$/.test(id)) throw bad("bad tx");
  if (provider === "jup" || (solSig && Number(p.toChainId) === SOLANA_LIFI_ID)) {
    // Same-chain Solana: the signature's own status.
    for (const rpc of SOL_RPCS()) {
      const r = await call(rpc, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSignatureStatuses", params: [[id], { searchTransactionHistory: true }] }) }, 8000);
      const v = (r.json as { result?: { value?: ({ err: unknown; confirmationStatus?: string } | null)[] } })?.result?.value;
      if (!v) continue;
      const st = v[0];
      if (!st) return { status: "PENDING", received: null };
      if (st.err) return { status: "FAILED", received: null };
      return { status: st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized" ? "DONE" : "PENDING", received: null };
    }
    return { status: "PENDING", received: null };
  }
  const r = await lifiCall(`${LIFI}/status?txHash=${id}&fromChain=${Number(p.fromChainId)}&toChain=${Number(p.toChainId)}`);
  const j = r.json as { status?: string; substatus?: string; receiving?: { amount?: string } } | null;
  const s = j?.status ?? "PENDING";
  // DONE can also mean PARTIAL / REFUNDED (the user got something else back): only a COMPLETED
  // hop carries on into the bridge.
  if (s === "DONE" && j?.substatus && j.substatus !== "COMPLETED") return { status: "FAILED", received: null };
  return { status: s === "DONE" ? "DONE" : s === "FAILED" ? "FAILED" : "PENDING", received: j?.receiving?.amount ?? null };
}

// ── Token lists from Relay (chains LI.FI doesn't list, and search) ─────────────────────────────
export async function relayTokens(chainId: number, term = ""): Promise<{ address: string; symbol: string; name: string; decimals: number; logo: string; verified: boolean }[]> {
  const body: Record<string, unknown> = { chainIds: [chainId], limit: term ? 40 : 100 };
  if (term) body[/^0x[0-9a-fA-F]{40}$/.test(term) ? "address" : "term"] = term;
  else body.defaultList = true;
  const r = await call(`${RELAY}/currencies/v2`, { method: "POST", body: JSON.stringify(body) }, 10_000);
  const list = Array.isArray(r.json) ? (r.json as { address: string; symbol: string; name: string; decimals: number; vmType?: string; metadata?: { logoURI?: string; verified?: boolean } }[]) : [];
  return list.filter((t) => t.vmType === "evm" && /^0x[0-9a-fA-F]{40}$/.test(t.address)).map((t) => ({ address: t.address, symbol: t.symbol, name: t.name, decimals: t.decimals, logo: t.metadata?.logoURI ?? "", verified: !!t.metadata?.verified }));
}
