import "server-only";
// Token page / API reads for ArcV4Launcher tokens (contracts/src/arc/ArcV4Launcher.sol): summary,
// price, trades (the v4 PoolManager's Swap logs for the launch's pool), holders (the token's own
// Transfer logs) and market stats. The pad reader (lib/server/read.ts) only knows pad launches, so
// the /api/token routes ask here first on Arc. Inert unless NEXT_PUBLIC_ARC_V4_LAUNCHER_MAINNET is set.
import { createPublicClient, custom, getAddress, keccak256, encodeAbiParameters, encodePacked, parseAbi, parseAbiItem, type Address, type PublicClient } from "viem";
import { arcLaunchersFor, arcV4LauncherFor, requireChain } from "@/lib/chains";
import { ARC_DYN_FEE_ON } from "@/lib/arcDynFee";
import { clientsFor } from "./client";
import { MULTICALL3 } from "./cache";
import { parseMeta, type Trade, type TokenSummary } from "./read";
import type { MarketData } from "./marketdata";
import { quoteUsdInfo } from "./prices";
import { mirrorUsd } from "./mirrors";
import { mirrorByAddress } from "@/lib/mirrors";
import { arcFoldTransfers, arcPaidOut, arcV4ClampSqrt, arcV4DecodeSwap, arcV4PositionAmounts, arcV4Price, arcV4SeedRange } from "../arcV4Math";
import { UNREAD_HOLDERS, UNREAD_TRADES, UNREAD_QUOTE_USD } from "../unread";
import { getArcContracts } from "./arcContracts";
import { metaGet, metaPut } from "./tradeStore";
import { multiWalletTxs } from "@/lib/bundleDesk";
import { withRemoteFills } from "./remoteFills";
import { blockAtOrBefore } from "@/lib/arcBlockSearch";

const ZERO = "0x0000000000000000000000000000000000000000";
const ZERO_RE = /^0x0{40}$/i;
const UNLOCK_ABI = parseAbi(["function unlockTimeOf(address) view returns (uint64)"]);
const POSITION_ABI = parseAbi(["function positionOf(address) view returns (int24 tickLower, int24 tickUpper, uint128 liquidity, uint64 unlockTime, bool released)"]);
const DEAD = "0x000000000000000000000000000000000000dead";
const SUPPLY = 1_000_000_000;

const LAUNCHER_ABI = parseAbi([
  "function poolOf(address) view returns (address)",
  "function venue() view returns (address)",
  "function hook() view returns (address)",
  "function poolManager() view returns (address)",
  "function allocVault() view returns (address)",
  "function feeRecipient() view returns (address)",
  "function tokenCount() view returns (uint256)",
  "function allTokens(uint256) view returns (address)",
  "function getLaunch(address) view returns ((address creator,address pool,bytes32 poolId,address quote,uint64 createdAt,uint16 platformFeeBps,uint16 taxBps,uint16 allocatedBps,uint256 openMarketCapUsdc,uint256 initialBuyUsdc))",
]);
// The live Arc launcher is ArcV4LauncherDyn (NEXT_PUBLIC_ARC_DYN_FEE=1): same function set as the
// base/split launchers, but getLaunch returns a WIDER tuple — the single platformFeeBps/taxBps are
// split into directional buy/sell pairs, pushing openMarketCapUsdc two words later. Decoding the Dyn
// struct with the 10-field ABI above silently reads creatorSellBps (0) as openMarketCapUsdc, and the
// seed-range math then throws on a zero mcap, so every Dyn token read as "not found". Pick the tuple
// that matches the deployed launcher. See lib/arcDynFee.ts / contracts/src/arc/v2/ArcV4LauncherDyn.sol.
const GETLAUNCH_DYN_ABI = parseAbi([
  "function getLaunch(address) view returns ((address creator,address pool,bytes32 poolId,address quote,uint64 createdAt,uint16 platformBuyBps,uint16 platformSellBps,uint16 creatorBuyBps,uint16 creatorSellBps,uint16 allocatedBps,uint256 openMarketCapUsdc,uint256 initialBuyUsdc))",
]);
const VENUE_ABI = parseAbi(["function keyOf(address) view returns ((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks))"]);
const PM_ABI = parseAbi(["function extsload(bytes32) view returns (bytes32)"]);
const TOKEN_ABI = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function metadataURI() view returns (string)",
  "function baseTaxBps() view returns (uint16)",
  "function platformFeeBps() view returns (uint16)",
  "function balanceOf(address) view returns (uint256)",
]);
const SWAP = parseAbiItem("event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)");
const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
// ONE-TRANSACTION BUNDLE TRADES: one swap fills many wallets, so the swap's sender is just the wallet that submitted
// it. The bundle contracts log each wallet's share; a swap in such a transaction becomes one trade PER WALLET (its
// share of the tokens and, pro rata, of the USDC), so the chart, the tape and per-wallet P&L show every buyer/seller.
const TRADER_SHARE = parseAbiItem("event BundleShare(address indexed token, address indexed wallet, bool indexed sell, uint256 amountIn, uint256 amountOut)");
const ROUTER_SHARE = parseAbiItem("event BundleShare(address indexed token, address indexed recipient, uint256 usdcIn, uint256 tokensOut, uint256 gasStipend)");
let bundleAddrs: { at: number; trader: Address | null; router: Address | null } = { at: 0, trader: null, router: null };
async function bundleContracts(): Promise<{ trader: Address | null; router: Address | null }> {
  if (Date.now() - bundleAddrs.at < 60_000) return bundleAddrs;
  const known = !!(bundleAddrs.trader || bundleAddrs.router);
  try {
    const r = await getArcContracts();
    const next = { at: Date.now(), trader: r.bundleTrader ? getAddress(r.bundleTrader) : null, router: r.bundleRouter ? getAddress(r.bundleRouter) : null };
    // an empty answer after a real one is a store hiccup (the registry never un-registers): keep what we knew
    if (known && !next.trader && !next.router) bundleAddrs.at = Date.now() - 50_000;
    else bundleAddrs = next;
  } catch {
    // Unknown bundle contracts must not let the sweep move past a bundle swap unsplit: fail the chunk, retry it.
    if (!known) throw new Error("bundle contracts unread");
    bundleAddrs.at = Date.now() - 50_000;
  }
  return bundleAddrs;
}
/** Per tx: each wallet's token share of the bundle swap (sell or buy side as logged). */
async function bundleShares(c: Ctx, token: Address, from: bigint, to: bigint): Promise<Map<string, { wallet: Address; tokens: bigint }[]>> {
  const out = new Map<string, { wallet: Address; tokens: bigint }[]>();
  const { trader, router } = await bundleContracts();
  const add = (h: string, wallet: Address, tokens: bigint) => {
    const k = h.toLowerCase();
    const l = out.get(k) ?? [];
    l.push({ wallet: getAddress(wallet), tokens });
    out.set(k, l);
  };
  if (trader) {
    const logs = await firstOk(c.logs, (cl) => cl.getLogs({ address: trader, event: TRADER_SHARE, args: { token }, fromBlock: from, toBlock: to }));
    for (const l of logs) add(l.transactionHash!, l.args.wallet!, l.args.sell ? l.args.amountIn! : l.args.amountOut!);
  }
  if (router) {
    const logs = await firstOk(c.logs, (cl) => cl.getLogs({ address: router, event: ROUTER_SHARE, args: { token }, fromBlock: from, toBlock: to }));
    for (const l of logs) add(l.transactionHash!, l.args.recipient!, l.args.tokensOut!);
  }
  return out;
}
/** Bundle transactions that were split into per-wallet trades, per token (the indexer drops their old single row). */
const splitTxs = new Map<string, Set<string>>();
export const arcBundleSplitTxs = (token: string): ReadonlySet<string> => splitTxs.get(token.toLowerCase()) ?? new Set();

interface Ctx {
  pub: PublicClient;
  /** Log readers in the order to try: a dedicated SERVER_RPC_ARC_MAINNET first when set, then the
   *  chain's configured log endpoint, then the public client. */
  logs: PublicClient[];
  step: bigint;
  /** Every Arc launcher this build reads, [AS?, Dyn] (lib/chains.ts arcLaunchersFor). A token belongs to the
   *  first one whose getLaunch(token).creator != 0; each launcher's venue/hook is read from the launcher itself. */
  launchers: Address[];
  /** The Dyn/v4 launcher (NEXT_PUBLIC_ARC_V4_LAUNCHER_MAINNET), whose getLaunch shape follows ARC_DYN_FEE_ON. */
  dyn: Address | null;
}
function ctx(): Ctx | null {
  let launchers: string[] = [];
  let dyn: string | null = null;
  try { const cfg = requireChain("arc-mainnet"); launchers = arcLaunchersFor(cfg); dyn = arcV4LauncherFor(cfg); } catch { launchers = []; }
  if (!launchers.length) return null;
  const c = clientsFor("arc-mainnet");
  const dedicated = !!process.env.SERVER_RPC_ARC_MAINNET?.trim();
  const logs = dedicated ? [c.publicClient, c.logClient] : [c.logClient, c.publicClient];
  return { pub: batched(c.publicClient), logs: logs.filter((x, i) => logs.indexOf(x) === i), step: c.logStep > 0n ? c.logStep : 3000n, launchers: launchers.map((a) => getAddress(a)), dyn: dyn ? getAddress(dyn) : null };
}

// One Arc read client that folds every eth_call issued in the same tick into ONE Multicall3 aggregate3 request,
// over the shared client's own transport (its fallback endpoints and retry ladder). A cold token read was 24
// separate requests (measured 2026-11-02), each counted against Arc's per-IP RPC budget and queued behind the
// warmer's; batched it is a handful.
const batchedOf = new WeakMap<PublicClient, PublicClient>();
function batched(base: PublicClient): PublicClient {
  let b = batchedOf.get(base);
  if (!b) {
    b = createPublicClient({
      chain: base.chain ? { ...base.chain, contracts: { ...base.chain.contracts, multicall3: { address: MULTICALL3 } } } : undefined,
      transport: custom({ request: (a: { method: string; params?: unknown }) => base.request(a as never) }, { retryCount: 0 }),
      batch: { multicall: { wait: 0 } },
    }) as PublicClient;
    batchedOf.set(base, b);
  }
  return b;
}

/** Everything fixed at launch, read once per token. */
interface Fixed {
  launcher: Address; token: Address; creator: Address; poolId: `0x${string}`; pm: Address; venue: Address; hook: Address; vault: Address; platform: Address;
  t0: boolean; createdAt: number; openMcapRaw: bigint; platformFeeBps: number; taxBps: number; allocatedBps: number;
  /** The pool's quote: Arc USDC (6 dp), or a Uni stock on the pair launcher (18 dp; openMcapRaw is then in it). */
  quote: Address; qdec: number; quoteSym: string;
  name: string; symbol: string; meta: ReturnType<typeof parseMeta>;
}
const fixedCache = new Map<string, Fixed | null>();
// Every field of Fixed is set at launch and never changes (the token's metadataURI is constructor-only), so a read is
// kept on disk too: after a deploy or restart a token page skips the launcher walk entirely.
const FIXED_KEY = (token: string) => `arc:fixed:v1:${token}`;
function storedFixed(key: string): Fixed | null {
  try {
    const raw = metaGet(FIXED_KEY(key));
    if (!raw) return null;
    const j = JSON.parse(raw) as Omit<Fixed, "openMcapRaw"> & { openMcapRaw: string };
    return { ...j, openMcapRaw: BigInt(j.openMcapRaw) };
  } catch { return null; }
}
function storeFixed(key: string, f: Fixed): void {
  try { metaPut(FIXED_KEY(key), JSON.stringify({ ...f, openMcapRaw: f.openMcapRaw.toString() })); } catch { /* memory still has it */ }
}
const ARC_USDC = "0x3600000000000000000000000000000000000000";
// The pair launcher (ArcV4LauncherPair) appends the cap in the quote's raw units to the same tuple.
const GETLAUNCH_PAIR_ABI = parseAbi([
  "function getLaunch(address) view returns ((address creator,address pool,bytes32 poolId,address quote,uint64 createdAt,uint16 platformBuyBps,uint16 platformSellBps,uint16 creatorBuyBps,uint16 creatorSellBps,uint16 allocatedBps,uint256 openMarketCapUsdc,uint256 initialBuyUsdc,uint256 openMarketCapQuote))",
]);
const quoteUsdCache = new Map<string, { at: number; v: Promise<{ usd: number; live: boolean }> }>();
/** USD per whole quote token: USDC's peg, or the Uni stock's oracle price (cached 15 s). */
function quoteUsd(f: Fixed): Promise<{ usd: number; live: boolean }> {
  if (f.quote.toLowerCase() === ARC_USDC) return quoteUsdInfo("USDC");
  const k = f.quote.toLowerCase();
  const hit = quoteUsdCache.get(k);
  if (hit && Date.now() - hit.at < 15_000) return hit.v;
  const v = mirrorUsd(requireChain("arc-mainnet").chainId, f.quote).then((usd) => ({ usd: usd ?? 0, live: usd != null }), () => ({ usd: 0, live: false }));
  quoteUsdCache.set(k, { at: Date.now(), v });
  return v;
}
const notOurs = new Map<string, number>();


async function fixedFor(c: Ctx, address: string): Promise<Fixed | null> {
  const key = address.toLowerCase();
  if (fixedCache.has(key)) return fixedCache.get(key)!;
  const stored = storedFixed(key);
  if (stored) { fixedCache.set(key, stored); return stored; }
  if (Date.now() - (notOurs.get(key) ?? 0) < 60_000) return null;
  const token = getAddress(address);
  // Which launcher owns it: ask each (AS first) — poolOf != 0 is the cheap "creator != 0" probe
  // (both are written together at launch). A launcher that reverts is skipped, not fatal.
  // (all asked at once - one round trip instead of one per launcher - and the first in priority order that knows it wins)
  const pools = await Promise.all(c.launchers.map((l) => c.pub.readContract({ address: l, abi: LAUNCHER_ABI, functionName: "poolOf", args: [token] }).catch(() => ZERO)));
  const launcher: Address | null = c.launchers[pools.findIndex((pool) => pool !== ZERO)] ?? null;
  if (!launcher) {
    notOurs.set(key, Date.now());
    if (notOurs.size > 5000) notOurs.delete(notOurs.keys().next().value!);
    return null;
  }
  // AS always returns the 12-field directional tuple; the Dyn/v4 launcher's shape follows ARC_DYN_FEE_ON.
  // The first ArcV4Launcher (history) returns the 10-field tuple: a 12-field decode of it fails, so fall back.
  const dynTuple = ARC_DYN_FEE_ON || !c.dyn || launcher !== c.dyn;
  const narrow = () => c.pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "getLaunch", args: [token] });
  const [Lraw, venue, hook, pm, vault, platform, name, symbol, uri] = await Promise.all([
    dynTuple
      ? c.pub.readContract({ address: launcher, abi: GETLAUNCH_DYN_ABI, functionName: "getLaunch", args: [token] }).catch(narrow)
      : narrow(),
    c.pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "venue" }),
    c.pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "hook" }),
    c.pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "poolManager" }),
    c.pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "allocVault" }),
    c.pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "feeRecipient" }),
    c.pub.readContract({ address: token, abi: TOKEN_ABI, functionName: "name" }),
    c.pub.readContract({ address: token, abi: TOKEN_ABI, functionName: "symbol" }),
    c.pub.readContract({ address: token, abi: TOKEN_ABI, functionName: "metadataURI" }),
  ]);
  // Normalize the two tuple shapes to one struct. For the directional Dyn launcher the page shows a
  // single platform fee and a single creator tax, so use the buy side (what a trader pays on entry).
  const d = Lraw as Record<string, unknown>;
  const L = {
    creator: d.creator as Address,
    createdAt: d.createdAt as bigint,
    openMarketCapUsdc: d.openMarketCapUsdc as bigint,
    platformFeeBps: Number((d.platformBuyBps ?? d.platformFeeBps) as number),
    taxBps: Number((d.creatorBuyBps ?? d.taxBps) as number),
    allocatedBps: Number(d.allocatedBps as number),
  };
  if (/^0x0{40}$/i.test(String(d.creator))) { notOurs.set(key, Date.now()); return null; }
  // A Uni-stock pair: its pool was seeded at the cap in the stock's raw units.
  const quoteAddr = d.quote && !ZERO_RE.test(String(d.quote)) ? getAddress(String(d.quote)) : getAddress(ARC_USDC);
  const isPair = quoteAddr.toLowerCase() !== ARC_USDC;
  const stock = isPair ? mirrorByAddress(quoteAddr) : null;
  // keyOf and a pair's quote-denominated cap don't depend on each other: one round (one batched request).
  const [k, pairLaunch] = await Promise.all([
    c.pub.readContract({ address: venue, abi: VENUE_ABI, functionName: "keyOf", args: [token] }),
    isPair ? (c.pub.readContract({ address: launcher, abi: GETLAUNCH_PAIR_ABI, functionName: "getLaunch", args: [token] }) as Promise<{ openMarketCapQuote: bigint }>) : null,
  ]);
  const poolId = keccak256(encodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
    [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks],
  ));
  const openMcapRaw = pairLaunch ? pairLaunch.openMarketCapQuote : L.openMarketCapUsdc;
  const f: Fixed = {
    launcher, token, creator: getAddress(L.creator), poolId, pm: getAddress(pm), venue: getAddress(venue), hook: getAddress(hook), vault: getAddress(vault),
    platform: getAddress(platform), t0: k.currency0.toLowerCase() === token.toLowerCase(), createdAt: Number(L.createdAt), openMcapRaw,
    quote: quoteAddr, qdec: isPair ? (stock?.decimals ?? 18) : 6, quoteSym: isPair ? (stock?.mirrorSymbol ?? "Uni stock") : "USDC",
    platformFeeBps: L.platformFeeBps, taxBps: L.taxBps, allocatedBps: L.allocatedBps,
    name: String(name).slice(0, 96), symbol: String(symbol).slice(0, 32), meta: parseMeta(String(uri)),
  };
  fixedCache.set(key, f);
  storeFixed(key, f);
  return f;
}

// Arc packs several blocks into the same 1-second timestamp, and blockAtOrBefore returns the LAST
// block of that second - which can sit AFTER the launch tx (the mint + opening buy share the
// creation timestamp). Starting the sweep there missed the launch-time Transfers, so a holder who
// only bought at launch netted to <= 0 over the partial view and dropped out (holders read 0 while
// trades still showed). Back off a safety margin so the launch block is always inside the sweep.
const LAUNCH_BLOCK_MARGIN = 256n; // ~2 min of Arc blocks; cheap, the window below is 3000 wide
const launchBlocks = new Map<string, Promise<bigint>>();
/** Where the trade/holder sweep starts. Only the sweep needs it, so a summary (the token page header) never waits
 *  on the block search; read once per token, and a failed read is retried next time. */
function launchBlockOf(c: Ctx, f: Fixed): Promise<bigint> {
  const key = f.token.toLowerCase();
  let p = launchBlocks.get(key);
  if (!p) {
    p = blockAtOrBefore(c.pub, BigInt(f.createdAt)).then((anchor) => (anchor > LAUNCH_BLOCK_MARGIN ? anchor - LAUNCH_BLOCK_MARGIN : 0n));
    p.catch(() => launchBlocks.delete(key));
    launchBlocks.set(key, p);
  }
  return p;
}

async function poolState(c: Ctx, f: Fixed): Promise<{ sqrt: bigint; liquidity: bigint }> {
  const slot = BigInt(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [f.poolId, 6n])));
  const [s0, liq] = await Promise.all([
    c.pub.readContract({ address: f.pm, abi: PM_ABI, functionName: "extsload", args: [`0x${slot.toString(16).padStart(64, "0")}`] }),
    c.pub.readContract({ address: f.pm, abi: PM_ABI, functionName: "extsload", args: [`0x${(slot + 3n).toString(16).padStart(64, "0")}`] }),
  ]);
  return { sqrt: BigInt(s0) & ((1n << 160n) - 1n), liquidity: BigInt(liq) & ((1n << 128n) - 1n) };
}

/** Just the pool price (one storage read) - the order watcher re-prices armed tokens several times a second,
 *  and poolState's second read (liquidity) is not part of a price. */
async function poolSqrt(c: Ctx, f: Fixed): Promise<bigint> {
  const slot = BigInt(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [f.poolId, 6n])));
  const s0 = await c.pub.readContract({ address: f.pm, abi: PM_ABI, functionName: "extsload", args: [`0x${slot.toString(16).padStart(64, "0")}`] });
  return BigInt(s0) & ((1n << 160n) - 1n);
}

/** The launcher + venue + hook that own `address` (null = not an Arc launcher token / not configured). */
export async function arcLauncherOf(address: string): Promise<{ launcher: Address; venue: Address; hook: Address } | null> {
  const c = ctx();
  if (!c) return null;
  const f = await fixedFor(c, address);
  return f ? { launcher: f.launcher, venue: f.venue, hook: f.hook } : null;
}

/** Is `address` an ArcV4Launcher token? (null = the launcher is not configured in this build) */
export async function isArcLauncherToken(address: string): Promise<boolean | null> {
  const c = ctx();
  if (!c) return null;
  return (await fixedFor(c, address)) !== null;
}

export async function arcLauncherSummary(address: string): Promise<TokenSummary | null> {
  const c = ctx();
  if (!c) return null;
  const f = await fixedFor(c, address);
  if (!f) return null;
  const [{ sqrt }, q, devBal, unlockAt] = await Promise.all([
    poolState(c, f),
    quoteUsd(f),
    c.pub.readContract({ address: f.token, abi: TOKEN_ABI, functionName: "balanceOf", args: [f.creator] }),
    // PadV4Venue: the launch LP is locked LOCK_DURATION (90 days), then unlockLiquidity pays it to the platform
    c.pub.readContract({ address: f.venue, abi: UNLOCK_ABI, functionName: "unlockTimeOf", args: [f.token] }).then(Number).catch(() => 0),
  ]);
  const seeded = arcV4SeedRange(f.openMcapRaw, f.t0);
  const priceBase = arcV4Price(arcV4ClampSqrt(sqrt, seeded.lower, seeded.upper), f.t0, f.qdec); // audit B-2
  return {
    address: f.token, name: f.name, symbol: f.symbol, description: f.meta.description, creator: f.creator,
    mode: "V3LP", graduated: false, gradV2: false, pool: f.hook, priceBase, mcapBase: priceBase * SUPPLY, priceUsd: priceBase * q.usd, mcapUsd: priceBase * SUPPLY * q.usd,
    progressBps: 10000, realBase: 0, createdAt: f.createdAt, spark: [], category: "meme",
    taxBps: f.taxBps, launchTaxBps: 0, launchTaxDurationSec: 0, currentTaxBps: f.taxBps, launchTaxLeftSec: 0, launchTaxVolumeLeft: 0,
    // PadV4Venue locks the LP 90 days, then releases it to the platform owner (venue.unlockLiquidity, platform only).
    // A venue without that clock (none known on mainnet) keeps the old "burned" reading.
    lpMode: unlockAt > 0 ? "lock" : "burn", lpToPlatform: unlockAt > 0, sector: f.meta.sector, utilityUrl: f.meta.utilityUrl, utilityLive: "none",
    quote: f.quote, quoteSymbol: f.quoteSym, socials: f.meta.socials, pitch: f.meta.pitch, logo: f.meta.logo,
    lockUnlockTime: unlockAt, vault: ZERO, devHoldsBps: Number((devBal * 10000n) / (10n ** 27n)), kyc: false,
    unread: !q.live && q.usd > 0 ? [UNREAD_QUOTE_USD] : [],
  };
}

/** Just the pool price (2 storage reads + the cached USDC quote), for the order watcher's fast loop.
 *  null = not an Arc launcher token / not configured. */
export async function arcLauncherPrice(address: string): Promise<{ priceUsd: number; mcapUsd: number; priceBase: number; symbol: string; name: string; creator: string } | null> {
  const c = ctx();
  if (!c) return null;
  const f = await fixedFor(c, address);
  if (!f) return null;
  const [sqrt, q] = await Promise.all([poolSqrt(c, f), quoteUsd(f)]);
  const seeded = arcV4SeedRange(f.openMcapRaw, f.t0);
  const priceBase = arcV4Price(arcV4ClampSqrt(sqrt, seeded.lower, seeded.upper), f.t0, f.qdec);
  return { priceUsd: priceBase * q.usd, mcapUsd: priceBase * SUPPLY * q.usd, priceBase, symbol: f.symbol, name: f.name, creator: f.creator };
}

/** What the push price feed (lib/server/live/arcFeed.ts) needs to turn a PoolManager Swap event's
 *  sqrtPriceX96 into the same price arcLauncherPrice reads: the pool id, its PoolManager, the seeded
 *  clamp range and the token's side. null = not a launcher token / not configured. */
export async function arcLauncherPoolInfo(address: string): Promise<{ poolId: `0x${string}`; pm: Address; lower: number; upper: number; t0: boolean; symbol: string; name: string; creator: string } | null> {
  const c = ctx();
  if (!c) return null;
  const f = await fixedFor(c, address);
  if (!f) return null;
  // The push feed prices in USDC; a Uni-stock pair stays on the polled price (arcLauncherPrice, quote-aware).
  if (f.qdec !== 6) return null;
  const seeded = arcV4SeedRange(f.openMcapRaw, f.t0);
  return { poolId: f.poolId, pm: f.pm, lower: seeded.lower, upper: seeded.upper, t0: f.t0, symbol: f.symbol, name: f.name, creator: f.creator };
}

/** The pool state a page needs to quote locally (lib/arcV4Quote.ts): sqrtPriceX96 + active liquidity over the seeded
 *  range, the token's side, and the launch's buy-side fee bps (a first guess; the page calibrates on a real simulate). */
export async function arcLauncherPoolState(address: string): Promise<{ sqrtPriceX96: string; liquidity: string; posLiquidity: string; lower: number; upper: number; t0: boolean; feeBps: number } | null> {
  const c = ctx();
  if (!c) return null;
  const f = await fixedFor(c, address);
  if (!f) return null;
  const seeded = arcV4SeedRange(f.openMcapRaw, f.t0);
  const [st, pos] = await Promise.all([poolState(c, f), positionLiquidity(c, f, seeded.lower, seeded.upper).catch(() => 0n)]);
  return { sqrtPriceX96: st.sqrt.toString(), liquidity: st.liquidity.toString(), posLiquidity: pos.toString(), lower: seeded.lower, upper: seeded.upper, t0: f.t0, feeBps: f.platformFeeBps + f.taxBps };
}

/** The launch position's own liquidity (the venue's one seeded range, salt 0). The pool's ACTIVE liquidity is 0 while
 *  the price sits outside that range (6 of 8 live pools, UNIPAD included), so a local quote with it said 0 tokens for a
 *  buy the chain fills (audit R5T-1); quoting from the range edge with this liquidity matches the chain. */
async function positionLiquidity(c: Ctx, f: Fixed, lower: number, upper: number): Promise<bigint> {
  const positionId = keccak256(encodePacked(["address", "int24", "int24", "bytes32"], [f.venue, lower, upper, `0x${"0".repeat(64)}`]));
  const state = BigInt(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [f.poolId, 6n])));
  const slot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [positionId, state + 6n]));
  const v = await c.pub.readContract({ address: f.pm, abi: PM_ABI, functionName: "extsload", args: [slot] });
  return BigInt(v) & ((1n << 128n) - 1n);
}

/** Every ArcV4Launcher token's address, oldest first per launcher (AS + Dyn + …). `complete` is false when a launcher
 *  refused its count or its list: the feed then shows what it has, while a wallet's holdings must say "unread" rather
 *  than leave that launcher's tokens out (2026-11-11). Not configured = [] and complete. */
export async function arcLauncherAddresses(): Promise<{ addresses: Address[]; complete: boolean }> {
  const c = ctx();
  if (!c) return { addresses: [], complete: true };
  const addrs: Address[] = [];
  let complete = true;
  for (const launcher of c.launchers) {
    let n: bigint;
    try {
      n = await c.pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "tokenCount" });
    } catch {
      complete = false;
      continue;
    }
    const count = Number(n > 5000n ? 5000n : n); // hard ceiling, mirrors read.ts MAX_TOKENS
    if (count <= 0) continue;
    try {
      addrs.push(...await Promise.all(
        Array.from({ length: count }, (_, i) =>
          c.pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "allTokens", args: [BigInt(i)] }),
        ),
      ));
    } catch {
      complete = false;
      continue;
    }
  }
  return { addresses: addrs, complete };
}

/** Every ArcV4Launcher token, newest first, summarised for the feed. The pad enumerator in
 *  lib/server/read.ts only walks the v3/v2 launchpads, so without this the v4 venue's launches
 *  never reach Discover. Returns [] when the launcher is not configured or enumeration is refused;
 *  a single token whose summary fails is dropped rather than failing the whole feed. */
export async function arcLauncherFeed(): Promise<TokenSummary[]> {
  const { addresses: addrs } = await arcLauncherAddresses();
  if (!addrs.length) return [];
  const out: TokenSummary[] = [];
  // Bounded concurrency: Arc's RPC drops parallel bursts. Summaries are per-token cached (fixedCache
  // + quote), so repeat polls are cheap. allTokens is oldest-first; reverse for newest-first.
  for (let i = addrs.length - 1; i >= 0; i -= 4) {
    const batch = addrs.slice(Math.max(0, i - 3), i + 1).reverse();
    const got = await Promise.all(batch.map((a) => arcLauncherSummary(a).catch(() => null)));
    for (const s of got) if (s) out.push(s);
  }
  // Two launchers interleave in time: keep the feed newest-first across both.
  if (out.length > 1) out.sort((a, b) => b.createdAt - a.createdAt);
  return out;
}

// ── incremental log sweeps (per token, in memory): trades and holder balances ──
interface Sweep { next: bigint; trades: Trade[]; balances: Map<string, bigint>; complete: boolean }
const sweeps = new Map<string, Sweep>();
const blockTs = new Map<bigint, number>();
const txFrom = new Map<string, string>();
/** What the PoolManager actually paid out per tx (token / quote, raw), net of the fees the pool keeps or pays to the
 *  platform, vault and hook. The Swap event's amounts are GROSS (pre-hook): a UNIPAD buy showed 47.1M tokens where the
 *  trader got 44.8M (x0.95; x0.72 inside the opening premium), and sells overstated USDC the same way (audit R5T-3). */
const txPaid = new Map<string, { token: bigint; quote: bigint }>();
const MAX_CHUNKS_PER_CALL = 60;

async function firstOk<T>(clients: PublicClient[], fn: (c: PublicClient) => Promise<T>): Promise<T> {
  let last: unknown;
  for (const cl of clients) {
    try { return await fn(cl); } catch (e) { last = e; }
  }
  throw last;
}

const sweepInflight = new Map<string, Promise<Sweep>>();
/** One sweep per token at a time: the token, trades and market routes poll concurrently. */
function sweep(c: Ctx, f: Fixed): Promise<Sweep> {
  const key = f.token.toLowerCase();
  let p = sweepInflight.get(key);
  if (!p) {
    p = sweepOnce(c, f).finally(() => sweepInflight.delete(key));
    sweepInflight.set(key, p);
  }
  return p;
}

type SwapLog = Awaited<ReturnType<PublicClient["getLogs"]>>[number] & { args: { amount0?: bigint; amount1?: bigint; sqrtPriceX96?: bigint } };
/** A chunk's pool swaps -> trades. A one-transaction bundle swap becomes one trade PER WALLET (its share). */
async function swapsToTrades(c: Ctx, f: Fixed, swaps: SwapLog[], from: bigint, to: bigint): Promise<Trade[]> {
  const key = f.token.toLowerCase();
  const out: Trade[] = [];
    const seeded = arcV4SeedRange(f.openMcapRaw, f.t0);
    // Bundle shares, block times and senders for every swap of the chunk: read together, not one after another.
    const live = swaps.filter((l) => !(l.args.amount0 === 0n && l.args.amount1 === 0n));
    const [shares] = await Promise.all([
      live.length ? bundleShares(c, f.token, from, to) : Promise.resolve(new Map<string, { wallet: Address; tokens: bigint }[]>()),
      Promise.all([...new Set(live.map((l) => l.blockNumber!))].filter((bn) => !blockTs.has(bn)).map(async (bn) => {
        blockTs.set(bn, Number((await c.pub.getBlock({ blockNumber: bn })).timestamp));
      })),
      // the receipt, not the bare tx: same one call, and its Transfer logs say what the pool really paid out
      Promise.all([...new Set(live.map((l) => l.transactionHash!))].filter((h) => !txFrom.has(h)).map(async (h) => {
        const rc = await c.pub.getTransactionReceipt({ hash: h });
        txFrom.set(h, rc.from);
        txPaid.set(h, arcPaidOut(rc.logs, { pm: f.pm, token: f.token, quote: f.quote, feeTo: [f.platform, f.vault, f.hook] }));
      })),
    ]);
    for (const l of live) {
      const bn = l.blockNumber!;
      const h = l.transactionHash!;
      const d = arcV4DecodeSwap(l.args.amount0!, l.args.amount1!, f.t0);
      const priceBase = arcV4Price(arcV4ClampSqrt(l.args.sqrtPriceX96!, seeded.lower, seeded.upper), f.t0, f.qdec);
      const parts = shares.get(h.toLowerCase());
      const total = parts?.reduce((a, x) => a + x.tokens, 0n) ?? 0n;
      if (parts && total > 0n) {
        // one bundle swap -> one trade per wallet, each its share of the swap
        for (const x of parts) {
          const w = Number((x.tokens * 1_000_000n) / total) / 1_000_000;
          out.push({ time: blockTs.get(bn)!, side: d.side, priceBase, baseAmount: (Number(d.quoteRaw) / 10 ** f.qdec) * w, tokenAmount: Number(x.tokens) / 1e18, trader: x.wallet, txHash: h, venue: "pool" });
        }
        const set = splitTxs.get(key) ?? new Set<string>();
        set.add(h.toLowerCase());
        splitTxs.set(key, set);
        continue;
      }
      // the side the pool pays out, NET of its fee, when this tx holds just this one swap of the pool (else gross)
      const paid = live.filter((x) => x.transactionHash === h).length === 1 ? txPaid.get(h) : undefined;
      const tokenRaw = d.side === "buy" && paid && paid.token > 0n && paid.token <= d.tokenRaw ? paid.token : d.tokenRaw;
      const quoteRaw = d.side === "sell" && paid && paid.quote > 0n && paid.quote <= d.quoteRaw ? paid.quote : d.quoteRaw;
      out.push({
        time: blockTs.get(bn)!, side: d.side, priceBase,
        baseAmount: Number(quoteRaw) / 10 ** f.qdec, tokenAmount: Number(tokenRaw) / 1e18, trader: getAddress(txFrom.get(h)!), txHash: h, venue: "pool",
      });
    }
  return out;
}

/** The newest `blocks` of a token's swaps, read straight from the head: while a restarted sweep is still walking the
 *  history, a viewer's new trades must not wait for it (the store de-duplicates them when the sweep arrives). */
async function recentTrades(c: Ctx, f: Fixed, blocks: bigint): Promise<Trade[]> {
  const head = await c.pub.getBlockNumber();
  const from = head > blocks ? head - blocks : 0n;
  const swaps = await firstOk(c.logs, (cl) => cl.getLogs({ address: f.pm, event: SWAP, args: { id: f.poolId }, fromBlock: from, toBlock: head }));
  return swapsToTrades(c, f, swaps as SwapLog[], from, head);
}

// THE SWEEP SURVIVES A RESTART. It lived only in memory, so every deploy re-read each launch from its first block:
// holders and the 24h stats read "not read yet" (and the token page hid its holders) until that finished. Its cursor,
// the holder balances and the last day's trades are saved on this server's volume (the trade store's meta table) and
// restored on the next start, which then continues from where it was.
const SNAP_EVERY_MS = 20_000;
const snapAt = new Map<string, number>();
type SweepSnap = { next: string; balances: [string, string][]; trades: Trade[] };
// Uni-stock pairs carry their quote in 18 dp: their snapshots live under their own key, so a snapshot written by a
// build that read every quote as 6-dp USDC is never restored for them.
const pairKeys = new Set<string>();
// v2: v1 snapshots may hold the double-counted balances above; they are dropped and each launch is re-swept once.
const snapKey = (key: string) => pairKeys.has(key) ? `arc-sweep:v3:q18:${key}` : `arc-sweep:v3:${key}`; // v3: trades net of the pool fee (R5T-3)
function restoreSweep(key: string, launchBlock: bigint): Sweep {
  try {
    const raw = metaGet(snapKey(key));
    if (raw) {
      const j = JSON.parse(raw) as SweepSnap;
      const next = BigInt(j.next);
      if (next >= launchBlock) {
        const trades = Array.isArray(j.trades) ? j.trades : [];
        // the restored bundle swaps are per-wallet rows too: mark them split, or the indexer re-records them under the
        // un-split key (tx + side + amount) - a duplicate row per wallet, and equal-sized wallets collapsed into one
        // (the tape showed 2 of 5 bundle buys after every deploy, 2026-10-28)
        const split = multiWalletTxs(trades);
        if (split.size) splitTxs.set(key, new Set([...(splitTxs.get(key) ?? []), ...split]));
        return { next, trades, balances: new Map(j.balances.map(([a, b]) => [a, BigInt(b)])), complete: false };
      }
    }
  } catch { /* unreadable snapshot: sweep from the launch */ }
  return { next: launchBlock, trades: [], balances: new Map(), complete: false };
}
function saveSweep(key: string, s: Sweep): void {
  if (Date.now() - (snapAt.get(key) ?? 0) < SNAP_EVERY_MS) return;
  snapAt.set(key, Date.now());
  const dayAgo = Date.now() / 1000 - 86_400;
  try {
    metaPut(snapKey(key), JSON.stringify({
      next: s.next.toString(),
      balances: [...s.balances.entries()].filter(([, b]) => b !== 0n).map(([a, b]) => [a, b.toString()]),
      trades: s.trades.filter((t) => t.time >= dayAgo).slice(-5_000),
    } satisfies SweepSnap));
  } catch { /* next save */ }
}

async function sweepOnce(c: Ctx, f: Fixed): Promise<Sweep> {
  const key = f.token.toLowerCase();
  if (f.qdec !== 6) pairKeys.add(key);
  const s: Sweep = sweeps.get(key) ?? restoreSweep(key, await launchBlockOf(c, f));
  sweeps.set(key, s);
  const head = await c.pub.getBlockNumber();
  let chunks = 0;
  try {
  while (s.next <= head && chunks < MAX_CHUNKS_PER_CALL) {
    const to = s.next + c.step - 1n > head ? head : s.next + c.step - 1n;
    // Serial reads: Arc endpoints drop concurrent log queries.
    const from = s.next;
    const swaps = await firstOk(c.logs, (cl) => cl.getLogs({ address: f.pm, event: SWAP, args: { id: f.poolId }, fromBlock: from, toBlock: to }));
    const transfers = await firstOk(c.logs, (cl) => cl.getLogs({ address: f.token, event: TRANSFER, fromBlock: from, toBlock: to }));
    // The trades FIRST: they need block/tx reads that fail under Arc's RPC quota, and a throw retries this chunk on the
    // next call. Folding the transfers before that counted them again on every retry (holders read 2-7x, saved to the
    // snapshot; audit 2026-11-02 r3-chain-1). Balances, trades and the cursor now move together or not at all.
    const trades = await swapsToTrades(c, f, swaps as unknown as SwapLog[], from, to);
    arcFoldTransfers(s.balances, transfers.map((l) => ({ from: l.args.from!, to: l.args.to!, value: l.args.value! })));
    s.trades.push(...trades);
    s.next = to + 1n;
    chunks++;
  }
  } catch {
    // A refused or dropped chunk: keep what was read, resume from it on the next call. The
    // market panel marks holders/trades unread until the sweep reaches the head.
  }
  s.complete = s.next > head;
  if (chunks) saveSweep(key, s);
  if (blockTs.size > 50_000) blockTs.clear();
  if (txFrom.size > 50_000) { txFrom.clear(); txPaid.clear(); }
  return s;
}

/** Only the trades the sweep found since `cursor` (its append-only list), and the next cursor. The indexer records
 *  these each tick instead of re-writing the whole history every second (that pinned the server's CPU). A cursor past
 *  the end (the sweep restarted with the process) starts again from 0. */
export async function arcLauncherNewTrades(address: string, cursor: number): Promise<{ trades: Trade[]; cursor: number } | null> {
  const c = ctx();
  if (!c) return null;
  const f = await fixedFor(c, address);
  if (!f) return null;
  const s = await sweep(c, f);
  const from = cursor <= s.trades.length ? cursor : 0;
  const fresh = s.trades.slice(from);
  // still catching up after a restart: the last ~20 minutes come straight from the head as well
  if (!s.complete) fresh.push(...(await recentTrades(c, f, 2_400n).catch(() => [])));
  return { trades: fresh, cursor: s.trades.length };
}

export async function arcLauncherTrades(address: string): Promise<Trade[] | null> {
  const c = ctx();
  if (!c) return null;
  const f = await fixedFor(c, address);
  if (!f) return null;
  const s = await sweep(c, f);
  return [...s.trades].sort((a, b) => b.time - a.time);
}

export async function arcLauncherMarket(address: string): Promise<MarketData | null> {
  const c = ctx();
  if (!c) return null;
  const f = await fixedFor(c, address);
  if (!f) return null;
  const [{ sqrt, liquidity }, q, s, pos] = await Promise.all([
    poolState(c, f), quoteUsd(f), sweep(c, f),
    // the venue's own locked position: the pool's ACTIVE liquidity reads 0 while the price sits at the range edge
    // (a fresh single-sided launch, or after a sell-back), though the whole position is still there
    c.pub.readContract({ address: f.venue, abi: POSITION_ABI, functionName: "positionOf", args: [f.token] }).catch(() => null),
  ]);
  const range = arcV4SeedRange(f.openMcapRaw, f.t0);
  const priceBase = arcV4Price(arcV4ClampSqrt(sqrt, range.lower, range.upper), f.t0, f.qdec); // audit B-2
  const held = pos && !pos[4] && pos[2] > 0n;
  const amt = held
    ? arcV4PositionAmounts(pos[2], sqrt, Number(pos[0]), Number(pos[1]), f.t0)
    : arcV4PositionAmounts(liquidity, sqrt, range.lower, range.upper, f.t0);
  const liquidityBase = Number(amt.quote) / 10 ** f.qdec + (Number(amt.token) / 1e18) * priceBase;
  const dayAgo = Date.now() / 1000 - 86_400;
  // (a multi-chain token: each remote fill counted once, in place of its replay; a not-yet-replayed fill counts now)
  const all = await withRemoteFills(requireChain("arc-mainnet").chainId, address, [...s.trades].sort((x, y) => x.time - y.time));
  const day = all.filter((t) => t.time >= dayAgo);
  const volume24hBase = day.reduce((a, t) => a + t.baseAmount, 0);
  const oldest = day.length ? day.reduce((a, t) => (t.time < a.time ? t : a)) : null;
  const priceChange24hPct = oldest && oldest.priceBase > 0 ? ((priceBase - oldest.priceBase) / oldest.priceBase) * 100 : 0;
  // Holders: every non-zero balance except pool plumbing. The allocation vault STAYS in the list
  // (it is supply kept aside, labelled on the page), as do allocation wallets.
  const infra = new Set([f.pm, f.venue, f.hook, f.launcher, f.token, DEAD, ZERO].map((a) => a.toLowerCase()));
  const real = [...s.balances.entries()].filter(([a, b]) => b > 0n && !infra.has(a)).sort((x, y) => (y[1] > x[1] ? 1 : -1));
  const topHolders = real.slice(0, 8).map(([a, b]) => ({ address: getAddress(a), pct: (Number(b) / 1e27) * 100, ageDays: 0 }));
  return {
    priceBase, priceUsd: priceBase * q.usd, quoteUsd: q.usd, quoteSymbol: f.quoteSym,
    mcapUsd: priceBase * SUPPLY * q.usd, mcapBase: priceBase * SUPPLY,
    liquidityUsd: liquidityBase * q.usd, liquidityBase,
    volume24hBase, volume24hUsd: volume24hBase * q.usd, txns24h: day.length,
    buys24h: day.filter((t) => t.side === "buy").length, sells24h: day.filter((t) => t.side === "sell").length, priceChange24hPct,
    holders: real.length, avgHolderAgeDays: 0, youngHolderPct: 0, topHolderPct: topHolders[0]?.pct ?? 0, sampledHolders: 0, topHolders,
    unread: [...(s.complete ? [] : [UNREAD_HOLDERS, UNREAD_TRADES]), ...(!q.live && q.usd > 0 ? [UNREAD_QUOTE_USD] : [])],
  };
}
