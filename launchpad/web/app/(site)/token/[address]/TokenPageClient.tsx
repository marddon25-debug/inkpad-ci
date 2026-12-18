"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import dynamic from "next/dynamic";
import clsx from "clsx";
import { readContract } from "wagmi/actions";
import { erc20Abi } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { Avatar, ModeBadge, SectorBadge, ProgressBar, Stat, UsdStat, EmptyState, TrustChip } from "@/components/ui";
import { Tick } from "@/components/Tick";
import { ExternalLink, Refresh, XLogo, Telegram, Discord, Globe, Copy } from "@/components/icons";
import { getSector } from "@/lib/sectors";
import { withBase } from "@/lib/basePath";
import { tokenHrefFor } from "@/lib/client/tokenChainLookup";
import { mirrorByAddress } from "@/lib/mirrors";
import { usePoll } from "@/lib/client/poll";
import { clientReachable } from "@/lib/client/reach";
import { useDevSet } from "@/lib/client/chartData";
import { useLiveTrades } from "@/lib/client/liveTrades";
import { SyncChip } from "@/components/SyncChip";
import type { TradeHistory } from "@/lib/tradeHistory";
import { canonical } from "@/lib/devWallets";
import { fromPadTrades } from "@/lib/chartAdapters";
/** Arc mainnet's Uniswap v4 PoolManager: it holds every launcher pool's tokens (lib/externalVenues.ts, chain 5042). */
const ARC_POOL_MANAGER = "0x8366a39cc670b4001a1121b8f6a443a643e40951" as const;
// The Move trade panel pulls in the Sui/Aptos wallet SDKs - load it client-only and only on a
// Move token page, so those heavy libs never touch SSR or the EVM pages.
const MoveTrade = dynamic(() => import("@/components/move/MoveTrade").then((m) => m.MoveTrade), {
  ssr: false,
  loading: () => (
    <div className="glass space-y-3 p-4">
      <div className="skeleton h-4 w-24 rounded" />
      <div className="skeleton h-9 rounded-lg" />
      <div className="skeleton h-9 rounded-lg" />
      <div className="skeleton h-10 rounded-lg" />
    </div>
  ),
});
// The EVM / Arc trade boxes and the Arc cards are their own chunks: another launchpad's Elysium token (rendered by
// ElysiumTokenPanel) never downloads them - they were ~128 KB gz of its first load (measured 2026-11-11, RAVE on a
// throttled phone: price at 7.6 s). Every other token starts them at mount, beside the token read (useEffect below).
// (the real box's height on a phone, ~470 px, so the cards under it do not jump when it arrives; #trade stays static)
const TradeBoxSkeleton = () => (
  <div className="glass min-h-[470px] space-y-3 p-4">
    <div className="skeleton h-4 w-24 rounded" />
    <div className="skeleton h-9 rounded-lg" />
    <div className="skeleton h-9 rounded-lg" />
    <div className="skeleton h-10 rounded-lg" />
  </div>
);
const loadTradePanel = () => import("@/components/TradePanel");
const loadArcVenueTrade = () => import("@/components/arc/ArcVenueTrade");
const TradePanel = dynamic(() => loadTradePanel().then((m) => m.TradePanel), { ssr: false, loading: TradeBoxSkeleton });
const ArcVenueTrade = dynamic(() => loadArcVenueTrade().then((m) => m.ArcVenueTrade), { ssr: false, loading: TradeBoxSkeleton });
const ArcSplitClaim = dynamic(() => import("@/components/arc/ArcSplitClaim").then((m) => m.ArcSplitClaim), { ssr: false });
const TokenHubStrip = dynamic(() => import("@/components/arc/TokenHubStrip").then((m) => m.TokenHubStrip), { ssr: false });
const TaxCollectCard = dynamic(() => import("@/components/arc/TaxCollectCard").then((m) => m.TaxCollectCard), { ssr: false });
const CommunityTreasuryCard = dynamic(() => import("@/components/arc/CommunityTreasuryCard").then((m) => m.CommunityTreasuryCard), { ssr: false });
// A Solana market (?chain=solana-devnet) is read and traded in the browser through @solana/kit and
// the Wallet Standard; that page loads only for a Solana chain key.
const SolanaMarket = dynamic(() => import("@/components/sol/SolanaMarket").then((m) => m.SolanaMarket), {
  ssr: false,
  loading: () => <div className="glass mx-auto max-w-xl p-5 text-sm text-mut">Loading the Solana market…</div>,
});
// A Tron market (?chain=tron-nile / tron-mainnet) is read over TronGrid and traded through
// TronLink in the browser; that page loads only for a Tron chain key.
const TronMarket = dynamic(() => import("@/components/tron/TronMarket").then((m) => m.TronMarket), {
  ssr: false,
  loading: () => <div className="glass mx-auto max-w-xl p-5 text-sm text-mut">Loading the Tron market…</div>,
});
// A TON market (?chain=ton-testnet) is read through /api/ton and traded through TonConnect; that
// page loads only for a TON chain key.
const TonMarketPage = dynamic(() => import("@/components/ton/TonMarketPage").then((m) => m.TonMarketPage), {
  ssr: false,
  loading: () => <div className="glass mx-auto max-w-xl p-5 text-sm text-mut">Loading the TON market…</div>,
});
// A Stellar market (?chain=stellar-testnet) is read and traded in the browser through
// @stellar/stellar-sdk and the Stellar Wallets Kit; that page loads only for a Stellar chain key.
const StellarMarket = dynamic(() => import("@/components/stellar/StellarMarket").then((m) => m.StellarMarket), {
  ssr: false,
  loading: () => <div className="glass mx-auto max-w-xl p-5 text-sm text-mut">Loading the Stellar market…</div>,
});
const RewardsPanel = dynamic(() => import("@/components/RewardsPanel").then((m) => m.RewardsPanel), { ssr: false });
const CommunityRewards = dynamic(() => import("@/components/CommunityRewards").then((m) => m.CommunityRewards), { ssr: false });
const CreatorFeesEvm = dynamic(() => import("@/components/fees/CreatorFeesEvm").then((m) => m.CreatorFeesEvm), { ssr: false });
const MultiChainPanel = dynamic(() => import("@/components/multichain/MultiChainPanel").then((m) => m.MultiChainPanel), { ssr: false });
const CircleChainsPanel = dynamic(() => import("@/components/cctpx/CircleChainsPanel").then((m) => m.CircleChainsPanel), { ssr: false });
const LzPanel = dynamic(() => import("@/components/multichain/LzPanel").then((m) => m.LzPanel), { ssr: false });
const UnipadOnElysium = dynamic(() => import("@/components/cctpx/UnipadOnElysium").then((m) => m.UnipadOnElysium), { ssr: false });
const DeployerBundlePanel = dynamic(() => import("@/components/bundle/DeployerBundlePanel").then((m) => m.DeployerBundlePanel), { ssr: false });
import { ReferEarn } from "@/components/ReferEarn";
const AllowlistPanel = dynamic(() => import("@/components/AllowlistPanel").then((m) => m.AllowlistPanel), { ssr: false });
const FeeOnTransferPanel = dynamic(() => import("@/components/FeeOnTransferPanel").then((m) => m.FeeOnTransferPanel), { ssr: false });
import { MarketStat } from "@/components/MarketStat";
const HoldersPanel = dynamic(() => import("@/components/HoldersPanel").then((m) => m.HoldersPanel), { ssr: false });
import { useArcAllocations } from "@/components/arc/ArcAllocationsCard";
import { ARC_TAX_SPLIT_ON } from "@/lib/arcTaxSplit";
// Sui live orders: client-only (Sui wallet SDKs never load on EVM pages).
const SuiOrdersCard = dynamic(() => import("@/components/sui/orders/SuiOrdersCard").then((m) => m.SuiOrdersCard), { ssr: false });
const MoveHolders = dynamic(() => import("@/components/move/MoveHolders").then((m) => m.MoveHolders), { ssr: false });
const IndexabilityPanel = dynamic(() => import("@/components/IndexabilityPanel").then((m) => m.IndexabilityPanel), { ssr: false });
const Comments = dynamic(() => import("@/components/Comments").then((m) => m.Comments), { ssr: false });
const TokenCallouts = dynamic(() => import("@/components/account/Callouts").then((m) => m.TokenCallouts), { ssr: false });
const TokenOrdersPanel = dynamic(() => import("@/components/account/MyOrders").then((m) => m.TokenOrdersPanel), { ssr: false });
import { ACCOUNTS_ENABLED, CALLOUT_CHAINS } from "@/lib/account/flag";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import { useAccount } from "wagmi";
import type { TokenSummary } from "@/components/TokenCard";
import { launchTaxActive, launchTaxTitle } from "@/components/TokenCard";
import { AntiSnipePanel } from "@/components/AntiSnipePanel";
import { isUnread, UNREAD_HOLDERS, UNREAD_LIQUIDITY, UNREAD_QUOTE_USD, UNREAD_TRADES, type WithUnread } from "@/lib/unread";
import { useChain } from "@/components/ChainProvider";
import { quotesFor, CHAINS, ARC_MAINNET_CHAIN_ID, v2DexName, solanaChain, tronChain, stellarChain, mainnetTarget } from "@/lib/chains";
import { tonChain } from "@/lib/ton/config";
const V2FeePanel = dynamic(() => import("@/components/V2Fees").then((m) => m.V2FeePanel), { ssr: false });
import { OnchainFeePanel } from "@/components/OnchainFeePanel";
import { ArcFeeFlow } from "@/components/fees/FeeFlowPanel";
// The hook alone (no card): an Arc launch folds the platform share into the Supply card.
import { usePlatformSupply } from "@/components/PlatformSupplyCard";
import { SUPPLY_ASIDE_WALLETS } from "@/lib/supplyAsideWallets";
const PlatformSupplyCard = dynamic(() => import("@/components/PlatformSupplyCard").then((m) => m.PlatformSupplyCard), { ssr: false });
import { Flame, ArrowLeft, ArrowRight, Users, ShieldCheck, Check, CaretUp, CaretDown, Trending, Sliders } from "@/components/icons";
import { fmtPrice, fmtBase, fmtCompact, fmtAge, shortAddr, timeAgo } from "@/lib/format";
import { AddrName } from "@/components/AddrName";
import { homeOfCopy, remoteChain } from "@/lib/multichain/oraclePools";
import { STARKNET_DOMAIN, STARKNET_SEPOLIA_DOMAIN } from "@/lib/multichain/core";
import { readUsd } from "@/lib/usd";
import type { MarketData } from "@/lib/server/marketdata";
import type { ElysiumDetail } from "@/lib/elysium/market";
import type { ElysiumCandleSeed } from "@/components/elysium/ElysiumMarket";
import { ChainLogo } from "@/components/ChainLogo";
import { TokenMarketStrip } from "@/components/TokenMarketStrip";
const KycApplyPanel = dynamic(() => import("@/components/KycApplyPanel").then((m) => m.KycApplyPanel), { ssr: false });
const GetListedPanel = dynamic(() => import("@/components/listing/GetListedPanel").then((m) => m.GetListedPanel), { ssr: false });
import { LearnMore } from "@/components/LearnMore";
import { VerifiedBadge } from "@/components/arc/VerifiedBadge";
import { ARC_DYN_FEE_HOOKS } from "@/lib/arcFeeResolver";
import { TopHoldersCard } from "@/components/TopHoldersCard";
import { TradeFilterBar } from "@/components/trades/TradeFilterBar";
import { BiggestTrades } from "@/components/trades/BiggestTrades";
import { filterTrades, isBigTrade, NO_FILTER, type TradeFilter } from "@/lib/bigTrades";
import { HOLDER_TAGS } from "@/lib/holderTags";
import { QuoteLogo } from "@/components/QuoteLogo";
// Elysium: a token from any other launchpad (Boxa, Kleos, Elys Pump, …) is not a pad launch, so the pad readers below
// 404 it after ~4 s. ElysPad's indexer already has its chart, tape, traders and stats (one cached read): that panel.
// Server-rendered (header + stat tiles from `initial`; chart, tape and trade box mount after hydration inside the panel).
const ElysiumTokenPanel = dynamic(() => import("@/components/elysium/ElysiumMarket").then((m) => m.ElysiumTokenPanel));
/** What the server page read for an Elysium token (app/(site)/token/[address]/page.tsx): the indexer's detail (null: no
 *  pool, so our pad's page), when it was read, and the opening timeframe's candles. */
export type ElysSeed = { detail: ElysiumDetail | null; at: number; candles?: ElysiumCandleSeed };
// The layout's seed (./layout.tsx, a direct load only) reaches the page through this, not a prop: the page component is
// synchronous so nothing suspends ahead of the header (./page.tsx).
const ElysSeedCtx = createContext<ElysSeed | undefined>(undefined);
export function ElysSeedProvider({ value, children }: { value?: ElysSeed; children: React.ReactNode }) {
  return <ElysSeedCtx.Provider value={value}>{children}</ElysSeedCtx.Provider>;
}
const elysKindOf = (d: ElysiumDetail | null): "pad" | "other" =>
  d?.pool && ![d.pool, ...(d.pools ?? [])].some((p) => (p?.hooks ?? "").toLowerCase() === ELYSIUM_PAD_VENUE) ? "other" : "pad";
const ELYSIUM_PAD_VENUE = (mainnetTarget("elysium-mainnet")?.contracts.router ?? "").toLowerCase();
import { tapeKey } from "@/lib/bundleDesk";
import { useChartRate } from "@/lib/client/useChartRate";
import { ChartBootPlaceholder, ChartBootProvider } from "@/components/ChartBoot";

// TokenChart: the token's own trades as candles + buy/sell markers, folded into GeckoTerminal's
// candles where the pool is indexed (the indexer's history, the chain's newest trades).
// Below-the-fold cards (most render only for the creator, or far down the column) mount when they near the viewport:
// their code and their reads wait for a scroll (components/WhenVisible.tsx; measured 2026-11-11 on a throttled phone).
import { WhenVisible } from "@/components/WhenVisible";
// (until its chunk arrives: the seeded candles as a server-rendered SVG in the same box, components/ChartBoot.tsx)
const TokenChart = dynamic(() => import("@/components/TokenChart").then((m) => m.TokenChart), { ssr: false, loading: () => <ChartBootPlaceholder /> });

// Stable identity, so the chart's memo does not recompute while the trades load.
const EMPTY_TRADES: Trade[] = [];


interface Trade {
  time: number;
  side: "buy" | "sell";
  priceBase: number;
  baseAmount: number;
  tokenAmount: number;
  trader: string;
  txHash: string;
  venue: "curve" | "pool";
  /** a multi-chain token's fill on another chain (the route puts it in place of its home replay) */
  fromChain?: number;
  homeTx?: string;
  pending?: boolean;
}

/** /token/<address>?chain=<key>: a Solana chain key renders the Solana market page (its own
 *  reads and wallet); every other key renders the EVM/Move page below, unchanged. */
export default function TokenPage() {
  const elysSeed = useContext(ElysSeedCtx);
  const { address } = useParams<{ address: string }>();
  const params = useSearchParams();
  const router = useRouter();
  // A MULTI-CHAIN TOKEN'S COPY (its Robinhood / Starknet market's token) opens the home token's page: one chart, with
  // every chain's fills on it (the trades route merges them), never an empty separate one.
  const copyHome = useMemo(() => {
    const ch = params.get("chain") ?? "";
    const id = ch === "starknet" ? STARKNET_DOMAIN : ch === "starknet-sepolia" ? STARKNET_SEPOLIA_DOMAIN : CHAINS.find((c) => c.key === ch)?.chainId;
    const h = id != null && address ? homeOfCopy(id, address) : null;
    const key = h ? CHAINS.find((c) => c.chainId === h.home)?.key : null;
    if (h && key) return `/token/${h.homeToken}?chain=${key}`;
    // A Uni stock (UniTSLA...) is not a launch: it opens its own stock page (price, chart, backing, trade).
    const uni = address ? mirrorByAddress(address) : null;
    return uni ? `/stocks/arc?a=${encodeURIComponent(uni.symbol)}` : null;
  }, [params, address]);
  useEffect(() => { if (copyHome) router.replace(copyHome); }, [copyHome, router]);
  if (copyHome) return null;
  const sol = solanaChain(params.get("chain"));
  if (sol) return <SolanaMarket cfg={sol} mint={address} />;
  const tron = tronChain(params.get("chain"));
  if (tron) return <TronMarket cfg={tron} token={address} />;
  const stl = stellarChain(params.get("chain"));
  if (stl) return <StellarMarket cfg={stl} token={address} />;
  const tonCfg = tonChain(params.get("chain"));
  if (tonCfg) return <TonMarketPage cfg={tonCfg} curve={address} />;
  return <ChainTokenPage elysSeed={elysSeed} />;
}

function ChainTokenPage({ elysSeed }: { elysSeed?: ElysSeed }) {
  const { address } = useParams<{ address: string }>();
  const { chain, cfg, setChain } = useChain();
  const params = useSearchParams();
  const [copied, setCopied] = useState(false);
  const [recheck, setRecheck] = useState(false);
  // The user's OWN browser reaching a link our datacenter probe couldn't (Cloudflare/WAF
  // fronts serve real visitors but 403 a cloud IP). Only ever rescues a server "none".
  const [clientUp, setClientUp] = useState(false);
  // Trades / Holders / Community share one slot under the chart instead of three stacked cards.
  const [tab, setTab] = useState<"trades" | "holders" | "community" | "calls">("trades");
  const [allTrades, setAllTrades] = useState(false); // the tape shows 10 rows until asked for the rest
  const { address: viewer } = useAccount();
  // Phones: the secondary stats fold away so the chart is on the first screen.
  const [moreStats, setMoreStats] = useState(false);

  // A token address is only meaningful WITH its chain, and every link we emit carries
  // ?chain= (the sitemap, the token-info feed, the share card). Without this the chain came
  // from localStorage, so a crawler or anyone opening a shared link resolved the token
  // against whatever chain that browser last used, and a real token read as "not found".
  const wanted = params.get("chain") ?? "";
  // Fire only when the URL param changes, NOT on every chain change: depending on `chain`
  // made a later Nav switch re-trigger this and snap the network back to the URL's ?chain=,
  // killing the global switcher on any token page reached via an internal link. Reading
  // `chain` without depending on it is safe (setChain to the same value is a no-op).
  useEffect(() => {
    if (wanted && wanted !== chain && CHAINS.some((c) => c.key === wanted)) setChain(wanted);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted, setChain]);

  // OPENED WITHOUT ?chain= (an old link, a pasted address): find the token's own network in the
  // all-networks feed and open it there, rather than reading it on whatever chain this browser
  // used last. Not found anywhere: fall through to the active chain, as before.
  const router = useRouter();
  const [lookup, setLookup] = useState<"idle" | "looking" | "done">(wanted ? "done" : "idle");
  useEffect(() => {
    if (wanted) return;
    let dead = false;
    setLookup("looking");
    // lib/client/tokenChainLookup.ts: every launch (owner's hidden ones too) + any Elysium launchpad's token, not the feed
    tokenHrefFor(address, (u) => fetch(u, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)), withBase)
      .then((href) => {
        if (dead) return;
        if (href) router.replace(href);
        else setLookup("done");
      })
      .catch(() => { if (!dead) setLookup("done"); });
    return () => { dead = true; };
  }, [wanted, address, router]);
  // Until the page's network is the token's own, read nothing (a read on the wrong chain is a
  // "not found" flash for a real token).
  const ready = (wanted ? true : lookup === "done") && !(wanted && wanted !== chain && CHAINS.some((c) => c.key === wanted));

  // Four payloads, three requests, three cadences. Price moves fastest; the market panel
  // (holders, liquidity, 24h volume) is a heavy server-side scan that nobody reads twice a
  // minute; candles are DERIVED from the trades, so /candles is no longer fetched at all.
  // persist so a revisit paints the header price + chart baseline instantly from sessionStorage
  // (revalidated on the first tick), instead of waiting for a cold fetch behind the skeleton.
  // Elysium: ask the indexer at once whether this is one of our pad's launches (any of its pools hooked by our venue).
  // "other" = another launchpad's token, shown from the indexer; "pad" / unknown = the pad page below.
  // Started on the URL's ?chain= alone (not after the network switch), together with the panel's code chunk, and the
  // answer is handed to the panel: one indexer read, nothing in series (paint 2026-11-05: 1.1-5.4 s cold before).
  // Without ?chain=, only once the lookup has answered: the remembered network alone opened an Arc token as an Elysium one
  // ("Token not found on any HYPE pool") before the lookup could send the page to the token's own network (2026-11-11).
  const elysWanted = wanted === "elysium-mainnet" || (!wanted && lookup === "done" && chain === "elysium-mainnet");
  // Seeded by the server page when it read the indexer for this token (the same check as the read below): no client re-read.
  const [elys, setElys] = useState<{ kind: "pad" | "other"; detail: ElysiumDetail | null } | null>(() => (elysSeed ? { kind: elysKindOf(elysSeed.detail), detail: elysSeed.detail } : null));
  const seededFor = useRef(elysSeed ? address : "");
  useEffect(() => {
    // NOT consumed on the first run: StrictMode (dev) runs this effect twice, and a one-shot marker dropped the seed on the
    // second run (setElys(null) + a re-read, so the panel lost initialCandles; ElysPad, 2026-11-11). Kept for as long as
    // this is the seeded address; another address clears it below, so coming back re-reads.
    if (seededFor.current && seededFor.current === address) { void import("@/components/elysium/ElysiumMarket"); return; }
    seededFor.current = "";
    setElys(null);
    if (!elysWanted) return;
    let dead = false;
    void import("@/components/elysium/ElysiumMarket");
    fetch(withBase(`/api/elysium/market/token/${address}`), { cache: "no-store" }).then((r) => (r.ok ? r.json() : null))
      .then((d: ElysiumDetail | null) => {
        if (dead) return;
        if (!d?.pool) { setElys({ kind: "pad", detail: null }); return; }
        setElys({ kind: elysKindOf(d), detail: d });
      }).catch(() => { if (!dead) setElys({ kind: "pad", detail: null }); });
    return () => { dead = true; };
  }, [elysWanted, address]);
  const elysOther = elysWanted && elys?.kind === "other";
  // Every token but another launchpad's Elysium token needs a trade box: fetch both chunks now, in parallel with the
  // token read, so the box paints with the data (an Elysium token waits for the indexer's answer: "pad" = ours).
  useEffect(() => {
    if (elysWanted && elys?.kind !== "pad") return;
    void loadTradePanel(); void loadArcVenueTrade();
  }, [elysWanted, elys?.kind]);
  // The pad readers wait for that answer on Elysium (they 404 another launchpad's token after ~4 s anyway).
  const padReads = ready && !(elysWanted && elys?.kind !== "pad");
  const tq = usePoll<{ token: TokenSummary }>(padReads ? withBase(`/api/token/${address}?chain=${chain}`) : null, { every: 10_000, persist: true });
  // 5s. At 2s every open tape was 30 function invocations a minute, each one a billed
  // (Active CPU) request even on a server-cache hit; the route is now CDN-cached for 3s too,
  // so viewers share one read and a new trade still lands within a few seconds.
  // The tape every 15 s: the last 24 h, never under the newest 200, at most 2,000 (&limit=, + `total`; the chart's
  // history is server candles, components/TokenChart padCandles). The NEWEST trades come from the live poll below (3 s, only what is
  // newer than the last trade seen), so a buy or sell lands in the list and the chart in seconds.
  // (from the trade store: `syncing` while the indexer is still reading the token's history, then
  // every 4 s so the list fills in as it does)
  const [tradesSyncing, setTradesSyncing] = useState(false);
  const trq = usePoll<{ trades: Trade[]; syncing?: boolean; history?: TradeHistory; total?: number }>(padReads ? withBase(`/api/token/${address}/trades?chain=${chain}&limit=2000`) : null, { every: tradesSyncing ? 4_000 : 15_000, persist: true });
  useEffect(() => setTradesSyncing(!!trq.data?.syncing), [trq.data?.syncing]);
  // persist: a revisit paints the last holders/liquidity at once; a new trade on the tape re-reads it (below).
  const mq = usePoll<{ market: MarketData | null }>(padReads ? withBase(`/api/token/${address}/market?chain=${chain}`) : null, { every: 10_000, persist: true });
  // Arc launcher: the supply kept aside at launch (public), also used to label holders.
  const arcAlloc = useArcAllocations(address, ready && chain === "arc-mainnet");
  // An ArcV4Launcher token: Uniswap v4 pool held by the venue, traded through it.
  const arcLaunched = chain === "arc-mainnet" && !!arcAlloc?.launched;
  // Arc launcher: the platform's share joins the Supply card instead of its own card.
  const arcPlatform = usePlatformSupply(chain, address, true, ready && arcLaunched).r;
  // Arc launcher: the pool's holding (Uniswap v4 PoolManager balance), listed first in Top holders.
  const [arcPool, setArcPool] = useState<{ address: string; pct: number } | null>(null);
  const holdersBump = mq.data?.market?.holders;
  useEffect(() => {
    if (!arcLaunched) { setArcPool(null); return; }
    let dead = false;
    readContract(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID, address: address as `0x${string}`, abi: erc20Abi, functionName: "balanceOf", args: [ARC_POOL_MANAGER] })
      .then((b) => { if (!dead) setArcPool({ address: ARC_POOL_MANAGER, pct: Number(b / 10n ** 12n) / 1e6 / 1e7 }); })
      .catch(() => {});
    return () => { dead = true; };
  }, [arcLaunched, address, holdersBump]);
  const refreshToken = tq.refresh;
  const refreshTrades = trq.refresh;
  const refreshMarket = mq.refresh;

  const token = tq.data?.token ?? null;
  const market = mq.data?.market ?? null;
  const liveUrl = useMemo(
    // padReads, like the other pad reads above: an Elysium token from another launchpad has no pad tape here (it polled
    // /api/token/…/trades every 1.5 s for nothing; its tape comes from ElysPad's indexer).
    () => (padReads ? (since: number, fresh: boolean) => withBase(`/api/token/${address}/trades?chain=${chain}&since=${since}${fresh ? "&fresh=1" : ""}`) : null),
    [padReads, address, chain],
  );
  const live = useLiveTrades<Trade>({
    url: liveUrl,
    base: trq.data?.trades ?? EMPTY_TRADES,
    key: (t) => `${t.venue}:${tapeKey(t)}`,
    time: (t) => t.time,
    every: 1_500, // new trades on the chart and tape within ~1-2 s
    optimisticToken: address, // this page's own bundle trades: on the chart the moment they're mined
    authoritative: true, // (the trades route answers the whole window: a multi-chain fill's row replaced in place)
  });
  const trades = live.trades;
  // Holders move with trades: re-read the market (holders, liquidity) ~1 s after a new trade shows on the tape
  // - anyone's, not just the viewer's - at most once every 2.5 s, instead of waiting for the 10 s poll.
  const newestTrade = trades.length ? trades.reduce((m, t) => (t.time > m.time ? t : m), trades[0]).txHash : "";
  const lastHolderRead = useRef(0);
  useEffect(() => {
    if (!newestTrade || !ready) return;
    const wait = Math.max(1_000, lastHolderRead.current + 2_500 - Date.now());
    const t = setTimeout(() => { lastHolderRead.current = Date.now(); mq.refresh(); }, wait);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newestTrade, ready]);
  // A FAILED SCAN AND AN EMPTY HISTORY ARE NOT THE SAME THING. The route returns
  // `{trades: []}` for both (apiFail's fallback), which is how a broken getLogs window showed
  // as "No trades yet" on tokens that had traded. When the route reports an error, say so.
  // A request that failed outright (timeout, 5xx with no body) left `data` null and also read
  // as "No trades yet"; so did the first, still-pending read of a cold tape (Arc: ~20 s).
  const tradesFailed = !!(trq.data as { error?: string } | undefined)?.error || (!trq.data && !!trq.error);
  // (whichever answers first paints the list: the live poll never waits on a cold full sweep)
  const tradesLoading = (trq.loading && !live.liveAt) || (!trq.data && live.pending) || !!trq.data?.syncing;
  const err = tq.error;

  // Fresh liveness probe for utility tokens (bypasses the server cache). Only subscribed
  // when there is something to probe.
  const utilityUrl = token && getSector(token.sector).utility ? token.utilityUrl : "";
  const probe = usePoll<{ live: boolean; state?: "live" | "down" | "none" }>(utilityUrl ? withBase(`/api/utility?url=${encodeURIComponent(utilityUrl)}`) : null, { every: 60000 });

  // When the server could only answer "none" (up, but it turned our cloud IP away), ask the
  // user's own browser. A reachable there is the product serving THEM, so it lifts the chip
  // out of "unconfirmed" - it can never turn a real "down" (their 404/5xx) green.
  const serverNone = !!utilityUrl && (probe.data ? (probe.data.state ?? (probe.data.live ? "live" : "none")) === "none" : token?.utilityLive === "none");
  useEffect(() => {
    if (!serverNone) { setClientUp(false); return; }
    let ok = true;
    clientReachable(utilityUrl).then((up) => { if (ok) setClientUp(up); });
    return () => { ok = false; };
  }, [serverNone, utilityUrl]);

  const refreshAll = useCallback(() => {
    refreshToken();
    refreshTrades();
    refreshMarket();
  }, [refreshToken, refreshTrades, refreshMarket]);

  // After the user's own trade, refresh now and again shortly after so the new buy/sell shows
  // immediately (the event is on-chain the moment the receipt lands; the second pass covers RPC
  // head lag).
  const kickLive = live.kick;
  const refreshSoon = useCallback(() => {
    kickLive(true); // the viewer's own trade: a read of the newest blocks now, 1.5 s and 4 s later
    refreshAll();
    setTimeout(refreshAll, 1500);
  }, [refreshAll, kickLive]);

  // Oldest first, whatever order the source answered in (the Arc v4 sweep answers newest first,
  // which drew the whole tape as one bar and listed the OLDEST 25 trades as the latest).
  const tradesAsc = useMemo(() => {
    for (let i = 1; i < trades.length; i++) if (trades[i].time < trades[i - 1].time) return [...trades].sort((a, b) => a.time - b.time);
    return trades;
  }, [trades]);
  // newest first; a one-tx bundle's wallets (same time) in a fixed order, so rows never jump
  const newest = useMemo(() => [...tradesAsc].sort((a, b) => b.time - a.time || a.txHash.localeCompare(b.txHash) || b.tokenAmount - a.tokenAmount), [tradesAsc]);
  // The Trades tab counts the token's WHOLE history: the tape now carries only the last 24 h (never under 200), and the
  // route says how many there are in all. Trades that landed after that answer (the live poll) count too.
  const tradesTotal = Math.max(trq.data?.total ?? 0, newest.length);
  // The dev's wallets (creator + wallets it funded at launch): their trades are marked on the chart.
  // padReads: an Elysium token from another launchpad (Boxa, Kleos…) has no launch record here, so /api/dev-wallets
  // could only answer 404 (console noise, 2026-11-07); its page is ElysiumTokenPanel, which draws no dev marks.
  const devs = useDevSet(padReads ? chain : null, address, [token?.creator]);

  // USD conversion. The token summary already carries server-converted USD, so price/mcap
  // and the USD chart render on first paint instead of waiting for the /market round-trip;
  // /market then refines them (it also supplies liquidity, volume and 24h change).
  const qUsd = market?.quoteUsd ?? (token && token.priceBase > 0 ? token.priceUsd / token.priceBase : 0);
  // WHICHEVER PAYLOAD THE RATE CAME FROM IS THE ONE THAT KNOWS WHETHER IT WAS READ, so the
  // `??` above picks the source for both. `qUsd > 0` alone was not enough: ./server/prices
  // serves a fixed anchor when CoinGecko refuses, so the rate is POSITIVE and wrong, and the
  // whole y-axis below was denominated in it with nothing on screen saying so.
  const usdRef: WithUnread | null = market ?? token;
  const qUsdRead = qUsd > 0 && !isUnread(usdRef, UNREAD_QUOTE_USD);
  // Big trades (lib/bigTrades.ts): a trade's USD value only when the quote's USD price is READ (never a guess), so an
  // unread price never makes a trade "big". The tape filters (side, minimum $, wallet) and the Biggest panel use it.
  const usdOfTrade = useCallback((t: { baseAmount: number }) => (qUsdRead ? t.baseAmount * qUsd : null), [qUsdRead, qUsd]);
  const [tapeFilter, setTapeFilter] = useState<TradeFilter>(NO_FILTER);
  const filtered = useMemo(() => filterTrades(newest, tapeFilter, usdOfTrade), [newest, tapeFilter, usdOfTrade]);
  const recent = useMemo(() => filtered.slice(0, 200), [filtered]);

  // The trades in the chart's unit: USD when the quote's USD price was read, else the quote asset.
  // (at a held rate: the live one rescaled every past candle on each poll and the chart "moved" - lib/chartRate)
  const chartQUsd = useChartRate(qUsdRead ? qUsd : 0, `${chain}:${address}`);
  // USD once the rate was read, and it stays USD through a refused re-read (the held rate carries it):
  // flipping to quote units and back on a flaky price read redrew the whole chart.
  const chartUsd = chartQUsd > 0;
  const chartTrades = useMemo(() => fromPadTrades(tradesAsc, chartUsd ? chartQUsd : 1, chartQUsd), [tradesAsc, chartUsd, chartQUsd]);

  // The pool's own token balance, as a share of the fixed 1e9 supply. One cheap read, and
  // the only honest source: everything else is a guess about a position whose shape changes.
  //
  // ABOVE the `!token` early return, and it has to stay there. Below it these two hooks only
  // run once the token has loaded, so the render that follows calls more hooks than the one
  // before it and React throws outright. Every guard here already tolerates a null token,
  // which is what makes hoisting it safe.
  const [poolPct, setPoolPct] = useState<number | null>(null);
  useEffect(() => {
    const pool = token?.pool;
    const addr = token?.address;
    if (!pool || !addr || !/^0x[0-9a-fA-F]{40}$/.test(pool) || !/^0x[0-9a-fA-F]{40}$/.test(addr)) { setPoolPct(null); return; }
    let dead = false;
    readContract(wagmiConfig, {
      chainId: cfg.chainId, address: addr as `0x${string}`,
      abi: [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] }] as const,
      functionName: "balanceOf", args: [pool as `0x${string}`],
    })
      .then((b) => { if (!dead) setPoolPct(Number(((b as bigint) * 10000n) / (1_000_000_000n * 10n ** 18n)) / 100); })
      .catch(() => { if (!dead) setPoolPct(null); });
    return () => { dead = true; };
  }, [token?.pool, token?.address, cfg.chainId]);

  // Another launchpad's Elysium token is the panel alone: rendered as soon as the indexer's answer is known (on the
  // server too, from the seed), without waiting for the network switch the pad page needs.
  const elysProps = elysSeed && elys?.detail === elysSeed.detail ? { initialAt: elysSeed.at, initialCandles: elysSeed.candles } : {};
  if (elysOther) return <ElysiumTokenPanel address={address.toLowerCase()} initial={elys?.detail ?? undefined} {...elysProps} />;
  if (!ready) return <TokenSkeleton />;
  if (elysWanted && err && !token) return <ElysiumTokenPanel address={address.toLowerCase()} initial={elys?.detail ?? undefined} {...elysProps} />;
  // Sui/Aptos: no v2 fallback to try; the API's words (e.g. "Aptos devnet was reset, relaunching…") are the answer.
  if (err && !token && cfg.kind === "move") return <div className="glass max-w-md border-warn/40 p-6 text-sm text-warn">{err}</div>;
  if (err && !token) {
    // The v3 indexer answered and does not know this address. That is usually a real 404 -
    // but it is ALSO what a v2 launch looks like here, because the feed reads the v3
    // Launchpad's getLaunch and a V2Launcher token is not in it. So before calling it
    // missing, ask the address itself: a V2LaunchToken answers feeConfig(), and its whole
    // (immutable) fee contract is worth more to whoever followed this link than an error is.
    return (
      <div className="max-w-md">
        <V2FeePanel
          token={address}
          chain={chain}
          dex={v2DexName(cfg)}
          note={
            <p className="text-[11px] leading-snug text-mut">
              Direct v2 launch. Market data is temporarily unavailable; fees are read live.
            </p>
          }
          fallback={<div className="glass border-danger/40 p-6 text-sm text-danger">Token unavailable: {err}</div>}
        />
      </div>
    );
  }
  if (!token) return <TokenSkeleton />;

  const onCurve = token.mode === "CURVE" && !token.graduated;
  // Elysium: the pad quotes in WHYPE but people pay and think in HYPE (owner 2026-11-04) - display only; logic keeps the
  // real symbol. And every Elysium pad launch trades in a Uniswap v4 pool (PadV4Venue), never "V3-LP".
  const elysPad = chain === "elysium-mainnet";
  const quoteShown = elysPad && /^WHYPE$/i.test(token.quoteSymbol ?? "") ? "HYPE" : token.quoteSymbol;
  const isMove = cfg.kind === "move";
  const mv = cfg.move;
  // Move object/account ids aren't EVM addresses and their explorers use a different path,
  // so build those links the way MoveTrade does instead of the EVM `/address/<a>` form.
  // `kind` matters on Sui only: a market is an object, a trader is an account.
  const addrUrl = (a: string, kind: "object" | "account" = "account") =>
    isMove && mv
      ? mv.vm === "sui"
        ? `${mv.explorer}/${kind}/${a}`
        : `${mv.explorer}/account/${a}${mv.explorerSuffix ?? ""}`
      : cfg.explorer
        ? `${cfg.explorer}/address/${a}`
        : undefined;
  // defense-in-depth: never render a non-http(s) utility URL as a link (blocks javascript:)
  const safeUtilityUrl = /^https?:\/\//i.test(token.utilityUrl) ? token.utilityUrl : "";
  const socialLinks = [
    { href: token.socials?.website, Icon: Globe, label: "Website" },
    { href: token.socials?.twitter, Icon: XLogo, label: "X" },
    { href: token.socials?.telegram, Icon: Telegram, label: "Telegram" },
    { href: token.socials?.discord, Icon: Discord, label: "Discord" },
  ].filter((s) => s.href);

  const priceUsd = market?.priceUsd ?? token.priceUsd;
  const change = market?.priceChange24hPct ?? 0;
  // THE THREE FIGURES THIS FILE PRINTS ITSELF, through `lib/usd.ts` rather than through the
  // `qUsdRead` ternary they used to use. That ternary got the right ANSWER - it was written
  // in the round that found the defect - but it was a second copy of a five-state rule, and
  // the doctrine's own note says a second copy is a rule with a half-life. `qUsdRead` still
  // earns its keep as the CHART's switch (a y-axis is not a formatted string), and that is
  // now the only thing it decides.
  const usdArgs = { data: usdRef, quoteSymbol: token.quoteSymbol, rate: qUsd };
  const headline = readUsd({ ...usdArgs, usd: priceUsd, base: token.priceBase, kind: "price" as const });
  const tradePrice = (base: number) => readUsd({ ...usdArgs, usd: base * qUsd, base, kind: "price" as const });
  const tradeValue = (base: number) => readUsd({ ...usdArgs, usd: base * qUsd, base });
  // MARKET CAP RENDERS ON FIRST PAINT, off the token summary, ~30s before /market lands. The
  // summary carries the same two halves under different names and the same `unread`
  // vocabulary, so it can stand in for the market payload for this one stat rather than the
  // header sitting at "…" while a fully-priced card is already on screen behind it.
  const tokenAsMarket = { unread: token.unread, quoteSymbol: token.quoteSymbol, quoteUsd: qUsd, mcapUsd: token.mcapUsd, mcapBase: token.mcapBase };
  const lt = launchTaxActive(token);
  // An unread live tax rate is handled by each surface that prints it, not by a flag hoisted
  // here: `launchTaxActive` carries its own `unread` for the header chip, `FeeOnTransferPanel`
  // and `SafetyPanel` read `lib/unread.ts` themselves. See lib/unread.ts for why the vocabulary
  // is shared rather than the boolean.
  // THREE STATES, and "not live" is not one of them. `down` is a public accusation about
  // somebody else's product, so it is only ever the probe's own "down" - an answer their
  // server sent. A timeout, a DNS failure, our SSRF guard declining, or simply no probe yet
  // all land on "none", which says nothing about them. See UtilityState in lib/server/read.ts.
  const utilityStatus = probe.data
    ? (probe.data.state ?? (probe.data.live ? "live" : "none"))
    : probe.loading && utilityUrl
      ? "checking"
      : token.utilityLive;
  const isLive = utilityStatus === "live" || (utilityStatus === "none" && clientUp);
  const isDown = utilityStatus === "down";
  const checking = utilityStatus === "checking" || recheck;
  // The phone's sticky bar and the empty tape both open the trade panel on a side. UI only:
  // the panel then works exactly as if the visitor had scrolled to it and tapped the tab.
  const openTrade = (side: "buy" | "sell") => {
    window.dispatchEvent(new CustomEvent("trade:side", { detail: side }));
    document.getElementById("trade")?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  return (
    <div>
      <Link href="/" className="mb-2 inline-flex min-h-[40px] items-center gap-1.5 text-sm text-mut transition hover:text-acc"><ArrowLeft size={14} /> Discover</Link>
      {/* (no second referral banner: the strip under the nav already offers the link, owner 2026-11-01) */}

      {/* A price that quietly stopped updating is the one number nobody should have to
          guess about, so a failing refresh says so instead of freezing in silence. */}
      {err && <div className="glass mb-4 border-warn/40 p-3 text-xs text-warn">Price is not refreshing - showing the last good read ({err}).</div>}

      {/* header: identity and price first, then the four numbers a trader reads, then trust. */}
      <div className="glass rise-in relative mb-4 overflow-hidden p-4 sm:p-5">
        <div className="pointer-events-none absolute -right-10 -top-10 h-40 w-40 rounded-full bg-acc/10 blur-3xl" />
        <div className="relative flex flex-wrap items-start gap-3 sm:gap-4">
          <Avatar address={token.address} symbol={token.symbol} size={56} logo={token.logo} />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <h1 className="truncate font-display text-xl font-bold tracking-[-0.02em] sm:text-2xl">{token.name}</h1>
              <span className="font-mono text-sm text-mut">${token.symbol}</span>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <span className="chip chip-mut"><ChainLogo bare chainKey={cfg.key} color={cfg.color} label={cfg.label} size={12} /> {cfg.label}</span>
              <SectorBadge sector={token.sector} />
              {arcLaunched || (elysPad && !onCurve) ? <span className="chip border-acc/30 bg-acc/10 text-acc">Uniswap v4</span> : <ModeBadge mode={token.mode} graduated={token.graduated} />}
              {mirrorByAddress(token.quote) && <span className="chip gap-1 border-emerald-400/30 bg-emerald-400/10 text-emerald-300" title={`Paired with ${token.quoteSymbol}`}><QuoteLogo address={token.quote} symbol={token.quoteSymbol} size={14} />{mirrorByAddress(token.quote)!.symbol} pair</span>}
              {/* (the tax is stated once, in the trust row below) */}
              {lt && (
                // `lt.label` rather than a second copy of the string: an unread live rate is
                // a THIRD state beside "elevated" and "settled", and the card and this header
                // have to answer it the same way. See launchTaxActive.
                <span className={`chip ${lt.unread ? "border-mut/40 bg-mut/10 text-mut" : "border-warn/40 bg-warn/10 text-warn"}`} title={launchTaxTitle(lt)}>
                  {lt.label}
                </span>
              )}
            </div>
          </div>
          <div className="w-full text-left sm:ml-auto sm:w-auto sm:text-right">
            {/* `qUsdRead`, not `priceUsd > 0`: with CoinGecko refused, `priceUsd` is the base
                price times ./server/prices' fixed anchor - positive, well-formed and made up.
                The quote-unit price under it is what was actually read either way. */}
            <div className="font-mono text-[28px] font-bold leading-none tracking-[-0.04em] text-white tabular-nums sm:text-3xl">
              <Tick value={headline.state === "usd" ? priceUsd : token.priceBase} title={headline.title || undefined}>{headline.text}</Tick>
            </div>
            <div className="mt-1.5 flex items-center gap-2 text-[13px] text-mut sm:justify-end">
              {market && Math.abs(change) >= 0.05 && (
                <span className={clsx("inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 font-mono text-[12px] font-semibold", change >= 0 ? "bg-up/10 text-up" : "bg-down/10 text-down")}>
                  {change >= 0 ? <CaretUp size={11} /> : <CaretDown size={11} />}{Math.abs(change).toFixed(1)}% 24h
                </span>
              )}
              {/* Only when the headline is in DOLLARS. When the reference did not read, the
                  headline is already the quote-unit price, and repeating it under itself as
                  "≈ <the same number>" reads as a second, corroborating measurement. */}
              {/* Nor when the quote IS a dollar (USDC/USDT pairs): "$0.0₅105 ≈ 0.0₅105 USDC" says nothing. */}
              {headline.state === "usd" && !/^(USDC|USDT|USD₮|USDC\.e|DAI|PYUSD|USDe)$/i.test(token.quoteSymbol) && !mirrorByAddress(token.quote) && <span className="num">≈ {fmtPrice(token.priceBase)} {quoteShown}</span>}
            </div>
          </div>
        </div>

        {/* links: one quiet row of icon buttons, 36px each (44 on touch) */}
        {/* phones: one row that scrolls sideways (it wrapped to two and pushed the chart down) */}
        <div className="relative -mx-1 mt-3 flex items-center gap-1.5 overflow-x-auto px-1 pb-0.5 [scrollbar-width:none] max-sm:[&>*]:shrink-0 sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0">
          <button
            onClick={() => { navigator.clipboard?.writeText(token.address); setCopied(true); setTimeout(() => setCopied(false), 1200); }}
            className="btn-ghost btn-sm gap-1.5 font-mono text-[12px] text-mut hover:text-acc"
            aria-label="Copy token address"
            title={token.address}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? "Copied" : shortAddr(token.address)}
          </button>
          {addrUrl(token.address, "object") && (
            <a href={addrUrl(token.address, "object")} target="_blank" rel="noreferrer" className="btn-ghost btn-sm px-2.5 text-mut hover:text-acc" aria-label="View on the explorer" title="Explorer">
              <ExternalLink size={13} />
            </a>
          )}
          {!isMove && (
            <Link prefetch={false} href={`/terminal/${token.address}`} className="btn-ghost btn-sm gap-1.5 text-[12px] text-mut hover:text-acc" title="Open the pro terminal view">
              <Trending size={13} /> Terminal
            </Link>
          )}
          {/* Arc v4 bundle: one click to the bundle card on this page, or to the full dashboard. Elysium: its own desk. */}
          {(arcLaunched || chain === "elysium-mainnet") && (
            <>
              <Link href={chain === "elysium-mainnet" ? `/bundle?chain=elysium-mainnet&token=${token.address}` : `/bundle?token=${token.address}`} className="btn-ghost btn-sm gap-1.5 text-[12px] text-mut hover:text-acc" title="Manage your bundle wallets">
                <Sliders size={13} /> Dashboard
              </Link>
            </>
          )}
          {socialLinks.map((s) => (
            <a key={s.label} href={s.href} target="_blank" rel="noreferrer" className="btn-ghost btn-sm px-2.5 text-mut hover:text-acc" aria-label={s.label} title={s.label}>
              <s.Icon size={13} />
            </a>
          ))}
        </div>

        {token.description && <p className="relative mt-3 max-w-3xl text-sm leading-relaxed text-white/70">{token.description}</p>}

        {/* Trust: the facts that decide whether this is safe to touch, as short chips. Every
            one restates a fact the Safety panel below already proves; none adds a new claim. */}
        <div className="relative mt-3 flex flex-wrap gap-1.5">
          <TrustChip tone="ok" icon={<ShieldCheck size={12} />} label="Factory launch · fixed supply" title="Deployed by this launchpad's own factory, not a copycat contract. 1,000,000,000 tokens minted once at launch; nobody can mint more." />
          <TrustChip
            tone={token.taxBps > 0 ? "mut" : "ok"}
            label={token.taxBps > 0 ? `${(token.taxBps / 100).toFixed(token.taxBps % 100 === 0 ? 0 : 2)}% ${isMove ? "trade fee" : "tax"}` : "0% tax"}
            title={isMove ? "Per-trade fee, taken in the chain's coin" : "Creator tax on buys and sells"}
          />
          {token.devHoldsBps >= 500 && (
            <TrustChip tone="warn" label={`Dev holds ${(token.devHoldsBps / 100).toFixed(0)}%`} title="Creator wallet holds this supply share and can sell into your buy" />
          )}
        </div>
        {/* Fees waiting on this launch (creator / platform share): components/fees/FeesWaitingRow.tsx. */}

        {/* ONE ANSWER PER QUESTION. Four of these six are derived numbers whose SOURCE can be
            absent, and 0 is a legal value for every one of them - so a source that did not come
            back used to render as `fmtCompact(0)`, the string "0", three inches above a
            `HoldersPanel` rendering "-" off the identical field. That is not a rounding
            difference, it is the page contradicting itself about whether anyone owns this
            token, and on BNB Chain (no Blockscout, see lib/chains.ts) it was every launch.
            `market.unread` names the sources that did not answer; `stat` renders those the same
            way the panel does, with the reason in the title. See lib/unread.ts.

            THREE OF THE SIX ARE DOLLAR FIGURES, which is `<figure in quote units> * <the quote
            asset's USD price>` - two reads, and losing the second one is not the same failure
            as losing the first. `Market cap` was a plain `fmtUsdCompact`, so on a WBNB-quoted
            launch with EVERY read healthy it printed "$0" (`quoteUsd` had no WBNB branch, and
            `fmtUsdCompact(0)` is "$0") beside a `TokenCard` printing "45.058 WBNB" off the
            identical numbers. `UsdStat` makes that fallback the page's answer too, and names
            the reference in the title when the reference is what went missing. */}
        <div className="relative mt-4 grid grid-cols-2 gap-1.5 sm:grid-cols-4 sm:gap-2 max-sm:[&>*]:px-3 max-sm:[&>*]:py-2">
          {/* No `source`: market cap rests on the launch record and the price, and a page that
              renders at all has both - there is nothing to be absent except the conversion. */}
          <UsdStat label="Market cap" market={market ?? tokenAsMarket} usd={(m) => m.mcapUsd} base={(m) => m.mcapBase} />
          {isMove && mv ? (
            <>
              {/* Move curves aren't EVM/aggregator-indexed, so the holder/volume stats can never
                  fill - show the curve's own live figures (read from chain) instead of a spinner. */}
              <Stat label="Price" value={`${fmtPrice(token.priceBase)} ${cfg.nativeSymbol}`} />
              <Stat label={token.graduated ? "Pool reserve" : "Raised"} value={`${fmtPrice(token.realBase)} ${cfg.nativeSymbol}`} />
              <Stat label="Trade fee" value={`${(token.currentTaxBps / 100).toFixed(2).replace(/\.?0+$/, "")}%`} />
            </>
          ) : (
            <>
              <UsdStat label="Liquidity" market={market} source={UNREAD_LIQUIDITY} usd={(m) => m.liquidityUsd} base={(m) => m.liquidityBase} />
              <UsdStat label="Volume 24h" market={market} source={UNREAD_TRADES} usd={(m) => m.volume24hUsd} base={(m) => m.volume24hBase} />
              <MarketStat label="Holders" market={market} source={UNREAD_HOLDERS} read={(m) => fmtCompact(m.holders)} />
            </>
          )}
        </div>
        {/* the second rank of facts: one tap away on every screen (four tiles up front is enough) */}
        <div className={clsx("relative mt-2 grid-cols-2 gap-2 sm:grid-cols-4", moreStats ? "grid" : "hidden")}>
          {isMove && mv ? (
            <>
              <Stat label={token.graduated ? "Phase" : "To graduation"} value={token.graduated ? "Locked pool" : `${(token.progressBps / 100).toFixed(1)}%`} />
              <Stat label="Network" value={mv.network} />
            </>
          ) : (
            <>
              <MarketStat label="Txns 24h" market={market} source={UNREAD_TRADES} read={(m) => String(m.txns24h)} />
              <MarketStat label="Avg holder age" market={market} source={UNREAD_HOLDERS} read={(m) => fmtAge(m.avgHolderAgeDays)} />
              {/* Supply is FIXED at launch (Launchpad.TOTAL_SUPPLY = 1e9, no mint function
                  afterwards), so it is a fact about the token rather than a live figure - and
                  it is the denominator for every "% of supply" a trader reasons with. It was
                  missing entirely, which left the market cap unanchored to anything. */}
              <Stat label="Total supply" value={`${fmtCompact(1_000_000_000)} ${token.symbol}`} />
              {/* "In liquidity" (% of supply in the pool) removed per owner request. */}
            </>
          )}
        </div>
        {/* Age, buys vs sells, dev holdings + the red "Dev sold" flag, LP pair, KYC, Hot score. */}
        <TokenMarketStrip chain={cfg.key} address={token.address} kyc={token.kyc} creator={token.creator} liquidity={isMove} />
        <button type="button" onClick={() => setMoreStats((v) => !v)} aria-expanded={moreStats} className="relative mt-2 flex min-h-[40px] w-full items-center justify-center gap-1.5 text-[13px] font-medium text-mut transition hover:text-white">
          {moreStats ? "Fewer stats" : "More stats"} <CaretDown size={12} className={clsx("transition", moreStats && "rotate-180")} />
        </button>

        {onCurve && (
          <div className="relative mt-3 rounded-xl border border-white/[0.06] bg-black/20 px-3.5 py-3">
            <div className="mb-1.5 flex items-center justify-between text-[13px]">
              <span className="text-mut">Bonding curve</span>
              <span className="num font-semibold text-acc">{(token.progressBps / 100).toFixed(1)}% to graduation</span>
            </div>
            <ProgressBar bps={token.progressBps} />
          </div>
        )}
      </div>

      {/* grid-cols-[minmax(0,1fr)]: with the columns flattened on a phone, an auto column grew to the chart
          canvas's width (631 px at 375, v287); a 0-min column keeps every card inside the screen. */}
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-3">
        {/* chart + trades */}
        {/* Phone: both columns flatten (display: contents) so the chart comes first, the buy/sell card
            second and everything else after it; desktop keeps two columns with the sticky card. */}
        <div className="min-w-0 max-lg:contents max-lg:[&>*]:order-3 lg:col-span-2">
          {/* The creator's longer pitch, only when there IS one: falling back to the
              description just printed the same paragraph twice on the same screen. */}
          {getSector(token.sector).utility && token.pitch && token.pitch !== token.description && (
            <div className="glass mb-4 p-5">
              <p className="whitespace-pre-wrap text-sm leading-relaxed text-fg/90">{token.pitch}</p>
              {safeUtilityUrl && (
                <a href={safeUtilityUrl} target="_blank" rel="noreferrer" className="chip mt-3 border-acc/40 bg-acc/10 text-acc"><ExternalLink size={11} /> Open product</a>
              )}
            </div>
          )}

          {/* the chart owns its own timeframe / type controls. A Sui/Aptos market's bars come from
              its on-chain Trade events (lib/server/moveRead.ts moveTrades), priced in SUI/APT. */}
          <div className="glass min-h-[320px] p-4 max-lg:!order-1">
            <ChartBootProvider value={{ chain, token: token.address, k: chartUsd ? chartQUsd : 1, usd: chartUsd, supply: cfg.kind === "move" ? undefined : 1_000_000_000, quote: !!(chartUsd && token.quoteSymbol && !mirrorByAddress(token.quote)) }}>
              <TokenChart trades={chartTrades} usd={chartUsd} chainId={cfg.chainId} pool={token.pool} token={token.address} hasPool={!onCurve && !isMove && !arcLaunched && !ARC_DYN_FEE_HOOKS.some((h) => h.toLowerCase() === String(token.pool).toLowerCase()) /* Arc launcher pools are Uniswap v4 behind our hooks (no pool address): GeckoTerminal 404s them, and our own live trades draw the candles instantly */} spotUsd={chartUsd ? token.priceBase * chartQUsd : 0} spotBase={token.priceBase} dev={devs} creator={token.creator} supply={cfg.kind === "move" ? undefined : 1_000_000_000} quote={chartUsd && token.quoteSymbol && !mirrorByAddress(token.quote) /* Uni-stock pairs: USD only */ ? { symbol: quoteShown, usd: chartQUsd } : null} padCandles={{ chain, k: chartUsd ? chartQUsd : 1 }} />
            </ChartBootProvider>
          </div>

          {/* Arc launches: holder dividends, the bundle and refer & earn as one row of tiles, right under
              the chart where they're seen (they were scattered down the sidebar, under the sticky trade panel). */}
          {arcLaunched && <div className="mt-4"><TokenHubStrip token={token.address} symbol={token.symbol} onDone={refreshSoon} /></div>}
          {/* Opt-in community treasury (flagged; renders nothing without a bound treasury). */}
          {arcLaunched && <div className="mt-3"><CommunityTreasuryCard token={token.address} symbol={token.symbol} /></div>}

          {/* Trades / Holders / Community: one slot, three tabs. */}
          <div className="mt-4">
            <div className="tabs mb-3" role="tablist" aria-label="Token activity">
              <button type="button" role="tab" id="tok-tab-trades" aria-controls="tok-panel" aria-selected={tab === "trades"} onClick={() => setTab("trades")} className="tab">
                Trades {tradesTotal > 0 && <span className="tab-count">{fmtCompact(tradesTotal)}</span>}
                {tab === "trades" && <SyncChip history={trq.data?.history} syncing={trq.data?.syncing} className="ml-1" />}
              </button>
              {(market || isMove) && (
                <button type="button" role="tab" id="tok-tab-holders" aria-controls="tok-panel" aria-selected={tab === "holders"} onClick={() => setTab("holders")} className="tab">
                  Holders {market && !isUnread(market, UNREAD_HOLDERS) && market.holders > 0 && <span className="tab-count">{fmtCompact(market.holders)}</span>}
                </button>
              )}
              <button type="button" role="tab" id="tok-tab-community" aria-controls="tok-panel" aria-selected={tab === "community"} onClick={() => setTab("community")} className="tab">
                Community
              </button>
              {ACCOUNTS_ENABLED && (CALLOUT_CHAINS as readonly string[]).includes(cfg.key) && (
                <button type="button" role="tab" id="tok-tab-calls" aria-controls="tok-panel" aria-selected={tab === "calls"} onClick={() => setTab("calls")} className="tab">
                  Calls
                </button>
              )}
            </div>
            <div id="tok-panel" role="tabpanel" aria-labelledby={`tok-tab-${tab}`} className="[&>.glass]:mt-0">
              {tab === "trades" && (
                <div className="glass p-2 sm:p-3">
            {newest.length > 0 && <div className="mb-2 px-1"><TradeFilterBar value={tapeFilter} onChange={(f) => { setTapeFilter(f); setAllTrades(false); }} count={filtered.length} mineLabel={viewer ? { address: viewer } : null} /></div>}
            {newest.length > 0 && recent.length === 0 ? (
              <EmptyState icon={<Trending size={18} />} title="No trades match these filters" hint="Widen the size or clear the wallet." action={<button type="button" onClick={() => setTapeFilter(NO_FILTER)} className="btn-ghost btn-sm">Clear filters</button>} />
            ) : recent.length === 0 ? (
              tradesFailed ? (
                <EmptyState icon={<Refresh size={18} />} title="Trade history is not loading" hint="Retrying automatically. Trades still go through." />
              ) : tradesLoading ? (
                <EmptyState icon={<Refresh size={18} />} title="Reading trades…" hint={trq.data?.syncing ? `Indexing this token's on-chain history${trq.data.history?.progress ? ` (${Math.floor(trq.data.history.progress * 100)}%)` : ""}. New trades show as they land.` : "Scanning this pool's on-chain history."} />
              ) : (
                <EmptyState icon={<Trending size={18} />} title="No trades yet" hint={`Be the first to buy $${token.symbol}.`} action={<button type="button" onClick={() => openTrade("buy")} className="btn-primary btn-sm">Buy ${token.symbol}</button>} />
              )
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="text-mut">
                    <tr className="border-b border-white/[0.06]">
                      <th className="px-3 py-2 text-left font-semibold">Side</th>
                      <th className="px-3 py-2 text-right font-semibold">Price</th>
                      <th className="px-3 py-2 text-right font-semibold">Value</th>
                      <th className="hidden px-3 py-2 text-right font-semibold sm:table-cell">{token.symbol}</th>
                      <th className="hidden px-3 py-2 text-right font-semibold sm:table-cell">Trader</th>
                      <th className="px-3 py-2 text-right font-semibold">When</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(allTrades ? recent : recent.slice(0, 10)).map((t, i) => (
                      <tr key={`${t.txHash}:${t.trader}:${t.side}:${t.tokenAmount}`} data-tx={t.txHash} data-big={isBigTrade(usdOfTrade(t)) ? t.side : undefined} className={`border-b border-white/[0.03] transition hover:bg-white/[0.02] ${isBigTrade(usdOfTrade(t)) ? (t.side === "buy" ? "bg-up/[0.07]" : "bg-down/[0.07]") : ""}`}>
                        <td className="px-3 py-2">
                          <span className={`inline-flex min-w-[44px] justify-center rounded-md px-1.5 py-0.5 text-[12px] font-semibold capitalize ${t.side === "buy" ? "bg-up/10 text-up" : "bg-down/10 text-down"}`}>{t.side}</span>
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums">{tradePrice(t.priceBase).text}</td>
                        <td className={`px-3 py-2 text-right font-mono tabular-nums ${isBigTrade(usdOfTrade(t)) ? `font-bold ${t.side === "buy" ? "text-up" : "text-down"}` : ""}`}>{tradeValue(t.baseAmount).text}</td>
                        <td className="hidden px-3 py-2 text-right font-mono tabular-nums sm:table-cell">{fmtCompact(t.tokenAmount)}</td>
                        <td className="hidden px-3 py-2 text-right font-mono text-mut sm:table-cell">
                          {devs.has(canonical(t.trader)) && (() => {
                            const own = !!token.creator && canonical(t.trader) === canonical(token.creator);
                            return !own ? <span className="mr-1 inline-block h-1.5 w-1.5 rounded-full bg-white/35 align-middle" title="Linked to the launch: received tokens in the launch transaction (an allocation or airdrop)" aria-label="Linked wallet" /> : <span className={`mr-1 rounded px-1 text-[10px] font-bold ${t.side === "sell" ? "bg-down/15 text-down" : "bg-warn/15 text-warn"}`} title="The token's creator">DEV</span>;
                          })()}
                          {(() => {
                            // a multi-chain token's fill on another chain: that chain's tag, trader and tx
                            const rc = remoteChain(t.fromChain);
                            return rc ? <a href={rc.tx(t.txHash)} target="_blank" rel="noreferrer" className="mr-1 rounded bg-acc/15 px-1 text-[10px] font-bold text-acc" title={`Traded on ${rc.label}${t.pending ? " (mirroring to the home pool)" : ""}`}>{rc.label.toUpperCase()}</a> : null;
                          })()}
                          {remoteChain(t.fromChain) ? (
                            <a href={remoteChain(t.fromChain)!.addr(t.trader)} target="_blank" rel="noreferrer" className="transition hover:text-acc"><AddrName address={t.trader} /></a>
                          ) : addrUrl(t.trader) ? (
                            <a href={addrUrl(t.trader)} target="_blank" rel="noreferrer" className="transition hover:text-acc"><AddrName address={t.trader} /></a>
                          ) : (
                            <AddrName address={t.trader} />
                          )}
                        </td>
                        <td className="px-3 py-2 text-right text-mut">{timeAgo(t.time)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {recent.length > 10 && (
                  <button type="button" onClick={() => setAllTrades((v) => !v)} className="min-h-10 w-full text-[12px] font-medium text-mut transition hover:text-white">
                    {allTrades ? "Show fewer" : `Show all ${recent.length}`}
                  </button>
                )}
              </div>
            )}
                </div>
              )}
              {tab === "holders" && (market ? <HoldersPanel market={market} explorer={cfg.explorer} labels={HOLDER_TAGS} /> :isMove ? <MoveHolders cfg={cfg} id={token.address} creator={token.creator} bump={newestTrade} labels={Object.fromEntries([...devs].filter((d) => d !== canonical(token.creator ?? "")).map((d) => [d, "•"]))} /> : null)}
              {tab === "community" && <Comments token={token.address} chain={cfg.key} />}
              {tab === "calls" && <div className="glass p-3"><TokenCallouts chain={cfg.key} token={token.address} symbol={token.symbol} /></div>}
            </div>
          </div>
        </div>

        {/* sidebar */}
        <div className="space-y-4 max-lg:contents max-lg:[&>*]:order-3">
          {getSector(token.sector).utility && (
            <div className="glass p-4">
              <div className="mb-2 flex items-center justify-between">
                <span className="label">Utility · {getSector(token.sector).label}</span>
                {token.utilityUrl && (
                  <span
                    className={clsx(
                      "chip",
                      isLive && !checking ? "border-up/40 bg-up/10 text-up" : isDown && !checking ? "border-down/40 bg-down/10 text-down" : "border-white/10 bg-white/[0.04] text-mut",
                    )}
                  >
                    <span className={clsx("h-1.5 w-1.5 rounded-full", checking ? "bg-mut" : isLive ? "bg-up animate-pulseDot" : isDown ? "bg-down" : "bg-mut")} />
                    {checking ? "checking" : isLive ? "Live" : isDown ? "Offline" : "Unconfirmed"}
                  </span>
                )}
              </div>
              {safeUtilityUrl ? (
                <div className="flex gap-2">
                  <a href={safeUtilityUrl} target="_blank" rel="noreferrer" className="btn-ghost flex-1 justify-between text-xs">
                    <span className="truncate">{safeUtilityUrl.replace(/^https?:\/\//, "")}</span>
                    <ExternalLink size={14} />
                  </a>
                  <button
                    onClick={() => { setRecheck(true); probe.refresh().finally(() => setRecheck(false)); }}
                    disabled={checking}
                    className="btn-ghost px-2.5"
                    title="Re-check now"
                    aria-label="Re-check utility"
                  >
                    <Refresh size={14} className={checking ? "animate-spin" : ""} />
                  </button>
                </div>
              ) : (
                <p className="text-[11px] text-mut">No product link yet.</p>
              )}
              {/* the only line here that protects anyone stays - and now says which of the
                  two things happened, because "it answered 404" and "we never got an answer"
                  are different facts and only one of them is about the product. */}
              {token.utilityUrl && !isLive && !checking && (
                <p className="mt-2 text-[11px] text-mut">
                  {isDown ? "Didn't respond - verify before trusting." : "We couldn't reach it from here - that isn't proof it's down."}
                </p>
              )}
            </div>
          )}

          {/* z-10: the sidebar cards after this one scroll UNDER the stuck panel. Without it they
              were painted over it and covered the Buy/Sell controls once the page scrolled. */}
          {/* Sticky on desktop, but the Limit/Advanced tickets are taller than the viewport — a sticky
              element taller than the screen can't be scrolled to its bottom, so cap the height and let
              it scroll internally (the sign button + orders list were unreachable otherwise). */}
          <div id="trade" className="scroll-mt-24 max-lg:!order-2 lg:sticky lg:top-20 lg:z-10 lg:max-h-[calc(100vh-5.5rem)] lg:overflow-y-auto lg:overscroll-contain lg:pr-1 no-scrollbar">
            {cfg.kind === "move" ? (
              <MoveTrade cfg={cfg} token={token.address} coinType={token.coinType} symbol={token.symbol} priceBase={token.priceBase} realBase={token.realBase} realValue={tradeValue(token.realBase)} progressBps={token.progressBps} graduated={token.graduated} feeBps={token.currentTaxBps} onDone={refreshSoon} moveModule={token.moveModule} />
            ) : (
              arcLaunched ? (ARC_TAX_SPLIT_ON ? <><ArcVenueTrade token={token.address} symbol={token.symbol} taxBps={token.taxBps} onDone={refreshSoon} quick={false} /><ArcSplitClaim token={token.address} symbol={token.symbol} /></> : <ArcVenueTrade token={token.address} symbol={token.symbol} taxBps={token.taxBps} onDone={refreshSoon} quick={false} />) : <TradePanel antiSnipe={token.antiSnipeQuote} token={token.address} symbol={token.symbol} quoteSymbol={token.quoteSymbol} priceBase={token.priceBase} taxBps={token.taxBps} onDone={refreshSoon} quick={false} />
            )}
          </div>

          {/* The creator (or its fee recipient) only: what waits for them, why not, one Claim. */}
          {!isMove && <WhenVisible minHeight={0}><CreatorFeesEvm chain={cfg.key} chainId={cfg.chainId} explorer={cfg.explorer} token={token.address} /></WhenVisible>}
          {/* The connected wallet's watched SL / TP / limit orders on this token, with the alerts switch. */}
          {LIVE_ORDERS_ENABLED && cfg.mainnet && cfg.kind !== "move" && viewer && <TokenOrdersPanel maker={viewer} token={token.address} symbol={token.symbol} />}
          {LIVE_ORDERS_ENABLED && cfg.kind === "move" && cfg.move?.vm === "sui" && <SuiOrdersCard cfg={cfg} market={token.address} coinType={token.coinType} symbol={token.symbol} priceBase={token.priceBase} />}

          {/* Arc launches: the bundle sits right under the trade panel, where traders already look.
              (Refer & earn moved to the top of the page.) */}
          {/* Biggest buys / sells, 24 h and 6 h (known USD only, landed trades only) */}
          {newest.length > 0 && <BiggestTrades trades={newest} usdOf={usdOfTrade} symbol={token.symbol} addrUrl={(a) => addrUrl(a)} txUrl={(h) => (!isMove && cfg.explorer ? `${cfg.explorer}/tx/${h}` : undefined)} />}
          <TopHoldersCard market={market} pool={arcPool ? { ...arcPool, quote: token.quote, quoteSymbol: token.quoteSymbol } : null} creator={token.creator} labels={HOLDER_TAGS} explorer={cfg.explorer} onAll={() => { setTab("holders"); document.getElementById("tok-tab-holders")?.scrollIntoView({ behavior: "smooth", block: "center" }); }} />
          {/* the token's DEPLOYER only (creator from the launcher, read server-side): their bundle wallets for this token */}
          <WhenVisible minHeight={0}><DeployerBundlePanel chain={chain} token={token.address} symbol={token.symbol} creator={token.creator} priceUsd={token.priceUsd} quoteUsd={qUsd || 1} /></WhenVisible>
          {/* deployer + platform owner only (renders nothing for anyone else) */}
          {arcLaunched && <WhenVisible minHeight={0}><TaxCollectCard token={token.address} taxBps={token.taxBps} /></WhenVisible>}
          {cfg.kind !== "move" && cfg.chainId != null && <WhenVisible minHeight={0}><MultiChainPanel token={token.address} homeChainId={Number(cfg.chainId)} creator={token.creator} /></WhenVisible>}
          {/* Circle's CCTP: the creator puts the token on other chains, holders move it there and back (lib/client/cctpx.ts) */}
          {chain === "arc-mainnet" && <WhenVisible minHeight={0}><CircleChainsPanel token={token.address} symbol={token.symbol} creator={token.creator} /></WhenVisible>}
          {chain === "arc-mainnet" && process.env.NEXT_PUBLIC_MULTICHAIN_LZ && <WhenVisible minHeight={0}><LzPanel token={token.address} homeChainId={5042} symbol={token.symbol} creator={token.creator} /></WhenVisible>}
          {chain === "arc-mainnet" && <WhenVisible minHeight={0}><UnipadOnElysium token={token.address} /></WhenVisible>}

          {/* WHAT A ROUTE THAT IS NOT THIS APP DOES TO A TRADE. Both live venues withhold, in
              different places and with different symptoms, and until this round only the v2
              one was on the page: it rendered under `token.gradV2 &&`, so an aggregator reading
              /api/token-info was told a V3LP launch withholds on buys (`feeOnTransferLegs:
              "buy"`) and the human looking at the same launch was told nothing.

              The v3 case is the quieter of the two and therefore the worse one to leave unsaid.
              A v2 sell through a plain router REVERTS, which makes the trader look; a v3 buy
              through an aggregator SUCCEEDS and pays short, with the slippage guard clearing on
              a number the recipient never receives (measured through Uniswap's own
              SwapRouter02 on BNB Chain - the wei are in the component).

              The prose moved OUT of this file so it can be proved: this page is a
              hooks-driven client route that cannot be rendered in isolation, and a panel
              nothing can render is a panel nothing can check. `contracts/script/prove-tax-row
              .mjs` now renders `FeeOnTransferPanel` on every venue shape and reads the claims
              back out, the same way it does the Safety panel's Tax row. */}
          {/* Every panel below reads EVM-launchpad state (factory/LP/tax/aggregator index) that
              a Sui/Aptos curve doesn't have - so on a Move token the whole block is replaced by
              a curve-mechanics card further down. */}
          {!isMove && (<>
          {/* pad v3.2: the on-chain platform + creator fee every trade pays, on any app */}
          {/* ArcV4Launcher tokens: the v4 hook charges the fee and the token is a plain ERC-20, so
              neither the pad's fee panel nor the fee-on-transfer warning applies (ArcVenueTrade
              states the fee instead). */}
          {!arcLaunched && <OnchainFeePanel chainKey={chain} token={token.address} dex={v2DexName(cfg)} fotPanel={<FeeOnTransferPanel t={token} v2Dex={v2DexName(cfg)} />} />}
          {/* Arc dyn launcher: ArcVenueTrade states the fee for the split launcher, but a DYN token
              has a directional buy/sell fee - read it live here (behind NEXT_PUBLIC_ARC_DYN_FEE). */}
          {/* where every trade's fee goes (creator, holders, platform, referrers) and what was paid out so far: public */}
          {arcLaunched && <ArcFeeFlow token={token.address} pool={token.pool} quote={token.quote} quoteSymbol={token.quoteSymbol} />}
          {arcLaunched && <VerifiedBadge token={token.address} />}


          {/* pad v3.2 / V2Launcher / Arc v4: the 1% of supply to the platform, held or paid, and the release */}
          {/* platform wallets only (owner, 2026-11-02: no platform fees/shares shown to the public) */}
          {!arcLaunched && !!viewer && SUPPLY_ASIDE_WALLETS.includes(viewer.toLowerCase()) && <PlatformSupplyCard chainKey={chain} token={token.address} symbol={token.symbol} />}
          {/* The token's creator only: apply (and pay) for the KYC badge. */}
          <WhenVisible minHeight={0}><KycApplyPanel chain={cfg.key} token={token.address} creator={token.creator} family="evm" /></WhenVisible>
          {/* The token's creator only: the "Get listed" agent (packages per listing site, $20). */}
          <WhenVisible minHeight={0}><GetListedPanel chain={cfg.key} token={token.address} creator={token.creator} family="evm" /></WhenVisible>
          {/* Anti-snipe pad launch: live tax, schedule, end time and whitelist, straight from the server seed. */}
          {token.antiSnipeQuote && <AntiSnipePanel a={token.antiSnipeQuote} coin={cfg.nativeSymbol ?? cfg.baseSymbol} explorer={cfg.explorer} />}
          {!arcLaunched && <WhenVisible minHeight={0}><AllowlistPanel chain={cfg.key} token={token.address} creator={token.creator} /></WhenVisible>}

          {/* Holders moved into the tab under the chart (Sui/Aptos: from the chain's own indexers). */}

          {token.vault !== "0x0000000000000000000000000000000000000000" && (
            <WhenVisible minHeight={0}><RewardsPanel vault={token.vault} quoteSymbol={token.quoteSymbol} quoteDecimals={quotesFor(cfg).find((q) => q.address.toLowerCase() === token.quote.toLowerCase())?.decimals ?? 18} onDone={refreshAll} /></WhenVisible>
          )}

          {/* LP fee collection: renders only when the v3 TimelockLocker holds a position for
              this token (the component reads positionOf and returns null otherwise). */}
          {/* pad v3.1: who receives the creator revenue now, and the community claim button */}
          <WhenVisible minHeight={0}><CommunityRewards token={address} symbol={token.symbol} quoteSymbol={token.quoteSymbol} quoteDecimals={quotesFor(cfg).find((q) => q.address.toLowerCase() === token.quote.toLowerCase())?.decimals ?? 18} /></WhenVisible>

          {onCurve && (
            <div className="glass p-4">
              <div className="mb-2 flex items-center justify-between text-sm">
                <span className="font-display font-bold">Graduation</span>
                <span className="font-mono font-semibold text-acc2 tabular-nums">{(token.progressBps / 100).toFixed(1)}%</span>
              </div>
              <ProgressBar bps={token.progressBps} />
              {/* Venue-aware, and gated on the PER-TOKEN flag rather than the chain, because
                  `gradVenue` is claimed at launch (Launchpad.sol:539) - so this is already the
                  truth for the whole bonding phase, which is exactly when a buyer reads it.
                  Proven rather than reasoned: `contracts/script/BscLockProof.s.sol` asserts
                  `getLaunch(token).gradV2` on a curve that has NOT graduated. States only WHERE
                  the liquidity goes, not its lock/burn disposition. */}
              <p className="mt-2.5 text-[11px] leading-relaxed text-mut">
                <b className="text-fg">{fmtBase(token.realBase, cfg.baseSymbol)}</b> of {fmtBase(token.curveGradTarget ?? 8, cfg.baseSymbol)}
                {/* The same raise in dollars when the quote's USD price is known (lib/usd.ts). */}
                {tradeValue(token.realBase).state === "usd" && ` (${tradeValue(token.realBase).text} of ${tradeValue(token.curveGradTarget ?? 8).text})`}. At target it migrates to{" "}
                {token.gradV2 ? (
                  <>a <b className="text-fg">{v2DexName(cfg)} pair</b></>
                ) : (
                  <>a <b className="text-fg">v3 pool</b></>
                )}
                .
              </p>
            </div>
          )}

          {/* SECONDARY, ONE CLICK AWAY: buy/sell, the fee every trade pays, safety and the claim
              panels stay in view; bulk buying, the liquidity explainer, indexing, smart money and
              governance sit behind More. Rendered (mounted) when closed, so nothing re-loads. */}
          <details className="glass group/more p-0">
            <summary className="flex min-h-[48px] cursor-pointer list-none items-center justify-between px-4 text-sm font-semibold">
              More about ${token.symbol}
              <CaretDown size={14} className="text-mut transition group-open/more:rotate-180" />
            </summary>
            <div className="space-y-3 border-t border-white/[0.06] p-3">
            {/* (owner 2026-10-29: the bulk-buy panel is gone for everyone; the deployer's bundle panel replaces it) */}
            <div className="glass p-4 text-xs">
              <h3 className="mb-2 font-display font-bold text-acc">Fees</h3>
              <ul className="space-y-1.5 leading-relaxed text-mut">
                <li>• {token.taxBps > 0 ? `${(token.taxBps / 100).toFixed(2)}% tax → creator (cap ${token.category === "utility" ? "6" : "2"}%).` : "Zero tax."}</li>
                {lt && <li>• A buy pays <b className="text-warn">{lt.now}%</b> right now, stepping down to {lt.base}%.</li>}
              </ul>
              {!onCurve && token.pool !== "0x0000000000000000000000000000000000000000" && (
                <div className="mt-3 border-t border-white/[0.06] pt-2 font-mono text-[10px] text-mut">
                  pool{" "}
                  {addrUrl(token.pool) ? (
                    <a href={addrUrl(token.pool)} target="_blank" rel="noreferrer" className="transition hover:text-acc">{shortAddr(token.pool)} ↗</a>
                  ) : (
                    shortAddr(token.pool)
                  )}
                </div>
              )}
            </div>
            {/* what an aggregator's crawler would see, and what is missing */}
            <WhenVisible minHeight={0}><IndexabilityPanel address={token.address} chain={chain} /></WhenVisible>

            {/* Governance link hidden for now (owner request). The /dao route is unchanged. */}

            </div>
          </details>
          </>)}

          {isMove && mv && (
            <div className="glass p-4 text-xs">
              <h3 className="mb-2 flex items-center gap-2 font-display font-bold text-acc"><Flame size={14} /> How this market works</h3>
              <ul className="space-y-1.5 leading-relaxed text-mut">
                <li>• Fixed supply. A bonding curve until it sells out, then a pool whose liquidity can never be withdrawn.</li>
                <li>• A {(token.currentTaxBps / 100).toFixed(2).replace(/\.?0+$/, "")}% fee on each trade, taken in {cfg.nativeSymbol}.</li>
              </ul>
              <p className="mt-2 text-mut"><LearnMore to="curve" /></p>
            </div>
          )}
        </div>
      </div>

      {/* Phones and tablets: price + Buy / Sell, always in thumb reach. Desktop has the panel in view. */}
      <div id="token-buybar" className="sticky-bar lg:hidden">
        <div className="mx-auto flex max-w-xl items-center gap-2.5">
          <div className="min-w-0 flex-1">
            <div className="truncate text-[12px] font-medium text-mut">${token.symbol}</div>
            <div className="flex items-baseline gap-1.5">
              <span className="truncate font-mono text-[15px] font-bold tabular-nums text-white">{headline.text}</span>
              {market && Math.abs(change) >= 0.05 && (
                <span className={clsx("shrink-0 font-mono text-[12px] font-semibold", change >= 0 ? "text-up" : "text-down")}>{change >= 0 ? "+" : ""}{change.toFixed(1)}%</span>
              )}
            </div>
          </div>
          <button type="button" onClick={() => openTrade("buy")} className="btn-primary min-h-[46px] w-[96px] text-[15px]">Buy</button>
          {!isMove && <button type="button" onClick={() => openTrade("sell")} className="btn-ghost min-h-[46px] w-[84px] text-[15px]">Sell</button>}
        </div>
      </div>
    </div>
  );
}

/** Mirrors the real page: header block, six stats, chart column, sidebar column. */
function TokenSkeleton() {
  const bar = "skeleton rounded-md";
  return (
    <div>
      <div className={`${bar} mb-3 h-5 w-24`} />
      <div className="glass mb-4 p-5">
        <div className="flex items-center gap-4">
          <div className="skeleton h-[60px] w-[60px] shrink-0 rounded-2xl" />
          <div className="min-w-0 flex-1 space-y-2">
            <div className={`${bar} h-6 w-52 max-w-full`} />
            <div className="flex flex-wrap gap-1.5">
              {Array.from({ length: 4 }).map((_, i) => <div key={i} className={`${bar} h-[18px] w-20`} />)}
            </div>
          </div>
          {/* Price column only from sm: at 375 px it pushed the skeleton to 607 px (page scrolled sideways while loading). */}
          <div className="hidden space-y-2 sm:block">
            <div className={`${bar} ml-auto h-7 w-28`} />
            <div className={`${bar} ml-auto h-4 w-36`} />
          </div>
        </div>
        <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
          {Array.from({ length: 6 }).map((_, i) => <div key={i} className="skeleton h-[62px] rounded-xl" />)}
        </div>
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="lg:col-span-2 space-y-4">
          <div className="glass p-4">
            <div className={`${bar} mb-3 h-5 w-28`} />
            <div className="skeleton h-[320px] rounded-xl" />
          </div>
          <div className="glass p-4">
            <div className={`${bar} mb-3 h-5 w-20`} />
            <div className="space-y-2">
              {Array.from({ length: 5 }).map((_, i) => <div key={i} className={`${bar} h-7 w-full`} />)}
            </div>
          </div>
        </div>
        <div className="space-y-4">
          <div className="skeleton h-[280px] rounded-2xl" />
          <div className="skeleton h-[180px] rounded-2xl" />
        </div>
      </div>
    </div>
  );
}
