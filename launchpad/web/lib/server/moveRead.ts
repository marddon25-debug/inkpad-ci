import "server-only";
import { aptosTapeCurrent, aptosTapeRead, aptosTradeCounter } from "./aptos/tradeGate";
import { CHAINS, type LaunchpadChain, type MoveConfig } from "../chains";
import type { TokenSummary, Trade } from "./read";
import {
  aptosAddress, aptosMarket, aptosMarketFigures, aptosMarkets, aptosModulesOf, aptosTrades, mergeAptosModuleMarkets,
  type AptosLaunchpadConfig, type AptosMarketView, type AptosModuleRef,
} from "../move/aptosLaunchpad";
import { suiMarket, suiMarketFigures, suiMarkets, suiTrades, type SuiLaunchpadConfig, type SuiMarketView } from "../move/suiLaunchpad";
import { aptosTradeToTrade, suiTradeToTrade } from "../move/moveTrades";
import { UNREAD_QUOTE_USD } from "../unread";
import { aptosHolders, aptosOwnerBalances, aptosOwnerBalancesByView, suiAddressBalances, suiHolders, type MoveHolders } from "../move/moveHolders";

// Live reads for the UniPad Move launchpads (contracts/{aptos,sui}/pad_launch): every market
// a creator has launched, read keyless from the chain and returned in the same TokenSummary shape
// the EVM feed emits, so the cards, the feed and the token page render them with no special case.
//
// Aptos: one `markets(offset, limit)` view per launchpad module returns every market with its full
// state; a network may carry LEGACY modules (a v2 module kept next to a v3 one), whose markets are
// merged into the feed, each tagged with its module (`moveModule`).
// Sui: see lib/move/suiLaunchpad.ts.

const CACHE_MS = 6000;
// A read that fails is not proof the markets are gone (GraphQL soft errors, Aptos 429s). Serve
// the last good snapshot, but only for this long: past it, a network reset really did happen.
const HARD_STALE_MS = 600_000;
// `ok` = this entry is either a fresh read or a still-trusted snapshot; false = the chain did not
// answer and there is nothing trusted to show, which the feed must report rather than print empty.
const cache = new Map<string, { at: number; data: TokenSummary[]; goodAt: number; ok: boolean }>();
const usdCache = new Map<string, { at: number; usd: number }>();
const usdFail = new Map<string, number>();
// Last-resort round-number USD so a cold CoinGecko outage yields a plausible figure, not $0.
const NATIVE_ANCHOR: Record<string, number> = { sui: 3, aptos: 5 };

async function nativeUsdInfo(vm: "sui" | "aptos"): Promise<{ usd: number; live: boolean }> {
  const id = vm === "sui" ? "sui" : "aptos";
  const hit = usdCache.get(id);
  if (hit && Date.now() - hit.at < 300_000) return { usd: hit.usd, live: true };
  if (Date.now() - (usdFail.get(id) ?? 0) < 60_000) return { usd: hit?.usd ?? NATIVE_ANCHOR[vm], live: false };
  try {
    const r = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=usd`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(4000),
      cache: "no-store",
    });
    const j = (await r.json()) as Record<string, { usd?: number }>;
    const usd = Number(j?.[id]?.usd ?? 0);
    if (usd > 0) {
      usdCache.set(id, { at: Date.now(), usd });
      return { usd, live: true };
    }
  } catch {
    /* fall through to the fail path */
  }
  usdFail.set(id, Date.now());
  return { usd: hit?.usd ?? NATIVE_ANCHOR[vm], live: false };
}

/** USD per SUI/APT for a chain: mainnet only (test-network coins have no price). `live: false`
 *  means the figure is a fallback, which a page must say. */
export async function moveNativeUsd(chainKey: string): Promise<{ usd: number; live: boolean }> {
  const c = CHAINS.find((chain) => chain.key === chainKey);
  if (!c || c.kind !== "move" || !c.move || c.move.network !== "mainnet") return { usd: 0, live: false };
  return nativeUsdInfo(c.move.vm);
}

/** The Aptos launchpad config of a chain; `moduleAddress` picks one of its modules (current by default). */
export function aptosConfigOf(m: MoveConfig | undefined, moduleAddress?: string): AptosLaunchpadConfig | null {
  if (!m || m.vm !== "aptos" || !m.moduleAddress) return null;
  const mod = moduleAddress ? aptosModulesOf(m).find((x) => x.moduleAddress === aptosAddress(moduleAddress)) : aptosModulesOf(m)[0];
  if (!mod) return null;
  return { rpcUrl: m.rpcUrl, moduleAddress: mod.moduleAddress, module: m.module, decimals: m.decimals, nativeDecimals: m.nativeDecimals, abi: mod.abi };
}

/** Runs one Aptos read against each server endpoint in turn and returns the first answer. A Move
 *  abort ("not a market") fails on every endpoint too, so it still ends as an error. */
async function aptosRead<T>(m: MoveConfig, fn: (cfg: AptosLaunchpadConfig) => Promise<T>, moduleAddress?: string): Promise<T> {
  const base = aptosConfigOf(m, moduleAddress);
  if (!base) throw new Error("not an Aptos launchpad");
  const urls = m.readRpcUrls?.length ? m.readRpcUrls : [m.rpcUrl];
  let last: unknown = null;
  for (const rpcUrl of urls) {
    try {
      return await fn({ ...base, rpcUrl });
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

/** USD per native coin. Test-network coins have no price: their figures stay in SUI/APT. On
 *  mainnet `live: false` marks a fallback figure: the summaries then carry UNREAD_QUOTE_USD, so a
 *  card says the dollar figure is not current instead of printing a constant as a price. */
function usdFor(m: MoveConfig): Promise<{ usd: number; live: boolean }> {
  return m.network === "mainnet" ? nativeUsdInfo(m.vm) : Promise.resolve({ usd: 0, live: true });
}

export function suiConfigOf(m: MoveConfig | undefined): SuiLaunchpadConfig | null {
  if (!m || m.vm !== "sui" || !m.packageId || !m.launchpadObject || !m.graphqlUrl) return null;
  return {
    network: m.network, graphqlUrl: m.graphqlUrl, rpcUrl: m.rpcUrl, packageId: m.packageId,
    launchpadObject: m.launchpadObject, decimals: m.decimals, nativeDecimals: m.nativeDecimals,
  };
}

const safeHttp = (u: string) => (/^https:\/\/[^\s"'<>]+$/i.test(u) ? u : "");
const safeImage = (u: string) => (/^(https:\/\/|ipfs:\/\/|ar:\/\/)[^\s"'<>]+$/i.test(u) ? u.replace(/^ipfs:\/\//i, "https://ipfs.io/ipfs/") : "");

interface Figures {
  priceNative: number;
  mcapNative: number;
  realNative: number;
  progressBps: number;
  graduated: boolean;
  feeBps: number;
  createdAt: number;
}

function summary(
  c: LaunchpadChain,
  f: Figures,
  id: { address: string; coinType?: string; moveModule?: string; name: string; symbol: string; description: string; creator: string; icon: string; website: string; launchPrice?: number },
  usdInfo: { usd: number; live: boolean },
): TokenSummary {
  const usd = usdInfo.usd;
  return {
    address: id.address,
    ...(id.coinType ? { coinType: id.coinType } : {}),
    ...(id.moveModule ? { moveModule: id.moveModule } : {}),
    name: id.name,
    symbol: id.symbol,
    description: id.description || `${id.name} launched on UniPad (${c.label}). It trades on a bonding curve and graduates into a pool whose liquidity is locked forever.`,
    creator: id.creator,
    mode: "CURVE",
    graduated: f.graduated,
    pool: id.address,
    priceBase: f.priceNative,
    mcapBase: f.mcapNative,
    priceUsd: f.priceNative * usd,
    mcapUsd: f.mcapNative * usd,
    progressBps: f.progressBps,
    realBase: f.realNative,
    createdAt: f.createdAt,
    // Launch price -> now: the card's change chip reads "since launch" instead of a permanent "new".
    spark: id.launchPrice && id.launchPrice > 0 && f.priceNative > 0 ? [id.launchPrice, f.priceNative] : [],
    category: "meme",
    taxBps: f.feeBps,
    tradeFee: true,
    launchTaxBps: 0,
    launchTaxDurationSec: 0,
    currentTaxBps: f.feeBps,
    launchTaxLeftSec: 0,
    launchTaxVolumeLeft: 0,
    // The pool's liquidity has no withdrawal path at all, which is what "burn" means to the cards.
    lpMode: "burn",
    gradV2: false,
    sector: "meme",
    utilityUrl: "",
    utilityLive: "none",
    quote: "", // TokenSummary.quote is a pairing-asset ADDRESS; a native-SUI/APT market has none
    quoteSymbol: c.nativeSymbol,
    socials: id.website ? { website: id.website } : {},
    pitch: "",
    logo: safeImage(id.icon),
    lockUnlockTime: 0,
    vault: "",
    devHoldsBps: 0,
    kyc: false,
    unread: usdInfo.live ? [] : [UNREAD_QUOTE_USD],
  } as TokenSummary;
}

/** The price a market opened at: its launch-time virtual reserves, native per whole token. */
function launchPriceOf(vn: unknown, vt: unknown, decimals: number, nativeDecimals: number): number {
  const n = Number(vn ?? 0) / 10 ** nativeDecimals;
  const t = Number(vt ?? 0) / 10 ** decimals;
  return n > 0 && t > 0 ? n / t : 0;
}

function aptosSummary(c: LaunchpadChain, cfg: AptosLaunchpadConfig, m: AptosMarketView, usd: { usd: number; live: boolean }): TokenSummary {
  const f = aptosMarketFigures(m, cfg);
  return summary(c, f, {
    address: String(m.token), moveModule: aptosAddress(cfg.moduleAddress), name: String(m.name), symbol: String(m.symbol), description: "",
    creator: String(m.creator), icon: String(m.icon_uri ?? ""), website: safeHttp(String(m.project_uri ?? "")),
    launchPrice: launchPriceOf(m.virtual_native, m.virtual_token, cfg.decimals, cfg.nativeDecimals),
  }, usd);
}

function suiSummary(c: LaunchpadChain, cfg: SuiLaunchpadConfig, m: SuiMarketView, usd: { usd: number; live: boolean }): TokenSummary {
  const f = suiMarketFigures(m, cfg);
  return summary(c, f, {
    address: m.market, coinType: m.coinType, name: m.name, symbol: m.symbol, description: m.description,
    creator: m.creator, icon: m.iconUrl, website: "",
    launchPrice: launchPriceOf(m.virtual_native, m.virtual_token, cfg.decimals, cfg.nativeDecimals),
  }, usd);
}

export function isMoveChain(chainKey: string): boolean {
  return CHAINS.find((chain) => chain.key === chainKey)?.kind === "move";
}

// Legacy modules' last good market lists: a legacy module that stops answering (or vanished in a
// network reset) must not take the whole feed down, nor blank its markets on one failed read.
const legacyLists = new Map<string, { at: number; markets: AptosMarketView[] }>();

/** Every Aptos market of the chain: the current module (must answer), then each legacy module
 *  (tolerant: its last good list, for HARD_STALE_MS), merged and tagged with their module. */
async function readAptosAll(c: LaunchpadChain, usd: { usd: number; live: boolean }): Promise<TokenSummary[]> {
  const m = c.move!;
  const modules = aptosModulesOf(m);
  const lists: { module: AptosModuleRef; markets: AptosMarketView[] }[] = [];
  lists.push({ module: modules[0], markets: await aptosRead(m, (cfg) => aptosMarkets(cfg, 0, 100), modules[0].moduleAddress) });
  for (const mod of modules.slice(1)) {
    const key = `${c.key}|${mod.moduleAddress}`;
    try {
      const markets = await aptosRead(m, (cfg) => aptosMarkets(cfg, 0, 100), mod.moduleAddress);
      legacyLists.set(key, { at: Date.now(), markets });
      lists.push({ module: mod, markets });
    } catch {
      const hit = legacyLists.get(key);
      if (hit && Date.now() - hit.at < HARD_STALE_MS) lists.push({ module: mod, markets: hit.markets });
    }
  }
  return mergeAptosModuleMarkets(lists).map(({ module, market }) => aptosSummary(c, aptosConfigOf(m, module.moduleAddress)!, market, usd));
}

async function readAll(c: LaunchpadChain): Promise<TokenSummary[] | null> {
  const aptos = aptosConfigOf(c.move);
  const sui = suiConfigOf(c.move);
  if (!aptos && !sui) return null;
  const usd = await usdFor(c.move!);
  if (aptos) return readAptosAll(c, usd);
  return (await suiMarkets(sui!)).map((m) => suiSummary(c, sui!, m, usd));
}

// Single-flight: when the 6 s cache expired, EVERY concurrent viewer started its own full readAll (Sui pages all
// markets); now one read per chain is in flight and the rest await it.
const listFlight = new Map<string, Promise<{ data: TokenSummary[]; ok: boolean }>>();
function listMoveEntry(chainKey: string): Promise<{ data: TokenSummary[]; ok: boolean }> {
  const hit = cache.get(chainKey);
  if (hit && Date.now() - hit.at < CACHE_MS) return Promise.resolve(hit);
  let f = listFlight.get(chainKey);
  if (!f) { f = listMoveEntryRead(chainKey).finally(() => listFlight.delete(chainKey)); listFlight.set(chainKey, f); }
  return f;
}
async function listMoveEntryRead(chainKey: string): Promise<{ data: TokenSummary[]; ok: boolean }> {
  const c = CHAINS.find((chain) => chain.key === chainKey);
  if (!c || c.kind !== "move" || !c.move) return { data: [], ok: true };
  const hit = cache.get(chainKey);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit;
  const trusted = !!hit && Date.now() - (hit.goodAt ?? 0) < HARD_STALE_MS;
  try {
    const data = await readAll(c);
    if (data) {
      const entry = { at: Date.now(), data, goodAt: Date.now(), ok: true };
      cache.set(chainKey, entry);
      return entry;
    }
  } catch {
    /* an unread feed keeps the last good snapshot, bounded by HARD_STALE_MS */
  }
  const entry = { at: Date.now(), data: trusted ? hit!.data : [], goodAt: hit?.goodAt ?? 0, ok: trusted };
  cache.set(chainKey, entry);
  return entry;
}

/** Every market on the chain's launchpad. Tolerant: an unanswered chain reads as no markets. */
export async function listMove(chainKey: string): Promise<TokenSummary[]> {
  return (await listMoveEntry(chainKey)).data;
}

/** The same list for the public feed: when the chain did not answer and there is no trusted
 *  snapshot, this THROWS, so the page says the markets are unavailable instead of "none yet". */
export async function listMoveStrict(chainKey: string): Promise<TokenSummary[]> {
  const e = await listMoveEntry(chainKey);
  if (!e.ok) throw new Error(`The ${CHAINS.find((c) => c.key === chainKey)?.label ?? chainKey} markets did not answer. Retrying.`);
  return e.data;
}

/** A read that failed because the id is not one of our markets (an on-chain abort or a type
 *  mismatch), as opposed to the chain or an endpoint not answering. */
const notAMarket = (e: unknown) =>
  /Move abort|not a market|not a Sui object id|E_NOT_A_MARKET|INVALID_INPUT|0x60007/i.test(String((e as Error)?.message ?? e));

/** One market by its id (Aptos: the token address; Sui: the Market object id). Null = not ours. */
export async function getMove(chainKey: string, address: string): Promise<TokenSummary | null> {
  const c = CHAINS.find((chain) => chain.key === chainKey);
  if (!c || c.kind !== "move" || !c.move) return null;
  const a = (address || "").toLowerCase();
  if (!a) return null;
  const listed = (await listMove(chainKey)).find((t) => t.address.toLowerCase() === a || (c.move!.vm === "aptos" && aptosAddress(t.address) === aptosAddress(a)));
  if (listed) return listed;
  // Older than the first page of the feed: read it directly rather than 404 a real market.
  // Not a market => null (404). The chain not answering => THROWS (the route reports it), never
  // "not found" for a market that exists.
  const usd = await usdFor(c.move);
  if (c.move.vm === "aptos") {
    // Each module in turn (current first): "not a market" on one module is not proof for another.
    let lastErr: unknown = null;
    for (const mod of aptosModulesOf(c.move)) {
      try {
        const market = await aptosRead(c.move, (cfg) => aptosMarket(cfg, address), mod.moduleAddress);
        return aptosSummary(c, aptosConfigOf(c.move, mod.moduleAddress)!, market, usd);
      } catch (e) {
        if (!notAMarket(e)) lastErr = e;
      }
    }
    if (lastErr) throw lastErr;
    return null;
  }
  try {
    const sui = suiConfigOf(c.move);
    if (sui) return suiSummary(c, sui, await suiMarket(sui, address), usd);
  } catch (e) {
    if (notAMarket(e)) return null;
    throw e;
  }
  return null;
}

// ─── Aptos indexer: budget-aware access ───────────────────────────────────────────────────
// Aptos Labs meters by public IP: ONE 40k compute-unit / 5 min budget for REST + indexer, shared by
// every function on the same egress IP. A 429 opens a breaker for that indexer (doubling up to
// 5 min); while it is open nothing is sent and callers serve their last good answer or say
// "temporarily unavailable". An API key, when the server has one, is sent ONLY to Aptos Labs.

const breaker = new Map<string, { until: number; backoff: number }>();

export function aptosIndexerUrl(m: MoveConfig): string {
  return m.indexerUrl ?? `https://api.${m.network}.aptoslabs.com/v1/graphql`;
}

/** Headers for an indexer request: the server's Aptos API key (env APTOS_API_KEY, never logged)
 *  for Aptos Labs hosts only, nothing otherwise. */
export function aptosIndexerHeaders(indexerUrl: string, env: Record<string, string | undefined> = process.env): Record<string, string> {
  const key = (env.APTOS_API_KEY ?? "").trim();
  let host = "";
  try { host = new URL(indexerUrl).hostname; } catch { return {}; }
  if (!key || /[\r\n\s]/.test(key) || !/(^|\.)aptoslabs\.com$/i.test(host)) return {};
  return { authorization: `Bearer ${key}` };
}

const indexerError = () => Object.assign(new Error("The Aptos indexer is rate-limiting right now. Retrying shortly."), { status: 503, expose: true });

/** Run one indexer call through the breaker. */
async function viaIndexer<T>(indexerUrl: string, run: () => Promise<T>): Promise<T> {
  const b = breaker.get(indexerUrl);
  if (b && Date.now() < b.until) throw indexerError();
  try {
    const out = await run();
    breaker.delete(indexerUrl);
    return out;
  } catch (e) {
    if ((e as { status?: number })?.status === 429) {
      const backoff = Math.min(300_000, Math.max(30_000, (b?.backoff ?? 15_000) * 2));
      breaker.set(indexerUrl, { until: Date.now() + backoff, backoff });
      throw indexerError();
    }
    throw e;
  }
}

// ─── trade history ────────────────────────────────────────────────────────────────────────
// The token page polls every 2s; one read per market per few seconds is plenty (longer on mainnet,
// where every Aptos history read spends the shared per-IP budget), and a failed read keeps the last
// good tape (bounded like the feed) instead of blanking the chart.
const TRADES_FRESH_MS = 3000;
const TRADES_FRESH_MAINNET_MS = 15_000;
const tradesCache = new Map<string, { at: number; goodAt: number; data: Trade[] }>();

/** A Move market's trades, oldest first, in the EVM feed's Trade shape (see lib/move/moveTrades.ts
 *  for what `baseAmount` and `priceBase` mean on each chain). */
const tradesFlight = new Map<string, Promise<Trade[]>>();
/** Single-flight per market (concurrent viewers share one tape read when the cache expires). */
export function moveTrades(chainKey: string, address: string): Promise<Trade[]> {
  const k = `${chainKey}|${address.toLowerCase()}`;
  let f = tradesFlight.get(k);
  if (!f) { f = moveTradesRead(chainKey, address).finally(() => tradesFlight.delete(k)); tradesFlight.set(k, f); }
  return f;
}
async function moveTradesRead(chainKey: string, address: string): Promise<Trade[]> {
  const c = CHAINS.find((chain) => chain.key === chainKey);
  const m = c?.move;
  if (!c || c.kind !== "move" || !m) return [];
  const key = `${chainKey}|${address.toLowerCase()}`;
  const hit = tradesCache.get(key);
  if (hit && Date.now() - hit.at < (m.network === "mainnet" ? TRADES_FRESH_MAINNET_MS : TRADES_FRESH_MS)) return hit.data;
  // Only a known market gets a history read: an arbitrary id would otherwise fan out into up to
  // a hundred upstream reads (Aptos) for nothing. getMove throws if the chain did not answer.
  const market = await getMove(chainKey, address);
  if (!market) return [];
  try {
    let data: Trade[] = [];
    const sui = suiConfigOf(m);
    const aptos = aptosConfigOf(m, market.moveModule);
    if (sui) {
      data = (await suiTrades(sui, address)).flatMap((t) => suiTradeToTrade(t, m.decimals, m.nativeDecimals) ?? []);
    } else if (aptos) {
      // The trades counter first (one cheap read): unchanged = the cached tape is exact, no indexer call.
      const counter = await aptosTradeCounter(m, aptos.moduleAddress, address);
      if (hit && aptosTapeCurrent(key, counter)) {
        tradesCache.set(key, { at: Date.now(), goodAt: Date.now(), data: hit.data });
        return hit.data;
      }
      // The indexer is Aptos Labs' (the Sentio mirror serves REST only); the by_version reads go
      // to the server endpoints in order (Sentio's archive first).
      const indexerUrl = aptosIndexerUrl(m);
      const rows = await viaIndexer(indexerUrl, () => aptosTrades({ ...aptos, indexerUrl }, address, fetch, {
        headers: aptosIndexerHeaders(indexerUrl),
        rpcUrls: m.readRpcUrls?.length ? m.readRpcUrls : [m.rpcUrl],
      }));
      data = rows.flatMap((t) => aptosTradeToTrade(t, m.decimals, m.nativeDecimals) ?? []);
      // Current only when the newest row left the market's present reserve (the indexer trails the chain by ~1 s).
      aptosTapeRead(key, counter, rows.length ? rows[rows.length - 1].vN : undefined);
    }
    tradesCache.set(key, { at: Date.now(), goodAt: Date.now(), data });
    return data;
  } catch (e) {
    // A failed read keeps the last good tape for a while; with none to keep, it is an error the
    // page reports ("history temporarily unavailable") rather than an empty tape that reads as
    // "no trades yet".
    if (hit && Date.now() - hit.goodAt < HARD_STALE_MS * (m.network === "mainnet" ? 3 : 1)) {
      tradesCache.set(key, { at: Date.now(), goodAt: hit.goodAt, data: hit.data });
      return hit.data;
    }
    throw Object.assign(new Error("Trade history is temporarily unavailable. Retrying."), { status: 503, expose: true, cause: e });
  }
}

// ─── holders ──────────────────────────────────────────────────────────────────────────────

export interface MoveHoldersView {
  status: "ok" | "unavailable";
  count: number;
  capped: boolean;
  /** Raw base units as decimal strings (JSON), largest first; `pct` of the total supply. */
  top: { address: string; amount: string; pct: number; label?: string }[];
  note?: string;
  reason?: string;
  asOf: number;
}

const HOLDERS_FRESH_MS = 60_000;
const HOLDERS_FRESH_MAINNET_MS = 120_000;
const HOLDERS_FRESH_AFTER_TRADE_MS = 2_500;
const holdersCache = new Map<string, { at: number; view: MoveHoldersView }>();
const holdersInflight = new Map<string, Promise<MoveHoldersView>>();

function holdersView(h: MoveHolders, decimals: number): MoveHoldersView {
  const supply = 1_000_000_000n * 10n ** BigInt(decimals);
  return {
    status: "ok", count: h.count, capped: h.capped, note: h.note, asOf: Date.now(),
    top: h.top.map((x) => ({ address: x.address, amount: x.amount.toString(), pct: Number((x.amount * 1_000_000n) / supply) / 10_000, ...(x.label ? { label: x.label } : {}) })),
  };
}

/** The largest holders of one UniPad Move market and their count (capped, cached >= 60 s). When the
 *  source refuses (Aptos 429) the last good answer is served; with none, `status: "unavailable"`,
 *  never an empty list that reads as "no holders". */
export async function moveHolders(chainKey: string, address: string, opts: { fresh?: boolean } = {}): Promise<MoveHoldersView> {
  const c = CHAINS.find((chain) => chain.key === chainKey);
  const m = c?.move;
  if (!c || c.kind !== "move" || !m) return { status: "unavailable", count: 0, capped: false, top: [], reason: "Not a Move launchpad.", asOf: Date.now() };
  const key = `${chainKey}|${address.toLowerCase()}`;
  const hit = holdersCache.get(key);
  // `fresh` (a trade just landed on the page's tape): re-read unless this answer is under 2.5 s old.
  const maxAge = opts.fresh ? HOLDERS_FRESH_AFTER_TRADE_MS : m.network === "mainnet" ? HOLDERS_FRESH_MAINNET_MS : HOLDERS_FRESH_MS;
  if (hit && Date.now() - hit.at < maxAge) return hit.view;
  const running = holdersInflight.get(key);
  if (running) return running;
  const p = (async (): Promise<MoveHoldersView> => {
    const market = await getMove(chainKey, address);
    if (!market) return { status: "unavailable", count: 0, capped: false, top: [], reason: "Not a market on this launchpad.", asOf: Date.now() };
    try {
      let h: MoveHolders;
      if (m.vm === "sui") {
        const sui = suiConfigOf(m);
        if (!sui || !market.coinType) throw new Error("no coin type");
        // The market object never holds Coin<T> (its supply is a Balance inside it); exclude it anyway.
        h = await suiHolders(sui, market.coinType, fetch, { maxPages: 10, top: 20, exclude: [market.address] });
      } else {
        const indexerUrl = aptosIndexerUrl(m);
        h = await viaIndexer(indexerUrl, () => aptosHolders(indexerUrl, market.address, fetch, { top: 20, headers: aptosIndexerHeaders(indexerUrl) }));
      }
      const view = holdersView(h, m.decimals);
      holdersCache.set(key, { at: Date.now(), view });
      if (holdersCache.size > 2_000) for (const k of [...holdersCache.keys()].slice(0, 500)) holdersCache.delete(k);
      return view;
    } catch (e) {
      if (hit) return hit.view; // the last good answer, whatever its age: holders move slowly
      return { status: "unavailable", count: 0, capped: false, top: [], reason: String((e as Error)?.message ?? "read failed").slice(0, 160), asOf: Date.now() };
    }
  })().finally(() => holdersInflight.delete(key));
  holdersInflight.set(key, p);
  return p;
}

// ─── portfolio ────────────────────────────────────────────────────────────────────────────

export interface MovePortfolioRow {
  address: string; // the market id (Sui) / token address (Aptos), as the token page takes it
  coinType?: string;
  symbol: string;
  name: string;
  logo: string;
  /** Raw base units (decimal string) and whole tokens. */
  balance: string;
  amount: number;
  priceBase: number;
  valueNative: number;
  valueUsd: number;
  graduated: boolean;
}

export interface MovePortfolioView {
  owner: string;
  rows: MovePortfolioRow[];
  totalNative: number;
  totalUsd: number;
  usdLive: boolean;
  /** Set when a part could not be read: the rows shown are then incomplete. */
  partial?: string;
  asOf: number;
}

const portfolioCache = new Map<string, { at: number; view: MovePortfolioView }>();

/** Every UniPad market on the chain where `owner` holds tokens, with value in SUI/APT (and USD on
 *  mainnet). Sui: one GraphQL `address.balances` read (address balances included). Aptos: one
 *  indexer query over the launchpad's tokens; if the indexer refuses, bounded per-token views. */
export async function movePortfolio(chainKey: string, ownerRaw: string): Promise<MovePortfolioView> {
  const c = CHAINS.find((chain) => chain.key === chainKey);
  const m = c?.move;
  if (!c || c.kind !== "move" || !m) throw Object.assign(new Error("Not a Move launchpad."), { status: 400, expose: true });
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(ownerRaw)) throw Object.assign(new Error("Enter a Sui or Aptos address (0x…)."), { status: 400, expose: true });
  const owner = aptosAddress(ownerRaw); // 0x + 64 lowercase hex: the same form on both chains
  const key = `${chainKey}|${owner}`;
  const hit = portfolioCache.get(key);
  if (hit && Date.now() - hit.at < (m.network === "mainnet" ? 30_000 : 10_000)) return hit.view;
  const markets = await listMoveStrict(chainKey);
  const usdInfo = await moveNativeUsd(chainKey);
  let balances = new Map<string, bigint>();
  let partial: string | undefined;
  if (m.vm === "sui") {
    const sui = suiConfigOf(m);
    if (!sui) throw new Error("This Sui launchpad is not configured.");
    const got = await suiAddressBalances(sui, owner, fetch, 4);
    balances = got.balances;
    if (got.capped) partial = "This address holds more coin types than one read lists; some holdings may be missing.";
  } else {
    const tokens = markets.map((t) => aptosAddress(t.address));
    const indexerUrl = aptosIndexerUrl(m);
    try {
      balances = await viaIndexer(indexerUrl, () => aptosOwnerBalances(indexerUrl, owner, tokens, fetch, aptosIndexerHeaders(indexerUrl)));
    } catch {
      // The indexer is rate-limited (or down): ask the node, one view per token, bounded.
      const urls = m.readRpcUrls?.length ? m.readRpcUrls : [m.rpcUrl];
      let done = false;
      for (const u of urls) {
        try {
          const got = await aptosOwnerBalancesByView(u, owner, tokens, fetch, 40);
          balances = got.balances;
          if (got.capped) partial = "Only the 40 newest markets were checked while the indexer is busy.";
          done = true;
          break;
        } catch { /* next endpoint */ }
      }
      if (!done) {
        if (hit) return hit.view;
        throw Object.assign(new Error("Balances are temporarily unavailable. Retrying."), { status: 503, expose: true });
      }
    }
  }
  const unit = 10 ** m.decimals;
  const rows: MovePortfolioRow[] = [];
  for (const t of markets) {
    const raw = m.vm === "sui"
      ? (t.coinType ? balances.get(t.coinType) ?? balances.get(normalizeTypeKey(t.coinType)) : undefined)
      : balances.get(aptosAddress(t.address));
    if (!raw || raw <= 0n) continue;
    const amount = Number(raw) / unit;
    const valueNative = amount * t.priceBase;
    rows.push({
      address: t.address, ...(t.coinType ? { coinType: t.coinType } : {}), symbol: t.symbol, name: t.name, logo: t.logo ?? "",
      balance: raw.toString(), amount, priceBase: t.priceBase, valueNative, valueUsd: valueNative * usdInfo.usd, graduated: t.graduated,
    });
  }
  rows.sort((a, b) => b.valueNative - a.valueNative);
  const view: MovePortfolioView = {
    owner, rows,
    totalNative: rows.reduce((s, r) => s + r.valueNative, 0),
    totalUsd: rows.reduce((s, r) => s + r.valueUsd, 0),
    usdLive: usdInfo.live,
    ...(partial ? { partial } : {}),
    asOf: Date.now(),
  };
  portfolioCache.set(key, { at: Date.now(), view });
  if (portfolioCache.size > 2_000) for (const k of [...portfolioCache.keys()].slice(0, 500)) portfolioCache.delete(k);
  return view;
}

/** A Sui coin type keyed the way GraphQL prints it (long addresses everywhere). */
function normalizeTypeKey(t: string): string {
  return t.replace(/0x[0-9a-fA-F]{1,64}(?=::)/g, (a) => aptosAddress(a));
}
