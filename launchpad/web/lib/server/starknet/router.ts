import "server-only";
import { snAddress } from "../../starknet/encode";
import { CORE_TOKENS, STRK } from "../../starknet/constants";
import { bridgePairs, bridgeQuote, bridgeRoutes, rawTo6, type BridgeNetwork, type BridgePair, type BridgeToken } from "./bridge";
import { AVNU_API, quoteUsd } from "./prices";
import { avnuFetch } from "./avnuGate";
import { feeConfig, feeOf } from "./fees";
import { NATIVE_EVM, relayChains, relayTokens, SOL_RPCS, SOLANA_LIFI_ID, srcLegTx, srcQuote, srcStatus, type Provider } from "./srcswap";
import { canSelfMint, cctpFees, cctpLane, cctpMaxFee, relayerConfigured, SN_USDC } from "./cctp";
import { externalTokens, FEATURED_TOKENS, HIDDEN_TOKENS } from "./external";
import { tokenMeta } from "./tokens";

/**
 * STARKPad's "bridge anything" router: ANY token on ~90 chains into ANY Starknet token, on the
 * path that lands the MOST in the user's wallet (= the lowest total fee).
 *
 * A route is up to three legs, each signed by the user's own wallet:
 *   1. a swap on the source chain (Relay, Jupiter on Solana, LI.FI as the fallback; see
 *      srcswap.ts) into a token Layerswap bridges, or, from a chain Layerswap doesn't reach, a
 *      hop to USDC on Arbitrum/Base;
 *   2. Layerswap into Starknet (fast: ~15 s; optional gas "refuel" on arrival), on its real
 *      token pairs (USDT0 -> USDT, BTC -> WBTC, USDC.e -> USDC, ...);
 *   3. AVNU on Starknet: swap into the token the user asked for.
 * Every candidate is quoted in parallel; legs that aren't needed are skipped (USDT -> USDT is
 * just leg 2). Transactions are fetched FRESH when their leg runs (quotes expire) and checked
 * before any wallet sees them.
 */
const LIFI = "https://li.quest/v1";
export { SOLANA_LIFI_ID };
/** A valid Solana key with no funds, for quotes before a wallet is connected. */
const DUMMY_SOL = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const bad = (m: string, status = 400) => Object.assign(new Error(m), { status, expose: true });
const DUMMY_EVM = "0x000000000000000000000000000000000000dEaD";
/** Where LI.FI-only chains hop to before Layerswap. */
const HUBS = [
  { chainId: 42161, network: "ARBITRUM_MAINNET", usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831" },
  { chainId: 8453, network: "BASE_MAINNET", usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
];
const NON_EVM_LIFI = new Set([1337, 3586256]);
const POPULAR = ["BSC_MAINNET", "ETHEREUM_MAINNET", "BASE_MAINNET", "ARBITRUM_MAINNET", "ZKSYNCERA_MAINNET", "SOLANA_MAINNET", "POLYGON_MAINNET", "OPTIMISM_MAINNET", "AVAX_MAINNET", "TRON_MAINNET", "BITCOIN_MAINNET"];

async function getJson<T>(url: string, ms = 15_000): Promise<T> {
  const go = () => fetch(url, { cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(ms) });
  const r = await go().catch(() => go());
  const j = await r.json().catch(() => null);
  if (!r.ok || !j) throw bad((j as { message?: string })?.message ?? `upstream ${r.status}`, r.status >= 500 ? 503 : 400);
  return j as T;
}

// ── Chains ──────────────────────────────────────────────────────────────────────────────────

export interface SourceChain {
  key: string; // Layerswap network name, "lifi:<chainId>" or "relay:<chainId>"
  name: string;
  logo: string;
  kind: "evm" | "solana" | "deposit"; // evm / solana = signed in the app; deposit = send to an address from any wallet
  chainId?: number;
  lsNetwork?: string; // bridged by Layerswap directly
  lifi: boolean; // LI.FI can swap / hop from it
  relay: boolean; // Relay can swap / hop from it
  native: string;
  rpc: string[];
  explorerTx: string;
}
interface LifiChain { id: number; key: string; name: string; chainType: string; mainnet: boolean; logoURI?: string; diamondAddress?: string; nativeToken?: { symbol: string }; metamask?: { rpcUrls?: string[]; blockExplorerUrls?: string[] } }

let chainCache: { at: number; list: SourceChain[]; lifi: Map<number, LifiChain> } | null = null;

export async function sourceChains(): Promise<{ list: SourceChain[]; lifi: Map<number, LifiChain> }> {
  if (chainCache && Date.now() - chainCache.at < 1_800_000) return chainCache;
  const [routes, lc, rc] = await Promise.all([bridgeRoutes(), getJson<{ chains: LifiChain[] }>(`${LIFI}/chains?chainTypes=EVM,SVM`).catch(() => ({ chains: [] as LifiChain[] })), relayChains().catch(() => [])]);
  const lifi = new Map(lc.chains.filter((c) => c.mainnet && (c.chainType === "EVM" || c.chainType === "SVM")).map((c) => [c.id, c]));
  const relay = new Map(rc.filter((c) => c.vmType === "evm").map((c) => [c.id, c]));
  // A chain without a wallet the app can sign for must take deposits by address (TON and
  // Stellar only take wallet deposits on Layerswap: not offered rather than failing at the end).
  const list: SourceChain[] = routes.into.filter((n) => n.type === "evm" || n.type === "solana" || n.depositMethods.includes("deposit_address")).map((n: BridgeNetwork) => {
    // Solana is signed in the app too (Phantom, Solflare, Backpack…): any token via Jupiter / LI.FI.
    const id = n.type === "evm" ? Number(n.chainId) : n.type === "solana" ? SOLANA_LIFI_ID : undefined;
    const kind: SourceChain["kind"] = n.type === "evm" ? "evm" : n.type === "solana" ? "solana" : "deposit";
    return { key: n.name, name: n.display, logo: n.logo, kind, chainId: id, lsNetwork: n.name, lifi: !!(id && lifi.has(id)), relay: !!(id && relay.has(id)) || kind === "solana", native: n.native, rpc: n.nodes, explorerTx: n.explorerTx };
  });
  const have = new Set(list.map((c) => c.chainId).filter(Boolean));
  // Chains Layerswap doesn't reach: hop to USDC on Arbitrum/Base first (Relay, else LI.FI).
  for (const c of lifi.values()) {
    // LI.FI lists some non-EVM venues as "EVM" (Hyperliquid core 1337, Lighter): no wallet can add them.
    if (c.chainType !== "EVM" || have.has(c.id) || /test|sepolia|devnet/i.test(c.name) || NON_EVM_LIFI.has(c.id)) continue;
    have.add(c.id);
    list.push({
      key: `lifi:${c.id}`, name: c.name, logo: c.logoURI ?? "", kind: "evm", chainId: c.id, lifi: true, relay: relay.has(c.id), native: c.nativeToken?.symbol ?? "ETH",
      rpc: (c.metamask?.rpcUrls ?? []).filter((u) => /^https:\/\//.test(u)).slice(0, 3), explorerTx: c.metamask?.blockExplorerUrls?.[0] ? `${c.metamask.blockExplorerUrls[0].replace(/\/$/, "")}/tx/{0}` : "",
    });
  }
  for (const c of relay.values()) {
    if (have.has(c.id) || /test|sepolia|devnet/i.test(c.name)) continue;
    have.add(c.id);
    list.push({
      key: `relay:${c.id}`, name: c.displayName || c.name, logo: c.iconUrl ?? "", kind: "evm", chainId: c.id, lifi: false, relay: true, native: c.currency?.symbol ?? "ETH",
      rpc: c.httpRpcUrl && /^https:\/\//.test(c.httpRpcUrl) ? [c.httpRpcUrl] : [], explorerTx: c.explorerUrl ? `${c.explorerUrl.replace(/\/$/, "")}/tx/{0}` : "",
    });
  }
  // A chain is only offered when something can actually move it.
  const usable = list.filter((c) => c.lsNetwork || c.lifi || c.relay);
  const rank = (k: string) => (POPULAR.indexOf(k) === -1 ? 99 : POPULAR.indexOf(k));
  usable.sort((a, b) => rank(a.key) - rank(b.key) || a.name.localeCompare(b.name));
  chainCache = { at: Date.now(), list: usable, lifi };
  return chainCache;
}

const lifiDiamond = async (chainId: number) => (await sourceChains()).lifi.get(chainId)?.diamondAddress;

// ── Tokens (with logos) ────────────────────────────────────────────────────────────────────

export interface RToken { address: string; symbol: string; name: string; decimals: number; logo: string; priceUsd: number; bridgeable?: boolean; verified?: boolean }
const tokenCache = new Map<string, { at: number; list: RToken[] }>();

/** Tokens on a source chain: LI.FI's full list for EVM chains (thousands, with logos), else what
 *  Layerswap bridges. Bridgeable ones (no swap needed) come first. */
export async function chainTokens(key: string, q = ""): Promise<RToken[]> {
  const { list } = await sourceChains();
  const c = list.find((x) => x.key === key);
  if (!c) throw bad("unknown chain");
  let all = tokenCache.get(key)?.list;
  if (!all || Date.now() - (tokenCache.get(key)?.at ?? 0) > 1_800_000) {
    // What Layerswap bridges from here (no swap needed) is the "bridgeable" set.
    const pairs = c.lsNetwork ? (await bridgePairs()).filter((p) => p.network === c.lsNetwork) : [];
    const addr = (t: { contract: string | null }) => (t.contract ?? NATIVE_EVM);
    const lsAddrs = new Set(pairs.map((p) => addr(p.src).toLowerCase()));
    let tokens: RToken[] = dedupe(pairs.map((p) => ({ address: addr(p.src), symbol: p.src.symbol, name: p.src.symbol, decimals: p.src.decimals, logo: p.src.logo, priceUsd: p.src.priceUsd, bridgeable: true })));
    if ((c.kind === "evm" || c.kind === "solana") && c.chainId) {
      let more: RToken[] = [];
      if (c.lifi) {
        const j = await getJson<{ tokens: Record<string, { address: string; symbol: string; name: string; decimals: number; logoURI?: string; priceUSD?: string }[]> }>(`${LIFI}/tokens?chains=${c.chainId}`).catch(() => ({ tokens: {} as Record<string, never[]> }));
        more = (j.tokens[String(c.chainId)] ?? []).map((t) => ({ address: t.address, symbol: t.symbol, name: t.name, decimals: t.decimals, logo: t.logoURI ?? "", priceUsd: Number(t.priceUSD ?? 0) }));
      }
      if (!more.length && c.relay && c.kind === "evm") more = (await relayTokens(c.chainId).catch(() => [])).map((t) => ({ ...t, priceUsd: 0 }));
      const byAddr = new Map(more.map((t) => [t.address.toLowerCase(), t]));
      // Layerswap's tokens keep their price; the big list fills in names and logos.
      tokens = tokens.map((t) => ({ ...t, name: byAddr.get(t.address.toLowerCase())?.name ?? t.name, logo: t.logo || byAddr.get(t.address.toLowerCase())?.logo || "", priceUsd: t.priceUsd || byAddr.get(t.address.toLowerCase())?.priceUsd || 0 }));
      tokens = [...tokens, ...more.filter((t) => !lsAddrs.has(t.address.toLowerCase()))];
    }
    tokens.sort((a, b) => Number(!!b.bridgeable) - Number(!!a.bridgeable) || Number(!!b.logo) - Number(!!a.logo) || b.priceUsd - a.priceUsd);
    all = tokens;
    if (all.length) tokenCache.set(key, { at: Date.now(), list: all });
  }
  const s = q.trim().toLowerCase();
  if (!s) return all.slice(0, 250);
  let hit = rankSearch(all, s);
  // Beyond the curated list: Jupiter's search on Solana (every token, with icons), Relay's
  // search on EVM chains, and a pasted contract address looked up on any chain.
  if (c.kind === "solana") hit = rankSearch(dedupe([...(await jupiterSearch(q.trim())), ...hit]), s);
  else if (hit.length < 5 && c.relay && c.chainId) hit = rankSearch(dedupe([...hit, ...(await relayTokens(c.chainId, q.trim()).catch(() => [])).map((t) => ({ ...t, priceUsd: 0 }))]), s);
  if (!hit.length && c.lifi && c.chainId && /^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/.test(q.trim())) {
    const t = await getJson<{ address: string; symbol: string; name: string; decimals: number; logoURI?: string; priceUSD?: string }>(`${LIFI}/token?chain=${c.chainId}&token=${q.trim()}`).catch(() => null);
    if (t?.address) hit = [{ address: t.address, symbol: t.symbol, name: t.name, decimals: t.decimals, logo: t.logoURI ?? "", priceUsd: Number(t.priceUSD ?? 0) }];
  }
  return hit.slice(0, 60);
}

/** Exact symbol, then symbol prefix, then anywhere in symbol/name; ties by having a logo/price. */
function rankSearch(list: RToken[], s: string): RToken[] {
  const score = (t: RToken) => {
    const sym = t.symbol.toLowerCase().replace(/^\$/, ""); // "$WIF" is WIF
    if (t.address.toLowerCase() === s) return 0;
    if (sym === s) return 1;
    if (sym.startsWith(s)) return 2;
    if (sym.includes(s)) return 3;
    if (t.name.toLowerCase().includes(s)) return 4;
    return 9;
  };
  return list
    .map((t) => [score(t), t] as const)
    .filter(([k]) => k < 9)
    // Ties: bridgeable, then verified (beats look-alikes with the same ticker), then a logo.
    .sort((a, b) => a[0] - b[0] || Number(!!b[1].bridgeable) - Number(!!a[1].bridgeable) || Number(!!b[1].verified) - Number(!!a[1].verified) || Number(!!b[1].logo) - Number(!!a[1].logo))
    .map(([, t]) => t);
}
const dedupe = (l: RToken[]) => {
  const seen = new Set<string>();
  return l.filter((t) => !seen.has(t.address.toLowerCase()) && seen.add(t.address.toLowerCase()));
};

async function jupiterSearch(q: string): Promise<RToken[]> {
  const j = await getJson<{ id: string; symbol: string; name: string; decimals: number; icon?: string; usdPrice?: number; isVerified?: boolean }[]>(`https://datapi.jup.ag/v1/assets/search?query=${encodeURIComponent(q)}`, 8000).catch(() => []);
  return (Array.isArray(j) ? j : []).slice(0, 20).map((t) => ({ address: t.id, symbol: t.symbol, name: t.name, decimals: t.decimals, logo: t.icon ?? "", priceUsd: Number(t.usdPrice ?? 0), verified: !!t.isVerified }));
}

let snTokens: { at: number; list: RToken[]; pages: number } | null = null;
/** Every Starknet token AVNU lists (~2,500, with logos), the core tokens ALWAYS first. */
export async function starknetTokens(q = ""): Promise<RToken[]> {
  // Refresh every 30 min, and sooner (2 min) when the last fetch came back incomplete.
  const stale = !snTokens || Date.now() - snTokens.at > (snTokens.pages < 14 ? 120_000 : 1_800_000);
  if (stale) {
    const fetchPage = (p: number) => getJson<{ content: { address: string; symbol: string; name: string; decimals: number; logoUri?: string; tags?: string[] }[] }>(`${AVNU_API}/v1/starknet/tokens?page=${p}&size=200`).catch(() => getJson<{ content: never[] }>(`${AVNU_API}/v1/starknet/tokens?page=${p}&size=200`)).catch(() => null);
    const pages = await Promise.all(Array.from({ length: 14 }, (_, p) => fetchPage(p)));
    const okPages = pages.filter(Boolean).length;
    const list = pages.flatMap((x) => x?.content ?? []).map((t) => ({ address: snAddress(t.address), symbol: t.symbol, name: t.name, decimals: t.decimals, logo: t.logoUri ?? "", priceUsd: 0, bridgeable: (t.tags ?? []).includes("Verified") }));
    // The core tokens lead, whatever AVNU answered (with AVNU's logo when it has one).
    const core = CORE_TOKENS.map((c) => {
      const a = snAddress(c.address);
      const hit = list.find((t) => t.address === a);
      return { address: a, symbol: c.symbol, name: hit?.name ?? c.name, decimals: c.decimals, logo: hit?.logo ?? "", priceUsd: 0, bridgeable: true };
    });
    const seen = new Set<string>();
    const uniq = [...core, ...list].filter((t) => t.address && !seen.has(t.address) && seen.add(t.address));
    if (okPages > 0 && (!snTokens || okPages >= snTokens.pages || uniq.length >= snTokens.list.length)) snTokens = { at: Date.now(), list: uniq, pages: okPages };
    else if (snTokens) snTokens = { ...snTokens, at: Date.now() - 1_680_000 }; // keep the last good list, retry in 2 min
  }
  // AVNU unreachable: still offer the core tokens rather than an empty picker.
  const base = snTokens?.list ?? CORE_TOKENS.map((t) => ({ address: snAddress(t.address), symbol: t.symbol, name: t.name, decimals: t.decimals, logo: "", priceUsd: 0, bridgeable: true }));
  // Starknet's trending launchpad tokens: right after the core ones, featured first,
  // with their own logos (AVNU often lists new launches late or without one).
  const ext = await externalTokens().catch(() => []);
  const extRows = [...ext].sort((a, b) => Number(FEATURED_TOKENS.includes(b.token)) - Number(FEATURED_TOKENS.includes(a.token)) || (b.volume24hUsd ?? 0) - (a.volume24hUsd ?? 0))
    .map((t) => ({ address: t.token, symbol: t.symbol, name: t.name, decimals: 18, logo: t.logo, priceUsd: 0, bridgeable: false }));
  const nCore = Math.min(base.length, CORE_TOKENS.length);
  const seenAll = new Set<string>();
  const all = [...base.slice(0, nCore), ...extRows, ...base.slice(nCore)].filter((t) => t.address && !HIDDEN_TOKENS.some((h) => BigInt(h) === BigInt(t.address)) && !seenAll.has(t.address) && seenAll.add(t.address));
  const s = q.trim().toLowerCase();
  if (!s) return all.slice(0, 150);
  const exact = snAddress(s);
  if (exact) {
    const hit = all.filter((t) => t.address === exact);
    if (hit.length) return hit;
    // A token no list has yet (a launch minutes old): read from the token itself.
    const m = await tokenMeta(exact).catch(() => null);
    return m ? [{ address: exact, symbol: m.symbol, name: m.name, decimals: m.decimals, logo: "", priceUsd: 0, bridgeable: false }] : [];
  }
  return rankSearch(all, s).slice(0, 60);
}

// ── Quotes ─────────────────────────────────────────────────────────────────────────────────

async function avnuOut(sell: string, buy: string, amountRaw: bigint): Promise<{ out: bigint; sellUsd?: number; buyUsd?: number; gasUsd?: number }> {
  const q = new URLSearchParams({ sellTokenAddress: sell, buyTokenAddress: buy, sellAmount: "0x" + amountRaw.toString(16), size: "1" });
  const j = await avnuFetch(`${AVNU_API}/swap/v3/quotes?${q}`, { cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) })
    .then((r) => (r.ok ? (r.json() as Promise<{ buyAmount?: string; sellAmountInUsd?: number; buyAmountInUsd?: number; gasFeesInUsd?: number }[]>) : [])).catch(() => []);
  const b = Array.isArray(j) ? j[0] : undefined;
  return { out: BigInt(b?.buyAmount ?? 0), sellUsd: b?.sellAmountInUsd, buyUsd: b?.buyAmountInUsd, gasUsd: b?.gasFeesInUsd };
}

export type Leg =
  /** STARKPad's 1% on the source EVM chain: a plain transfer to the fee wallet, first. */
  | { kind: "fee"; chainId: number; token: string; symbol: string; to: string; amount: string; decimals: number; bps?: number }
  /** STARKPad's 1% taken on Starknet from what arrived (routes paid from a deposit address). */
  | { kind: "snfee"; token: string; symbol: string; to: string; bps: number; amount: string }
  /** A swap / hop on the source chain (Relay, LI.FI or Jupiter). */
  | { kind: "src"; provider: Provider; fromChainId: number; toChainId: number; fromToken: string; toToken: string; fromSymbol: string; toSymbol: string; fromAmount: string; toAmount: string; toAmountMin: string; toDecimals: number; tool: string; seconds: number }
  | { kind: "layerswap"; network: string; sourceToken: string; destinationToken: string; amount: number; receive: number; seconds: number; refuel?: { amount: number; symbol: string } }
  | { kind: "avnu"; sell: string; buy: string; sellSymbol: string; buySymbol: string; amount: string; out: string }
  /** Circle CCTP: burn USDC on the source chain (fast or standard finality)... */
  | { kind: "cctp"; chainId: number; domain: number; usdc: string; amount: string; maxFee: string; mode: "fast" | "standard"; seconds: number }
  /** ...and its mint on Starknet: by the user's Starknet wallet, or the relayer when one runs. */
  | { kind: "cctpMint"; domain: number; relayer: boolean; seconds: number };

/** One line of a route's cost: a fee, network gas, a swap's spread, or value converted (gas top-up). */
export interface FeeLine { label: string; usd: number; kind: "fee" | "gas" | "swap" | "convert"; note?: string }
export interface Route { breakdown: FeeLine[]; id: string; legs: Leg[]; receive: string; receiveDecimals: number; receiveSymbol: string; inputUsd: number; outputUsd: number; feeUsd: number; seconds: number; signatures: number; tags: string[]; /** a step is signed on Starknet (a swap or fee there): needs a Starknet wallet */ starknetSigner: boolean }

export interface PlanRequest { from: unknown; token: unknown; amount: unknown; to: unknown; starknetAddress: unknown; evmAddress?: unknown; solanaAddress?: unknown; refuel?: unknown }

const MAJORS = ["USDC", "USDT", "USDT0", "USDC.e", "ETH", "WETH"];
const pairAddr = (t: BridgeToken) => t.contract ?? NATIVE_EVM;

export async function planRoutes(r: PlanRequest): Promise<{ routes: Route[]; target: RToken; platformFeeBps: number }> {
  const { list } = await sourceChains();
  const chain = list.find((c) => c.key === String(r.from ?? ""));
  if (!chain) throw bad("pick a chain");
  const amountStr = String(r.amount ?? "").trim().replace(/^\./, "0.").replace(/\.$/, "");
  if (!/^\d{1,15}(\.\d{1,18})?$/.test(amountStr) || !(Number(amountStr) > 0)) throw bad("enter an amount");
  const starknet = snAddress(r.starknetAddress);
  if (!starknet) throw bad("connect a Starknet wallet (or paste a Starknet address)");
  const evm = /^0x[0-9a-fA-F]{40}$/.test(String(r.evmAddress ?? "")) ? String(r.evmAddress) : DUMMY_EVM;
  const sol = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(r.solanaAddress ?? "")) ? String(r.solanaAddress) : DUMMY_SOL;
  const refuel = r.refuel === true;
  const tokens = await chainTokens(chain.key);
  const tokIn = String(r.token ?? "");
  const from =
    tokens.find((t) => t.address.toLowerCase() === tokIn.toLowerCase()) ??
    (chain.kind === "deposit" ? tokens.find((t) => t.symbol === tokIn) : undefined) ??
    (await chainTokens(chain.key, tokIn)).find((t) => t.address.toLowerCase() === tokIn.toLowerCase()) ??
    (chain.kind === "solana" ? (await jupiterSearch(tokIn)).find((t) => t.address === tokIn) : undefined);
  if (!from) throw bad("pick a token");
  if (from.decimals > 36 || from.decimals < 0) throw bad("that token can't be bridged");
  const sn = await starknetTokens();
  const target = sn.find((t) => t.address === snAddress(r.to)) ?? (await starknetTokens(String(r.to ?? ""))).find((t) => t.address === snAddress(r.to));
  if (!target) throw bad("pick what to receive on Starknet");
  const allPairs = await bridgePairs();
  const pairs = chain.lsNetwork ? allPairs.filter((p) => p.network === chain.lsNetwork) : [];
  const fee = feeConfig();
  const grossRaw = toRaw(amountStr, from.decimals);
  // EVM source with an EVM fee wallet: 1% off the top on the source chain. Otherwise (Solana,
  // deposit-address chains) the 1% is taken on Starknet from what arrives. A route that ends in
  // a swap on Starknet pays it there instead: that swap (planned with purpose "bridge-in", so at
  // this same bridge rate, not the 0.3% app swap fee) takes it, and the bridge never takes a second.
  const feeAtSource = fee.bps > 0 && chain.kind === "evm" && !!fee.evm;
  const sourceFeeRaw = feeAtSource ? feeOf(grossRaw, fee.bps) : 0n;
  const feeLabel = `Platform fee (${fee.bps / 100}%)`;
  const inputUsd = Number(amountStr) * from.priceUsd;
  const [targetUsd, strkUsd] = await Promise.all([
    target.priceUsd || (/^USD/.test(target.symbol) ? 1 : quoteUsd(target.address, target.decimals).catch(() => 0)),
    quoteUsd(STRK.address, 18).catch(() => 0),
  ]);

  // Candidates: what Layerswap moves into Starknet from this chain (or from a hub).
  type Cand = { src?: { toChain: number; toToken: string; toSymbol: string; toDecimals: number; price: number }; network: string; srcSym: string; dest: BridgeToken };
  const lands = (p: BridgePair) => snAddress(p.dest.contract ?? "") === target.address;
  const rankPair = (p: BridgePair) => (lands(p) ? 0 : 10) + (MAJORS.indexOf(p.src.symbol) === -1 ? 9 : MAJORS.indexOf(p.src.symbol));
  const isFrom = (p: BridgePair) => (chain.kind === "deposit" ? p.src.symbol === from.symbol : pairAddr(p.src).toLowerCase() === from.address.toLowerCase());
  const cands: Cand[] = [];
  const direct = pairs.filter(isFrom).sort((a, b) => rankPair(a) - rankPair(b)).slice(0, 2);
  for (const p of direct) cands.push({ network: p.network, srcSym: p.src.symbol, dest: p.dest });
  const swappable = chain.kind === "solana" || (chain.kind === "evm" && (chain.relay || chain.lifi));
  if (swappable && chain.lsNetwork && !(direct.length && direct.some(lands))) {
    // Swap first into the asset that bridges best: one alternative when a direct route exists,
    // two otherwise (each a different asset).
    const seen = new Set<string>();
    const alts = pairs.filter((p) => !isFrom(p) && (chain.kind !== "solana" || !!p.src.contract)).sort((a, b) => rankPair(a) - rankPair(b)).filter((p) => !seen.has(pairAddr(p.src)) && seen.add(pairAddr(p.src)));
    for (const p of alts.slice(0, direct.length ? 1 : 2)) cands.push({ src: { toChain: chain.chainId!, toToken: pairAddr(p.src), toSymbol: p.src.symbol, toDecimals: p.src.decimals, price: p.src.priceUsd }, network: p.network, srcSym: p.src.symbol, dest: p.dest });
  } else if (!chain.lsNetwork && swappable) {
    for (const h of HUBS) {
      const p = allPairs.find((x) => x.network === h.network && pairAddr(x.src).toLowerCase() === h.usdc.toLowerCase());
      if (p) cands.push({ src: { toChain: h.chainId, toToken: h.usdc, toSymbol: "USDC", toDecimals: 6, price: p.src.priceUsd || 1 }, network: h.network, srcSym: p.src.symbol, dest: p.dest });
    }
  }
  const cctpLaneHere = chain.kind === "evm" && chain.chainId ? await cctpLane(chain.chainId).catch(() => null) : null;
  if (!cands.length && !cctpLaneHere) throw bad(`${from.symbol} on ${chain.name} can't be bridged yet - pick ${pairs.map((p) => p.src.symbol).filter((x, i, a) => a.indexOf(x) === i).join(", ") || "another token"}`);

  // Network gas of the deposit transfer itself (on the source chain, or the hub after a hop).
  const depositGas = (onKey: string, nativeAsset: boolean) => depositGasUsd(onKey, nativeAsset).catch(() => 0);
  const errs: { e: Error & { code?: string; limit?: number }; c: Cand }[] = [];
  const built = await Promise.all(
    cands.map(async (c): Promise<Route | null> => {
      try {
        const legs: Leg[] = [];
        const bd: FeeLine[] = [];
        // Ends in a swap on Starknet: that swap takes the 1%, so none is taken here.
        const feeInSwap = fee.bps > 0 && !!c.dest.contract && snAddress(c.dest.contract) !== target.address;
        const srcFeeRaw = feeInSwap ? 0n : sourceFeeRaw;
        const inRaw = grossRaw - srcFeeRaw;
        // STARKPad's 1% on the source chain is sent AFTER the deposit: if anything before it
        // fails or is cancelled, no fee is taken.
        const feeLeg: Leg | null = srcFeeRaw > 0n ? { kind: "fee", chainId: chain.chainId!, token: from.address, symbol: from.symbol, to: fee.evm, amount: srcFeeRaw.toString(), decimals: from.decimals, bps: fee.bps } : null;
        let bridgeAmount = rawTo6(inRaw, from.decimals);
        if (c.src) {
          const q = await srcQuote({ fromChain: chain.chainId!, toChain: c.src.toChain, fromToken: from.address, toToken: c.src.toToken, fromAmount: inRaw.toString(), address: chain.kind === "solana" ? sol : evm }, c.src.toDecimals);
          legs.push({ kind: "src", provider: q.provider, fromChainId: chain.chainId!, toChainId: c.src.toChain, fromToken: from.address, toToken: c.src.toToken, fromSymbol: from.symbol, toSymbol: c.src.toSymbol, fromAmount: inRaw.toString(), toAmount: q.toAmount, toAmountMin: q.toAmountMin, toDecimals: q.toDecimals, tool: q.tool, seconds: q.seconds });
          bridgeAmount = rawTo6(BigInt(q.toAmountMin), q.toDecimals);
          const inUsd = q.usd?.in ?? (Number(inRaw) / 10 ** from.decimals) * from.priceUsd;
          const outUsd = q.usd?.out ?? (Number(BigInt(q.toAmount)) / 10 ** q.toDecimals) * c.src.price;
          const where = c.src.toChain === chain.chainId ? chain.name : "the hop";
          const PN = { relay: "Relay", kyber: "KyberSwap", lifi: "LI.FI", jup: "Jupiter" }[q.provider];
          if (inUsd > 0 && outUsd > 0) bd.push({ label: c.src.toChain === chain.chainId ? `Swap ${from.symbol} → ${c.src.toSymbol} on ${chain.name} (${PN})` : `Move to ${c.network === "BASE_MAINNET" ? "Base" : "Arbitrum"} as USDC (${PN})`, usd: Math.max(0, inUsd - outUsd), kind: "swap", note: q.usd?.fee ? `includes ${PN}'s fee $${q.usd.fee.toFixed(4)}; the rest is the market price` : "market price and pool fees" });
          // The route is quoted from the swap's guaranteed MINIMUM: the gap to the expected fill.
          const guard = outUsd * (1 - Number(BigInt(q.toAmountMin)) / Math.max(1, Number(BigInt(q.toAmount))));
          if (guard > 0.0005) bd.push({ label: "Price protection on the swap (max slippage)", usd: guard, kind: "swap", note: "worst case: usually most of it arrives too" });
          if (q.usd?.gas) bd.push({ label: `Network gas for the swap on ${chain.name}`, usd: q.usd.gas, kind: "gas" });
          if (q.usd?.topup) bd.push({ label: `Gas brought along for the deposit on ${where}`, usd: q.usd.topup, kind: "convert", note: "arrives as ETH in your wallet there" });
        }
        const bq = await bridgeQuote({ direction: "in", network: c.network, sourceToken: c.srcSym, destinationToken: c.dest.symbol, amount: bridgeAmount, starknetAddress: starknet, refuel });
        legs.push({ kind: "layerswap", network: c.network, sourceToken: c.srcSym, destinationToken: c.dest.symbol, amount: bridgeAmount, receive: bq.receive, seconds: bq.seconds, refuel: bq.refuel });
        if (feeLeg) legs.push(feeLeg);
        if (feeLeg) bd.unshift({ label: feeLabel, usd: (Number(srcFeeRaw) / 10 ** from.decimals) * from.priceUsd, kind: "fee" });
        if (chain.kind === "evm") {
          // A native-coin deposit is a plain send (21k gas); a token deposit is a transfer (~65k).
          const nativeDeposit = !allPairs.find((x) => x.network === c.network && x.src.symbol === c.srcSym)?.src.contract;
          const g = await depositGas(c.src && c.src.toChain !== chain.chainId ? c.network : chain.key, nativeDeposit);
          if (g > 0) bd.push({ label: `Network gas for the deposit`, usd: g, kind: "gas", note: "estimate at the current gas price" });
        }
        {
          const perUnit = bq.fee > 0 ? bq.feeUsd / bq.fee : 0;
          bd.push({ label: "Layerswap bridge fee", usd: bq.feeUsd, kind: "fee", note: bq.serviceFee !== undefined && perUnit ? `service $${(bq.serviceFee * perUnit).toFixed(4)} + network $${((bq.networkFee ?? 0) * perUnit).toFixed(4)}` : undefined });
          if (bq.refuel) bd.push({ label: `Gas on arrival: ${bq.refuel.amount.toFixed(3)} ${bq.refuel.symbol}`, usd: bq.refuel.usd ?? bq.refuel.amount * strkUsd, kind: "convert", note: "taken from the amount and paid to you as STRK for Starknet gas" });
        }
        const arrived = c.dest;
        let receive = BigInt(Math.floor(bq.receive * 10 ** Math.min(arrived.decimals, 9))) * 10n ** BigInt(Math.max(0, arrived.decimals - 9));
        let receiveDecimals = arrived.decimals;
        if (!arrived.contract) return null;
        if (snAddress(arrived.contract) !== target.address) {
          const av = await avnuOut(snAddress(arrived.contract), target.address, receive);
          const out = av.out;
          if (out <= 0n) throw bad(`no Starknet market from ${arrived.symbol} to ${target.symbol}`);
          legs.push({ kind: "avnu", sell: snAddress(arrived.contract), buy: target.address, sellSymbol: arrived.symbol, buySymbol: target.symbol, amount: receive.toString(), out: out.toString() });
          if (av.sellUsd && av.buyUsd) bd.push({ label: `Swap ${arrived.symbol} → ${target.symbol} on Starknet (AVNU)`, usd: Math.max(0, av.sellUsd - av.buyUsd), kind: "swap", note: "market price and pool fees" });
          if (av.gasUsd) bd.push({ label: "Starknet gas for that swap", usd: av.gasUsd, kind: "gas", note: "paid in STRK" });
          receive = out;
          receiveDecimals = target.decimals;
          if (feeInSwap) {
            const cut = feeOf(out, fee.bps);
            bd.unshift({ label: feeLabel, usd: (Number(cut) / 10 ** target.decimals) * (targetUsd || 0), kind: "fee", note: "taken by the swap on Starknet (the only STARKPad fee on this route)" });
            receive -= cut;
          }
        }
        if (fee.bps > 0 && !feeAtSource && !feeInSwap) {
          const cut = feeOf(receive, fee.bps);
          legs.push({ kind: "snfee", token: target.address, symbol: target.symbol, to: fee.starknet, bps: fee.bps, amount: cut.toString() });
          bd.unshift({ label: feeLabel, usd: (Number(cut) / 10 ** target.decimals) * (targetUsd || 0), kind: "fee" });
          receive -= cut;
        }
        const outUnits = Number(receive) / 10 ** receiveDecimals;
        // The gas "refuel" arrives as STRK in the same wallet: it's value received, not a fee.
        const refuelUsd = bq.refuel && /STRK/i.test(bq.refuel.symbol) ? bq.refuel.amount * strkUsd : 0;
        const src = legs.find((l) => l.kind === "src") as Extract<Leg, { kind: "src" }> | undefined;
        return {
          id: legs.map((l) => (l.kind === "src" ? `${l.provider}-${l.toChainId}-${l.toSymbol}` : l.kind === "layerswap" ? `ls-${l.network}-${l.sourceToken}-${l.destinationToken}` : l.kind)).join("+"),
          legs, breakdown: bd, receive: receive.toString(), receiveDecimals, receiveSymbol: target.symbol, inputUsd, outputUsd: targetUsd ? outUnits * targetUsd + refuelUsd : 0, feeUsd: 0,
          seconds: legs.reduce((s, l) => s + (l.kind === "avnu" || l.kind === "fee" || l.kind === "snfee" ? 3 : l.seconds), 0),
          signatures: legs.length + (src && src.provider !== "jup" && chain.kind === "evm" && !/^0x0{40}$/i.test(from.address) ? 1 : 0), tags: [],
          starknetSigner: legs.some((l) => l.kind === "avnu" || l.kind === "snfee"),
        };
      } catch (e) {
        errs.push({ e: e as Error, c });
        return null;
      }
    }),
  );
  // Circle CCTP routes (USDC burned here, minted natively on Starknet): no bridge fee at all.
  const cctp = cctpLaneHere ? await cctpRoutes({ chain, lane: cctpLaneHere, from, grossRaw, sourceFeeRaw, fee, starknet, evm, target, targetUsd, inputUsd }).catch((e) => (errs.push({ e, c: { network: "CCTP", srcSym: "USDC", dest: { symbol: "USDC", decimals: 6, contract: SN_USDC, logo: "", priceUsd: 1 } } }), [])) : [];
  let ok = [...built.filter((x): x is Route => !!x), ...cctp];
  if (!ok.length) throw explain(errs, from.symbol, chain.name, target.symbol);
  // A route landing far less than the best one is a trap (a thin pool, a huge price impact):
  // never offer it.
  // Judged by what each route is WORTH on arrival (the STRK gas top-up counts as received), so a
  // small transfer's top-up doesn't make an honest route look like a trap.
  const worth = (r: Route) => (r.outputUsd > 0 ? r.outputUsd : 0);
  const priced = ok.every((r) => worth(r) > 0);
  const top = ok.reduce((m, r) => (BigInt(r.receive) > m ? BigInt(r.receive) : m), 0n);
  const topUsd = Math.max(...ok.map(worth));
  ok = ok.filter((r) => (priced ? worth(r) >= topUsd * 0.9 : BigInt(r.receive) * 100n >= top * 90n));
  // Value the output by the best route's own exchange rate when no price is known.
  const best = ok.reduce((a, b) => (BigInt(b.receive) > BigInt(a.receive) ? b : a));
  for (const x of ok) {
    if (!x.outputUsd && best.inputUsd && best.outputUsd) x.outputUsd = (Number(x.receive) / Number(best.receive)) * best.outputUsd;
    const itemised = x.breakdown.filter((l) => l.kind !== "convert").reduce((a, l) => a + l.usd, 0);
    x.feeUsd = itemised > 0 ? itemised : x.outputUsd && x.inputUsd ? Math.max(0, x.inputUsd - x.outputUsd) : 0;
  }
  // Most received first (the lowest total fee); routes less than a cent apart count as equal and
  // the faster leads, so a free 18-minute route isn't the default over a 40-second one to save
  // a fraction of a cent - but it is as soon as it saves real money.
  const near = (a: Route, b: Route) => (a.outputUsd > 0 && b.outputUsd > 0 ? Math.abs(a.outputUsd - b.outputUsd) < 0.01 : BigInt(a.receive) === BigInt(b.receive));
  ok.sort((a, b) => (near(a, b) ? a.seconds - b.seconds : BigInt(b.receive) > BigInt(a.receive) ? 1 : -1));
  ok.reduce((m, r) => (BigInt(r.receive) > BigInt(m.receive) ? r : m)).tags.push("Best price");
  const fastest = ok.reduce((a, b) => (b.seconds < a.seconds ? b : a));
  if (ok.length > 1) fastest.tags.push("Fastest");
  return { routes: ok.slice(0, 4), target, platformFeeBps: fee.bps };
}

/** The one reason worth showing when no route worked: a limit beats "busy" beats the rest. */
function explain(errs: { e: Error & { code?: string; limit?: number }; c: { src?: unknown; srcSym: string } }[], sym: string, chainName: string, targetSym: string): Error {
  const lim = errs.find((x) => x.e.code === "LESS_THAN_MIN_ERROR") ?? errs.find((x) => x.e.code === "GREATER_THAN_MAX_ERROR" || x.e.code === "MORE_THAN_MAX_ERROR");
  if (lim) {
    const small = lim.e.code === "LESS_THAN_MIN_ERROR";
    const what = lim.c.src ? `${lim.e.limit} ${lim.c.srcSym} (after swapping your ${sym})` : `${lim.e.limit} ${lim.c.srcSym}`;
    return bad(small ? `too small to bridge - the minimum is ${what}` : `too large to bridge in one go - the maximum is ${what}`);
  }
  const busy = errs.find((x) => (x.e as { status?: number }).status === 503);
  if (busy) return bad(busy.e.message, 503);
  const swap = errs.find((x) => /^swap: /.test(x.e.message));
  if (swap) return bad(`no swap from ${sym} on ${chainName} right now (${swap.e.message.replace(/^swap: /, "")}) - try another token or amount`);
  return bad(`no route from ${sym} on ${chainName} to ${targetSym} right now - try another token or amount`);
}

function toRaw(v: string, decimals: number): bigint {
  const [w, f = ""] = v.split(".");
  return BigInt(w) * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}

// ── A source leg's transactions (fetched fresh, CHECKED) and its progress ──────────────────────
export const srcLeg = (l: Parameters<typeof srcLegTx>[0]) => srcLegTx(l, lifiDiamond);
export { srcStatus };

// ── The sender's balance on the source chain (so the form never offers more than they hold) ──

const SOL_NATIVE_ID = "11111111111111111111111111111111";
async function rpcCall<T>(urls: string[], method: string, params: unknown[]): Promise<T> {
  let last: unknown = null;
  for (const u of urls) {
    try {
      const r = await fetch(u, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(6000) });
      const j = (await r.json()) as { result?: T; error?: { message?: string } };
      if (j.error || j.result === undefined) throw new Error(j.error?.message ?? "no result");
      return j.result;
    } catch (e) {
      last = e;
    }
  }
  throw bad(`couldn't read the balance right now (${String((last as Error)?.message ?? last).slice(0, 60)})`, 503);
}

/** The chain's gas price, cached 15 s per chain (every open bridge tab polls its balance). */
const gpCache = new Map<string, { at: number; p: Promise<string> }>();
function gasPriceOf(key: string, urls: string[]): Promise<string> {
  const hit = gpCache.get(key);
  if (hit && Date.now() - hit.at < 15_000) return hit.p;
  const p = rpcCall<string>(urls, "eth_gasPrice", []).catch(() => "0x0");
  gpCache.set(key, { at: Date.now(), p });
  if (gpCache.size > 200) gpCache.delete(gpCache.keys().next().value!);
  return p;
}

/**
 * `owner`'s balance of `token` on a source chain, raw units, plus (native coin) how much to keep
 * back for gas: the chain's gas price x ~1.2M gas (an approval, a swap and the deposit, with room).
 * Also the gas coin's balance and the live gas price (`gasRaw`, `gasPriceRaw`), so the form can
 * size the reserve to the route actually picked and say when the wallet can't pay its gas.
 */
export async function sourceBalance(p: { chain: unknown; token: unknown; owner: unknown }): Promise<{ raw: string; gasReserveRaw: string; gasRaw: string | null; gasPriceRaw: string; gasDecimals: number }> {
  const { list } = await sourceChains();
  const c = list.find((x) => x.key === String(p.chain ?? ""));
  if (!c) throw bad("unknown chain");
  const token = String(p.token ?? "");
  const owner = String(p.owner ?? "");
  if (c.kind === "evm") {
    if (!/^0x[0-9a-fA-F]{40}$/.test(owner) || !/^0x[0-9a-fA-F]{40}$/.test(token)) throw bad("bad address");
    // Local e2e on an anvil fork: BRIDGE_TEST_RPC_<chainId> (never honoured in production).
    const test = process.env.NODE_ENV !== "production" ? process.env[`BRIDGE_TEST_RPC_${c.chainId}`] : undefined;
    const urls = test ? [test] : c.rpc.length ? c.rpc : [];
    if (!urls.length) throw bad("no public node for that chain", 503);
    const gpP = gasPriceOf(`${c.key}:${test ? "t" : ""}`, urls);
    if (/^0x0{40}$/i.test(token) || /^0xe{40}$/i.test(token)) {
      const [bal, gp] = await Promise.all([rpcCall<string>(urls, "eth_getBalance", [owner, "latest"]), gpP]);
      return { raw: BigInt(bal).toString(), gasReserveRaw: ((BigInt(gp) * 1_200_000n * 12n) / 10n).toString(), gasRaw: BigInt(bal).toString(), gasPriceRaw: BigInt(gp).toString(), gasDecimals: 18 };
    }
    const data = "0x70a08231" + owner.slice(2).toLowerCase().padStart(64, "0");
    // The token balance must be read; the gas coin's is a hint (null = unread, never "0").
    const [r, gas, gp] = await Promise.all([rpcCall<string>(urls, "eth_call", [{ to: token, data }, "latest"]), rpcCall<string>(urls, "eth_getBalance", [owner, "latest"]).catch(() => null), gpP]);
    return { raw: (r === "0x" ? 0n : BigInt(r)).toString(), gasReserveRaw: "0", gasRaw: gas === null ? null : BigInt(gas).toString(), gasPriceRaw: BigInt(gp).toString(), gasDecimals: 18 };
  }
  if (c.kind === "solana") {
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(owner) || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(token)) throw bad("bad address");
    if (token === SOL_NATIVE_ID) {
      const r = await rpcCall<{ value: number }>(SOL_RPCS(), "getBalance", [owner]);
      return { raw: String(r.value), gasReserveRaw: String(10_000_000), gasRaw: String(r.value), gasPriceRaw: "0", gasDecimals: 9 }; // 0.01 SOL: fees + new token accounts
    }
    const [r, sol] = await Promise.all([
      rpcCall<{ value: { account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }[] }>(SOL_RPCS(), "getTokenAccountsByOwner", [owner, { mint: token }, { encoding: "jsonParsed" }]),
      rpcCall<{ value: number }>(SOL_RPCS(), "getBalance", [owner]).catch(() => null),
    ]);
    const total = r.value.reduce((s, a) => s + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n);
    return { raw: total.toString(), gasReserveRaw: "0", gasRaw: sol === null ? null : String(sol.value), gasPriceRaw: "0", gasDecimals: 9 };
  }
  throw bad("balances aren't read for deposit-address chains");
}

// ── Gas for a plain deposit transfer, in USD (cached 60 s per chain) ──────────────────────────
const gasCache = new Map<string, { at: number; usd: number }>();
export async function depositGasUsd(chainKey: string, native: boolean): Promise<number> {
  const k = `${chainKey}:${native}`;
  const hit = gasCache.get(k);
  if (hit && Date.now() - hit.at < 60_000) return hit.usd;
  const { list } = await sourceChains();
  const c = list.find((x) => x.key === chainKey);
  if (!c || c.kind !== "evm" || !c.rpc.length) return 0;
  const toks = await chainTokens(c.key).catch(() => [] as RToken[]);
  const nativePrice = toks.find((t) => /^0x0{40}$/i.test(t.address))?.priceUsd ?? 0;
  if (!nativePrice) return 0;
  const gp = await rpcCall<string>(c.rpc, "eth_gasPrice", []).catch(() => "0x0");
  const usd = (Number(BigInt(gp)) * (native ? 21_000 : 65_000) / 1e18) * nativePrice;
  gasCache.set(k, { at: Date.now(), usd });
  return usd;
}

// ── Circle CCTP routes into Starknet ───────────────────────────────────────────────────────────
type CctpCtx = {
  chain: SourceChain; lane: { id: number; domain: number; usdc: string; name: string }; from: RToken; grossRaw: bigint; sourceFeeRaw: bigint;
  fee: { bps: number; evm: string; starknet: string }; starknet: string; evm: string; target: RToken; targetUsd: number; inputUsd: number;
};
/**
 * USDC on a CCTP chain (or any token swapped into it there) burned and minted as native USDC on
 * Starknet. Offered only when the mint can actually be submitted: the recipient's own Starknet
 * account is deployed and holds gas, or a relayer is configured. Otherwise a burn could sit
 * unminted, so the route isn't shown at all.
 */
async function cctpRoutes(x: CctpCtx): Promise<Route[]> {
  const relayer = relayerConfigured();
  if (!relayer && !(await canSelfMint(x.starknet))) return [];
  const [fees, mintStrkUsd] = await Promise.all([cctpFees(x.lane.domain), quoteUsd(STRK.address, 18).catch(() => 0.1)]);
  const direct = x.from.address.toLowerCase() === x.lane.usdc.toLowerCase();
  const out: Route[] = [];
  const modes: ("fast" | "standard")[] = direct ? ["fast", "standard"] : ["fast"];
  // ONE STARKPad fee: the Starknet swap's own when the route ends in one, else on the source
  // chain, else (no EVM fee wallet) on Starknet from what is minted.
  const feeInSwap = x.fee.bps > 0 && x.target.address !== SN_USDC;
  const srcFeeRaw = feeInSwap ? 0n : x.sourceFeeRaw;
  const fromRaw = x.grossRaw - srcFeeRaw;
  const feeLabel = `Platform fee (${x.fee.bps / 100}%)`;
  // Swap first into the chain's USDC when the token isn't USDC (same-chain, best keyless router).
  let usdcRaw = fromRaw;
  let srcLeg: Leg | null = null;
  const pre: FeeLine[] = [];
  if (!direct) {
    if (!(x.chain.relay || x.chain.lifi)) return [];
    const q = await srcQuote({ fromChain: x.chain.chainId!, toChain: x.chain.chainId!, fromToken: x.from.address, toToken: x.lane.usdc, fromAmount: fromRaw.toString(), address: x.evm }, 6);
    srcLeg = { kind: "src", provider: q.provider, fromChainId: x.chain.chainId!, toChainId: x.chain.chainId!, fromToken: x.from.address, toToken: x.lane.usdc, fromSymbol: x.from.symbol, toSymbol: "USDC", fromAmount: fromRaw.toString(), toAmount: q.toAmount, toAmountMin: q.toAmountMin, toDecimals: 6, tool: q.tool, seconds: q.seconds };
    usdcRaw = BigInt(q.toAmountMin);
    const PN = { relay: "Relay", kyber: "KyberSwap", lifi: "LI.FI", jup: "Jupiter" }[q.provider];
    const inUsd = q.usd?.in ?? (Number(fromRaw) / 10 ** x.from.decimals) * x.from.priceUsd;
    const outUsd = q.usd?.out ?? Number(q.toAmount) / 1e6;
    if (inUsd > 0 && outUsd > 0) pre.push({ label: `Swap ${x.from.symbol} → USDC on ${x.chain.name} (${PN})`, usd: Math.max(0, inUsd - outUsd), kind: "swap", note: "market price and pool fees" });
    const guard = (Number(BigInt(q.toAmount) - BigInt(q.toAmountMin)) / 1e6);
    if (guard > 0.0005) pre.push({ label: "Price protection on the swap (max slippage)", usd: guard, kind: "swap", note: "worst case: usually most of it arrives too" });
    if (q.usd?.gas) pre.push({ label: `Network gas for the swap on ${x.chain.name}`, usd: q.usd.gas, kind: "gas" });
  }
  const burnGas = await depositGasUsd(x.chain.key, false).then((g) => (g * 120_000) / 65_000).catch(() => 0);
  for (const mode of modes) {
    const bps = mode === "fast" ? fees.fast : fees.standard;
    const maxFee = cctpMaxFee(usdcRaw, bps);
    if (maxFee >= usdcRaw) continue;
    const legs: Leg[] = [];
    if (srcLeg) legs.push(srcLeg);
    const seconds = mode === "fast" ? 40 : 1_100;
    legs.push({ kind: "cctp", chainId: x.chain.chainId!, domain: x.lane.domain, usdc: x.lane.usdc, amount: usdcRaw.toString(), maxFee: maxFee.toString(), mode, seconds });
    legs.push({ kind: "cctpMint", domain: x.lane.domain, relayer, seconds: 15 });
    if (srcFeeRaw > 0n) legs.push({ kind: "fee", chainId: x.chain.chainId!, token: x.from.address, symbol: x.from.symbol, to: x.fee.evm, amount: srcFeeRaw.toString(), decimals: x.from.decimals, bps: x.fee.bps });
    const bd: FeeLine[] = [];
    if (srcFeeRaw > 0n) bd.push({ label: feeLabel, usd: (Number(srcFeeRaw) / 10 ** x.from.decimals) * x.from.priceUsd, kind: "fee" });
    bd.push(...pre);
    bd.push({ label: mode === "fast" ? `Circle CCTP fee (fast, ${bps} bps)` : "Circle CCTP fee (standard: free)", usd: Number(maxFee) / 1e6, kind: "fee", note: mode === "fast" ? "the most Circle can take; often less" : "no bridge fee at all, ~15-20 min" });
    if (burnGas > 0) bd.push({ label: `Network gas for the burn on ${x.chain.name}`, usd: burnGas, kind: "gas", note: "estimate at the current gas price" });
    bd.push(relayer ? { label: "Starknet gas for the mint", usd: 0, kind: "gas", note: "paid by the relayer" } : { label: "Starknet gas for the mint (~0.11 STRK)", usd: 0.11 * mintStrkUsd, kind: "gas", note: "paid in STRK from your Starknet wallet" });
    let receive = usdcRaw - maxFee;
    let receiveDecimals = 6;
    if (x.target.address !== SN_USDC) {
      const av = await avnuOut(SN_USDC, x.target.address, receive);
      if (av.out <= 0n) continue;
      legs.push({ kind: "avnu", sell: SN_USDC, buy: x.target.address, sellSymbol: "USDC", buySymbol: x.target.symbol, amount: receive.toString(), out: av.out.toString() });
      if (av.sellUsd && av.buyUsd) bd.push({ label: `Swap USDC → ${x.target.symbol} on Starknet (AVNU)`, usd: Math.max(0, av.sellUsd - av.buyUsd), kind: "swap", note: "market price and pool fees" });
      if (av.gasUsd) bd.push({ label: "Starknet gas for that swap", usd: av.gasUsd, kind: "gas", note: "paid in STRK" });
      receive = av.out;
      receiveDecimals = x.target.decimals;
      if (feeInSwap) {
        const cut = feeOf(av.out, x.fee.bps);
        bd.unshift({ label: feeLabel, usd: (Number(cut) / 10 ** x.target.decimals) * (x.targetUsd || 0), kind: "fee", note: "taken by the swap on Starknet (the only STARKPad fee on this route)" });
        receive -= cut;
      }
    } else if (x.fee.bps > 0 && !x.fee.evm) {
      // No EVM fee wallet: the 1% is taken on Starknet from the minted USDC.
      const cut = feeOf(receive, x.fee.bps);
      legs.push({ kind: "snfee", token: SN_USDC, symbol: "USDC", to: x.fee.starknet, bps: x.fee.bps, amount: cut.toString() });
      bd.unshift({ label: feeLabel, usd: Number(cut) / 1e6, kind: "fee" });
      receive -= cut;
    }
    const outUnits = Number(receive) / 10 ** receiveDecimals;
    out.push({
      id: `cctp-${x.lane.domain}-${mode}${srcLeg ? "-swap" : ""}${x.target.address !== SN_USDC ? "-avnu" : ""}`,
      legs, breakdown: bd, receive: receive.toString(), receiveDecimals, receiveSymbol: x.target.symbol, inputUsd: x.inputUsd,
      outputUsd: x.targetUsd ? outUnits * x.targetUsd : 0, feeUsd: 0,
      seconds: legs.reduce((a, l) => a + ("seconds" in l ? l.seconds : 3), 0),
      signatures: legs.length + 1, tags: mode === "standard" ? ["Zero bridge fee"] : ["Circle CCTP"],
      starknetSigner: !relayer || legs.some((l) => l.kind === "avnu" || l.kind === "snfee"),
    });
  }
  return out;
}
