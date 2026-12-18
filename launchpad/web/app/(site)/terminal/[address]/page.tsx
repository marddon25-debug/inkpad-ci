"use client";
import { isBigTrade } from "@/lib/bigTrades";
import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { useChartLines } from "@/lib/client/chartLines";
import { T as Tr } from "@/lib/i18n/client";
import Link from "next/link";
import dynamic from "next/dynamic";
import clsx from "clsx";
import { useChain } from "@/components/ChainProvider";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { TokenMarketStrip } from "@/components/TokenMarketStrip";
import { setStarkpadTitle, StarkpadTheme } from "@/components/starknet/StarkpadTheme";
import { EKUBO, CORE_TOKENS } from "@/lib/starknet/constants";
import { Skeleton } from "@/components/ui";
import { useToast } from "@/components/Toast";
import { FavoriteButton } from "@/components/starknet/FavoriteButton";
import { Copy, ExternalLink, Globe, XLogo, Telegram, Discord, ArrowLeft, Bolt, Layers } from "@/components/icons";
import { shortAddr, fmtUsd, fmtUsdCompact, fmtCompact, fmtPrice, timeAgo } from "@/lib/format";
import { readUsd } from "@/lib/usd";
import { UNREAD_LIQUIDITY } from "@/lib/unread";
import type { TerminalData, TerminalTrade } from "@/lib/server/terminal";
import type { MarketData } from "@/lib/server/marketdata";
import { GT_API, GT_NETWORK, STARKNET_GT_NETWORK, feltHex, isStarknetAddress, parseGtHolders, parseGtTrades } from "@/lib/terminalGt";
import { JUP_DATA_API, isSolanaAddress, parseJupTrades } from "@/lib/terminalSol";
import { fillsForQuote, mainPoolFills } from "@/lib/starknet/chartMerge";
import { chartFills } from "@/lib/starknet/poolSet";
import { PoolsList } from "@/components/starknet/PoolsList";
import { useDevSet } from "@/lib/client/chartData";
import { TRADES_OPTIMISTIC, useLiveTrades } from "@/lib/client/liveTrades";
import { newFlashState, pickFlashes, type FlashKind } from "@/lib/tapeFlash";
import { tapeRows } from "@/lib/tapeLegs";
import { maxKnownUsd, shortAge, sizeBarPct, tapeWhen } from "@/lib/tapeRow";
import { distinctLinks } from "@/lib/distinctLinks";
import { liveFigures } from "@/lib/starknet/liveApply";
import { useSnLivePrices, useSnTradeFlash } from "@/lib/client/snLivePrices";
import { outlierFlags } from "@/lib/chartOutliers";
import { canonical } from "@/lib/devWallets";
import { fromTerminalTrades } from "@/lib/chartAdapters";
import { GT_OHLCV_TF, chainExplorer, gtOhlcvPath, idRules, indexedChain, isTonAddress, parseGtOhlcv, parseGtToken, type OhlcvTf } from "@/lib/terminalChains";

// STARKPad's cards load only for a Starknet token (an Arc, Solana or EVM token page never downloads them)
const SnOrdersCard = dynamic(() => import("@/components/starknet/orders/SnOrdersCard").then((m) => m.SnOrdersCard), { ssr: false });
const ClaimCreatorFees = dynamic(() => import("@/components/starknet/ClaimCreatorFees").then((m) => m.ClaimCreatorFees), { ssr: false });
const SnComments = dynamic(() => import("@/components/starknet/SnComments").then((m) => m.SnComments), { ssr: false });
const RewardsCard = dynamic(() => import("@/components/starknet/RewardsCard").then((m) => m.RewardsCard), { ssr: false });
const CreatorFeesStarknet = dynamic(() => import("@/components/fees/CreatorFeesStarknet").then((m) => m.CreatorFeesStarknet), { ssr: false });
const LaunchCard = dynamic(() => import("@/components/starknet/LaunchCard").then((m) => m.LaunchCard), { ssr: false });
const MirrorCard = dynamic(() => import("@/components/starknet/MirrorCard").then((m) => m.MirrorCard), { ssr: false });
const ReceiversCard = dynamic(() => import("@/components/starknet/Takeover").then((m) => m.ReceiversCard), { ssr: false });
const LocksCard = dynamic(() => import("@/components/starknet/LocksCard").then((m) => m.LocksCard), { ssr: false });
const LpLockCard = dynamic(() => import("@/components/starknet/LpLockCard").then((m) => m.LpLockCard), { ssr: false });
// the creator's own tools (renders nothing unless the connected wallet is the token's creator on chain)
const DevPanel = dynamic(() => import("@/components/starknet/DevPanel").then((m) => m.DevPanel), { ssr: false });
const LaunchStagePanel = dynamic(() => import("@/components/starknet/LaunchStagePanel").then((m) => m.LaunchStagePanel), { ssr: false });
// The EVM trade panel (wagmi + viem, ~150 KB of chunks) only for an EVM launch, and the creator-only KYC / listing
// panels only for a STARKPad launch: a Starknet token page no longer downloads the EVM trade code (measured 2026-12-07).
const TradePanel = dynamic(() => import("@/components/TradePanel").then((m) => m.TradePanel), { ssr: false, loading: () => <Skeleton className="h-[420px] rounded-2xl" /> });
const KycApplyPanel = dynamic(() => import("@/components/KycApplyPanel").then((m) => m.KycApplyPanel), { ssr: false });
const GetListedPanel = dynamic(() => import("@/components/listing/GetListedPanel").then((m) => m.GetListedPanel), { ssr: false });
const MyPositionRow = dynamic(() => import("@/components/starknet/MyPositionRow").then((m) => m.MyPositionRow), { ssr: false });
const WalletProbe = dynamic(() => import("@/components/starknet/WalletProbe").then((m) => m.WalletProbe), { ssr: false });
const SwapBox = dynamic(() => import("@/components/starknet/SwapBox").then((m) => m.SwapBox), { ssr: false, loading: () => <Skeleton className="h-72 rounded-2xl" /> });
// a STARKPad v7 token's anti-snipe buy tax while its window runs (V7 null: never loaded)
const SnipeTaxBanner = dynamic(() => import("@/components/starknet/SnipeTax").then((m) => m.SnipeTaxBanner), { ssr: false });
import { V7 } from "@/lib/starknet/v7";
// STARKPad launcher v8 (V8 null: flag off or v8.json empty, never loaded): buyer notices + creator dashboard
import { V8 } from "@/lib/starknet/launcherV8/config";
const V8TokenNotices = dynamic(() => import("@/components/starknet/v8/NoticesV8").then((m) => m.V8TokenNotices), { ssr: false });
const V8Dashboard = dynamic(() => import("@/components/starknet/v8/DashboardV8").then((m) => m.V8Dashboard), { ssr: false });
import type { Candle } from "@/components/PriceChart";
import { MOVE_TERMINAL, isMoveCoinType, isMoveTerminalChain, moveExplorer, moveShort, moveTokenId, moveTrader, moveTxId } from "@/lib/terminalMove";
import { ChainLogo } from "@/components/ChainLogo";
import { TokenAvatar } from "@/components/TokenAvatar";
import { StarkpadBadge } from "@/components/starknet/StarkpadBadge";
import { LookalikePill } from "@/components/starknet/LookalikePill";
import { EcosystemPill } from "@/components/starknet/EcosystemPill";
import { LockPill } from "@/components/starknet/LockPill";
import { VetBadges } from "@/components/starknet/VetBadges";
import { SplitShown } from "@/components/starknet/FeeSplitPicker";
import { vetLookup } from "@/lib/starknet/vetting";
import { SyncChip } from "@/components/SyncChip";
import { TerminalSearch } from "@/components/TerminalSearch";
import { AllHolders } from "@/components/starknet/AllHolders";
import { arcAllocationLabels, useArcAllocations } from "@/components/arc/ArcAllocationsCard";
import { tapeKey } from "@/lib/bundleDesk";

/** The slice of the house Trade shape this page maps into the tape (client-safe mirror). */
interface PadTrade {
  time: number;
  side: "buy" | "sell";
  priceBase: number;
  baseAmount: number;
  tokenAmount: number;
  trader: string;
  txHash: string;
}

// lightweight-charts breaks under SSR - same treatment as the token page.
const NO_PAD: PadTrade[] = [];
const NO_TERM: TerminalTrade[] = [];
const PriceChart = dynamic(() => import("@/components/PriceChart").then((m) => m.PriceChart), {
  ssr: false,
  loading: () => <Skeleton className="h-[460px] rounded-xl sm:h-[600px]" />,
});
// Start downloading the chart code with the page, not after the data lands (~0.3 s desktop, ~1 s phone).
if (typeof window !== "undefined") void import("@/components/PriceChart").catch(() => {});

/**
 * TERMINAL - a dense pro view for ANY token on the active chain, launchpad or not.
 * Modelled on the lemon.fun token terminal: identity header, per-window stats strip,
 * chart, live tape, holders, and a trade rail. Our own launches get the real TradePanel;
 * external tokens get the pool identity and deep links - the app only routes trades for its
 * own launches, so anything else opens where it already lives.
 */

const WINDOWS = ["m5", "h1", "h6", "h24"] as const;
const WIN_LABEL: Record<(typeof WINDOWS)[number], string> = { m5: "5M", h1: "1H", h6: "6H", h24: "24H" };

/** One tape row's identity (the list key, the flash and outlier sets). */
const tradeKey = (t: { txHash: string; trader: string; side: string; tokenAmount: number }) => `${t.txHash}:${t.trader}:${t.side}:${t.tokenAmount}`;

function pct(n: number): string {
  if (!Number.isFinite(n)) return "-";
  if (n === 0) return "0%";
  // (a 4-digit move whole, grouped: "+2935.7 %" wrapped its "%" onto a second line in the phone's 24H tile)
  const a = Math.abs(n);
  return `${n > 0 ? "+" : ""}${a >= 1000 ? Math.round(n).toLocaleString("en-US") : n.toFixed(a < 10 ? 2 : 1)}%`;
}

function SocialIcon({ type }: { type: string }) {
  const t = type.toLowerCase();
  if (t.includes("twitter") || t === "x") return <XLogo size={12} />;
  if (t.includes("telegram")) return <Telegram size={12} />;
  if (t.includes("discord")) return <Discord size={12} />;
  return <Globe size={12} />;
}

/** Seconds per chart timeframe (GeckoTerminal answers on this grid). */

export default function Terminal() {
  const { address: addressParam } = useParams<{ address: string }>();
  // Move coin types carry "::", which the router hands over percent-encoded.
  const address = (() => {
    try {
      return decodeURIComponent(addressParam ?? "");
    } catch {
      return addressParam ?? "";
    }
  })();
  const { chain, cfg } = useChain();
  const toast = useToast();
  const [win, setWin] = useState<(typeof WINDOWS)[number]>("h24");
  // Buy / Sell from the header (and the phone's bottom bar) drive the trade box.
  const [side, setSide] = useState<{ s: "buy" | "sell"; k: number }>({ s: "buy", k: 0 });
  // limit / stop orders load when their section is first opened
  // Market / Limit · TP/SL in ONE card at the top of the rail (owner 2026-12-06: everything in view, no scrolling)
  const [tradeTab, setTradeTab] = useState<"market" | "orders">("market");
  const [orderCount, setOrderCount] = useState(0);
  // an order that fired brings its "sell now" into view (the Market tab hides the orders card)
  const onOrderCount = useCallback((n: number, fired: number) => { setOrderCount(n); if (fired > 0) setTradeTab("orders"); }, []);
  const [listTab, setListTab] = useState<"trades" | "holders">("trades");
  // Rarely used panels sit behind "More" (owner 2026-12-07: "simple, not too heavy"): mounted, and their code fetched,
  // only once opened. #more or #holders in the URL opens it.
  const [more, setMore] = useState(false);
  useEffect(() => {
    const read = () => {
      const h = window.location.hash;
      if (!/^#(more|holders)$/.test(h)) return;
      setMore(true);
      setTimeout(() => document.getElementById(h === "#more" ? "terminal-more" : "holders")?.scrollIntoView({ block: "start" }), 60);
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);
  const trade = (s: "buy" | "sell") => {
    setSide((x) => ({ s, k: x.k + 1 }));
    document.getElementById("trade")?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  // Starknet is not one of the app's chains (it has no launchpad here): the terminal serves it
  // on its own, picked by the address shape (a felt longer than an EVM address) or ?chain=starknet.
  // Starknet and Solana are not app chains either; same rule (address shape, or ?chain=).
  // (from the router, on the server too: reading window.location here rendered a different page
  // on the server than on the client, a hydration error for ?chain=starknet with a short address)
  const searchParams = useSearchParams();
  const chainParam = searchParams?.get("chain") ?? null;
  // ?buy=10 (the board's quick buy): the Starknet swap box opens on Buy with that many STRK filled in
  const buyParam = (() => { const v = searchParams?.get("buy") ?? ""; return /^\d{1,6}(\.\d{1,6})?$/.test(v) && Number(v) > 0 ? v : undefined; })();
  // Sui/Aptos mainnet (the app's own sui/aptos keys are the testnet launchpads). An explicit
  // chain wins over the address shape: an Aptos fungible-asset address looks like a Starknet felt.
  const moveChain = isMoveTerminalChain(chainParam) ? chainParam
    : isMoveCoinType(address) ? (cfg.move?.vm === "aptos" ? "aptos-mainnet" : "sui-mainnet")
      : null;
  // Indexed chains (Ethereum, Arbitrum, ..., TON, Tron): named by ?chain=, or a TON address.
  const ix = !moveChain ? indexedChain(chainParam) ?? (isTonAddress(address ?? "") ? indexedChain("ton") : null) : null;
  const starknet = !moveChain && !ix && (isStarknetAddress(address ?? "") || chainParam === "starknet");
  const orderLines = useChartLines(starknet ? address : null);
  const solana = !moveChain && !ix && !starknet && (isSolanaAddress(address ?? "") || chainParam === "solana");
  const label = moveChain ? MOVE_TERMINAL[moveChain].label : ix ? ix.label : starknet ? "Starknet" : solana ? "Solana" : cfg.label;
  const logoKey = moveChain ?? (ix ? ix.key : starknet ? "starknet" : solana ? "solana" : cfg.key);
  // Arc launcher: allocation wallets (supply kept aside at launch) are labelled in the holder list.
  const allocLabels = arcAllocationLabels(useArcAllocations(address, !moveChain && !ix && !starknet && !solana && cfg.key === "arc-mainnet"));
  const ex = moveChain
    ? moveExplorer(moveChain)
    : ix
      ? chainExplorer(ix)
    : starknet
    ? { token: (a: string) => `https://voyager.online/token/${a}`, address: (a: string) => `https://voyager.online/contract/${a}`, tx: (h: string) => `https://voyager.online/tx/${h}` }
    : solana
      ? { token: (a: string) => `https://solscan.io/token/${a}`, address: (a: string) => `https://solscan.io/account/${a}`, tx: (h: string) => `https://solscan.io/tx/${h}` }
      : cfg.explorer
      ? { token: (a: string) => `${cfg.explorer}/token/${a}`, address: (a: string) => `${cfg.explorer}/address/${a}`, tx: (h: string) => `${cfg.explorer}/tx/${h}` }
      : null;
  const isEvm = !!moveChain || !!ix || starknet || solana || cfg.kind !== "move";
  // A Starknet address with no token behind it: say so once, and stop asking (it polled every 8 s).
  const [gone, setGone] = useState("");
  const [snPartial, setSnPartial] = useState(false);
  const termUrl = moveChain ? (moveTokenId(address) ? withBase(`/api/terminal/${encodeURIComponent(address)}?chain=${moveChain}`) : null)
    : ix ? withBase(`/api/terminal/${encodeURIComponent(address)}?chain=${ix.key}`)
      : starknet ? withBase(`/api/terminal/${address}?chain=starknet`)
      : solana ? withBase(`/api/terminal/${address}?chain=solana`)
      : isEvm && /^0x[0-9a-fA-F]{40}$/.test(address ?? "") ? withBase(`/api/terminal/${address}?chain=${chain}`) : null;
  const q = usePoll<TerminalData>(
    termUrl,
    // Starknet: every 5 s while the page is looked at (the chart moves with each trade; the poll
    // store stops entirely while the tab is hidden), `stamp` dropping an answer older than the shown one.
    // (5 s, not 3.5 s: each poll that reaches the server is a billed function run.)
    // (1.5 s while only the cold server's basics are in: the full read lands within seconds)
    // (any chain: 1.5 s while the trade store is still filling in a token asked for the first time)
    { every: snPartial ? 1500 : starknet ? 5000 : 8000, persist: true, stamp: (x: TerminalData) => x?.at ?? 0, enabled: !gone },
  );
  const d = q.data?.address ? q.data : null;
  // A token the indexer has not read yet (any chain), or Starknet's cold-server basics: trades,
  // chart and holders still loading, which must never read as "no trades" / "holders unknown".
  const partial = !!d?.partial;
  // The stored tape's coverage (lib/tradeHistory.ts): "Syncing (x%)" until it is the whole history.
  const syncing = !!d?.syncing;
  useEffect(() => setSnPartial(partial), [partial]);
  // Starknet (2026-12-07 search): the on-chain ERC-20 check + whether any list knows the token. Gives a token on no list
  // its decimals before the indexer has read it (the trade box never guesses 18), and the "Unverified" warning.
  const snCheck = usePoll<{ token: { symbol: string; name: string; decimals: number }; trust: "verified" | "starkpad" | "listed" | "unverified" }>(
    starknet && address ? withBase(`/api/starknet/token-check?address=${encodeURIComponent(address)}`) : null, { every: 600_000, persist: true });
  // "Vetted by STARKPad team" + "SAFU": the public vetted map; shown only once the token check PASSED (lib/starknet/vetBadges.ts)
  const vetQ = usePoll<{ vetted: Record<string, { note: string }> | null }>(starknet && address ? withBase("/api/starknet/launches?vetted=1") : null, { every: 300_000, persist: true });
  const teamVet = starknet && address ? vetLookup(vetQ.data?.vetted)(address) : null;
  // On-chain decimals win (audit 2026-12-07 #3: the snapshot says 18 when its own read failed, and `0 || 18` made a
  // 0-decimal token 18). The trade box waits for the check (one cached read); only a failed check falls back to the snapshot.
  const snChk = snCheck.data?.token;
  const snTok = d && starknet
    ? snChk ? { address: d.address, symbol: d.info.symbol || snChk.symbol, name: d.info.name || snChk.name, decimals: snChk.decimals }
      : snCheck.loading || (d.partial && !d.info.symbol) ? null
        : { address: d.address, symbol: d.info.symbol || "TOKEN", name: d.info.name, decimals: d.info.decimals ?? 18 }
    : null;
  // A copy a server saved earlier, served while it re-reads the chain: say how old it is.
  const ageS = d && d.at > 1 ? Math.floor((Date.now() - d.at) / 1000) : 0;
  useEffect(() => setGone(""), [address]); // another token (same page instance): ask again
  useEffect(() => {
    if (starknet && !d && /^(not a Starknet token|bad address)$/i.test(q.error)) setGone(q.error);
  }, [starknet, d, q.error, address]);

  // A launchpad token with no DEX pair (a curve still on the pad) has its whole life in the
  // pad's own tape - fall back to the house trade/market reads so the terminal is never
  // empty for our own launches. URL null = poll disabled (usePoll contract).
  const needPad = !!d && d.ours && !d.pair;
  // (the full pad tape every 15 s; its newest trades through the 3 s live poll below)
  const padTq = usePoll<{ trades: PadTrade[] }>(needPad ? withBase(`/api/token/${address}/trades?chain=${chain}`) : null, { every: 15_000 });
  // THE TRADE LIST, LIVE: every 3 s while the tab is visible, only the trades newer than the newest
  // shown (lib/client/liveTrades), merged without duplicates; the server adds the pool's newest
  // blocks to the indexer's tape (it trails the chain by a minute or more).
  const padLiveUrl = useMemo(() => (needPad ? (since: number, fresh: boolean) => withBase(`/api/token/${address}/trades?chain=${chain}&since=${since}${fresh ? "&fresh=1" : ""}`) : null), [needPad, address, chain]);
  const padLive = useLiveTrades<PadTrade>({ url: padLiveUrl, base: padTq.data?.trades ?? NO_PAD, key: tapeKey, time: (t) => t.time, every: 1_500, optimisticToken: address });
  const haveD = !!d;
  const termLiveUrl = useMemo(() => (!needPad && haveD && termUrl && !gone ? (since: number, fresh: boolean) => `${termUrl}&live=1&since=${since}${fresh ? "&fresh=1" : ""}` : null), [needPad, haveD, termUrl, gone]);
  // this page's own bundle trades (any Arc token, any launchpad) show the moment they're mined, until the indexer has them
  const termLive = useLiveTrades<TerminalTrade>({ url: termLiveUrl, base: d?.trades ?? NO_TERM, key: tapeKey, time: (t) => t.time, every: 1_500,
    optimisticToken: address, optimisticMap: (o) => ({ time: o.time, side: o.side, priceUsd: o.priceBase, tokenAmount: o.tokenAmount, quoteAmount: o.baseAmount, valueUsd: o.baseAmount, trader: o.trader, txHash: o.txHash }) });
  const padMq = usePoll<{ market: MarketData | null }>(needPad ? withBase(`/api/token/${address}/market?chain=${chain}`) : null, { every: 30000 });
  const padMarket = padMq.data?.market ?? null;
  const padQuoteUsd = padMarket?.quoteUsd ?? 0;
  const padMcap = needPad && padMarket
    ? readUsd({ data: padMarket, usd: padMarket.mcapUsd, base: padMarket.mcapBase, quoteSymbol: padMarket.quoteSymbol, rate: padMarket.quoteUsd })
    : null;
  const padLiq = needPad && padMarket
    ? readUsd({ data: padMarket, usd: padMarket.liquidityUsd, base: padMarket.liquidityBase, quoteSymbol: padMarket.quoteSymbol, rate: padMarket.quoteUsd, source: UNREAD_LIQUIDITY })
    : null;


  const padTape = useMemo<TerminalTrade[]>(() => {
    if (!needPad) return [];
    return padLive.trades.map((t) => ({
      time: t.time,
      side: t.side,
      priceUsd: t.priceBase * padQuoteUsd,
      tokenAmount: t.tokenAmount,
      quoteAmount: t.baseAmount,
      valueUsd: t.baseAmount * padQuoteUsd,
      trader: t.trader,
      txHash: t.txHash,
    }));
  }, [needPad, padLive.trades, padQuoteUsd]);

  // The server's indexed read shares one GeckoTerminal quota per host IP, and serverless egress
  // IPs are shared with everyone else's functions (measured 2026-10-10: the same token read 300
  // trades locally and 0 in production). GeckoTerminal answers browsers (CORS *), so when the
  // server came back empty the page asks from the VIEWER's own IP, through the same parser.
  const gtNet = solana ? "" : moveChain ? MOVE_TERMINAL[moveChain].gt : ix ? ix.gt : starknet ? STARKNET_GT_NETWORK : GT_NETWORK[chain];
  // GeckoTerminal keys Move tokens by the short coin type and TON/Tron ones exactly (all
  // case-sensitive); EVM ones lowercase.
  const gtTokenRaw = d ? (moveChain ? moveShort(d.address) : ix && ix.kind !== "evm" ? d.address : d.address.toLowerCase()) : "";
  const gtToken = encodeURIComponent(gtTokenRaw);
  const moveIds = { token: moveTokenId, trader: moveTrader, tx: moveTxId };

  // Token-level data (stats, supply, pool, logo) from GeckoTerminal in the BROWSER when the
  // server came back without it - the server's shared IP draws 429s, and on chains Dexscreener
  // does not list (Plasma, Gnosis) GeckoTerminal is the only source of the stats themselves.
  const sameToken = useCallback((a: unknown, b: string) => {
    if (moveChain) return moveTokenId(a) !== "" && moveTokenId(a) === moveTokenId(b);
    if (starknet) return feltHex(a) !== "" && feltHex(a) === feltHex(b);
    if (ix && ix.kind !== "evm") return String(a ?? "").trim() === b.trim();
    return String(a ?? "").toLowerCase() === b.toLowerCase();
  }, [moveChain, starknet, ix]);
  // Solana's own tape source is Jupiter, but GeckoTerminal indexes it too ("solana").
  const tokNet = solana ? "solana" : gtNet;
  const tokId = solana ? encodeURIComponent(d?.address ?? "") : gtToken;
  // (Starknet: only when the page has no market or no name at all. Ekubo pools have no
  // GeckoTerminal id, so "no pair address" there is normal, and GT returns nothing for them.)
  const needGtTok = !!d && !needPad && !!tokNet && (starknet ? !d.stats || !d.info.symbol : !d.stats || !d.info.totalSupply || !d.pair?.address || !d.info.logo || !d.info.symbol);
  const gtTokQ = usePoll<unknown>(needGtTok ? `${GT_API}/networks/${tokNet}/tokens/${tokId}?include=top_pools` : null, { every: 120000 });
  const gtTok = useMemo(() => (needGtTok && d ? parseGtToken(gtTokQ.data, tokNet, d.address, solana ? (a, b) => String(a ?? "") === b : sameToken) : null), [needGtTok, d, gtTokQ.data, tokNet, sameToken, solana]);
  const symbol = d?.info.symbol || gtTok?.symbol || "";
  const name = d?.info.name || gtTok?.name || "";
  const supply = d?.info.totalSupply || gtTok?.totalSupply || 0;
  const logo = d?.info.logo || gtTok?.logo || "";

  // Starknet: the landed price pushed within ~1-3 s of a trade (lib/client/snLivePrices.ts, one stream per tab) over the
  // polled stats when it is not older (its last trade vs the polled tape's newest); header, MC and the chart's last
  // candle (PriceChart `live`) follow it, the header ticks green / red.
  const snLive = useSnLivePrices(starknet && d?.address ? [d.address] : null);
  const tradeFlash = useSnTradeFlash(); // every landed trade flashes the header green / red
  const s = useMemo<TerminalData["stats"]>(() => {
    if (d?.stats && starknet) {
      const lf = liveFigures({ priceUsd: d.stats.priceUsd, mcapUsd: d.stats.mcapUsd }, d.trades.length ? d.trades[d.trades.length - 1].time : 0, snLive(d.address));
      if (!lf.live || (lf.priceUsd === d.stats.priceUsd && lf.mcapUsd === d.stats.mcapUsd)) return d.stats;
      const r = d.stats.priceUsd > 0 ? lf.priceUsd / d.stats.priceUsd : 1;
      return { ...d.stats, priceUsd: lf.priceUsd, mcapUsd: lf.mcapUsd, priceNative: d.stats.priceNative * r, fdvUsd: d.stats.fdvUsd * r };
    }
    if (d?.stats) return d.stats;
    const gp = gtTok?.pools[0];
    if (!needPad && gp) {
      const mcap = gp.mcapUsd || gtTok!.mcapUsd;
      return {
        priceUsd: gp.priceUsd || gtTok!.priceUsd,
        priceNative: 0,
        mcapUsd: mcap,
        fdvUsd: Math.max(gtTok!.totalSupply * (gp.priceUsd || gtTok!.priceUsd), gp.fdvUsd || gtTok!.fdvUsd, mcap),
        liquidityUsd: gp.liquidityUsd,
        vol: gp.vol,
        buys: gp.buys,
        sells: gp.sells,
        change: gp.change,
      };
    }
    if (!needPad || !padMarket) return null;
    // The pad market covers the 24h window only - shorter windows honestly zero.
    const z = { m5: 0, h1: 0, h6: 0 };
    return {
      priceUsd: padMarket.priceUsd,
      priceNative: padMarket.priceBase,
      mcapUsd: padMarket.mcapUsd,
      fdvUsd: padMarket.mcapUsd,
      liquidityUsd: padMarket.liquidityUsd,
      vol: { ...z, h24: padMarket.volume24hUsd },
      buys: { ...z, h24: padMarket.buys24h },
      sells: { ...z, h24: padMarket.sells24h },
      change: { ...z, h24: padMarket.priceChange24hPct },
    };
  }, [d?.stats, d?.trades, d?.address, starknet, snLive, needPad, padMarket, gtTok]);
  // A Starknet read whose USD price did not answer carries a native price and a 0 dollar one:
  // that 0 is not a market cap, so it must not print as "$0" or as "LP locked".
  const starknetNoPrice = starknet && !!s && !(s.priceUsd > 0) && s.priceNative > 0;
  // Starknet's server read may also miss the pool lookup itself: ask for the token's deepest pool.
  // An app EVM chain too, when the server's pair gave no trade: Dexscreener's deepest pair can be one
  // GeckoTerminal does not index (Robinhood's EMPIREX: a "metric" pair, 404 there) while the token
  // trades in a v4 pool it does - the chart and the tape then come from GeckoTerminal's own top pool.
  const evmApp = !starknet && !moveChain && !ix && !solana;
  const gtPoolsQ = usePoll<{ data?: { attributes?: { address?: string } }[] }>(
    gtNet && d && !needPad && d.trades.length === 0 && (evmApp || !d.pair?.address) ? `${GT_API}/networks/${gtNet}/tokens/${gtToken}/pools?page=1` : null,
    { every: 60000 }, // a 429 here would otherwise leave the tape empty for minutes
  );
  const lookedUp = String(gtPoolsQ.data?.data?.[0]?.attributes?.address ?? "");
  const pairPool = (evmApp && d && d.trades.length === 0 && lookedUp) || d?.pair?.address || gtTok?.pools[0]?.pool || (starknet ? feltHex(lookedUp) : moveChain || ix ? lookedUp : "");
  const caseKept = !!moveChain || (!!ix && ix.kind !== "evm");
  const gtPool = !needPad && d && gtNet && d.trades.length === 0 && pairPool ? (caseKept ? encodeURIComponent(pairPool) : pairPool.toLowerCase()) : "";
  const gtTq = usePoll<{ data?: unknown }>(gtPool ? `${GT_API}/networks/${gtNet}/pools/${gtPool}/trades` : null, { every: 30000 });
  const gtTape = useMemo(
    () => (gtPool && d ? parseGtTrades(gtTq.data?.data, d.address, moveChain ? { ids: moveIds } : ix ? { ids: idRules(ix.kind) } : { felt: starknet }) ?? [] : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [gtPool, gtTq.data, d, starknet, moveChain, ix],
  );
  // (not while our own Transfer sweep is reading an Arc launch: GeckoTerminal's figures for those
  // were a month old, and the sweep's count replaces them as soon as it reaches the head)
  const gtHq = usePoll<unknown>(d && gtNet && !starknet && d.holders.status !== "ok" && !d.holders.scanning ? `${GT_API}/networks/${gtNet}/tokens/${gtToken}/info` : null, { every: 600000 });
  const holders = useMemo<TerminalData["holders"] | null>(() => {
    if (!d) return null;
    if (d.holders.status === "ok") return d.holders;
    const g = parseGtHolders(gtHq.data);
    return g ? { status: "ok", count: g.count, transfers: 0, top: [], top10Pct: g.top10Pct, asOf: g.asOf } : d.holders;
  }, [d, gtHq.data]);

  // Solana's tape comes from Jupiter (CORS allows this origin); the same browser fallback.
  const jupTq = usePoll<unknown>(solana && d && d.trades.length === 0 ? `${JUP_DATA_API}/txs/${d.address}?dir=desc` : null, { every: 15000 });
  const jupTape = useMemo(() => (solana && d ? parseJupTrades(jupTq.data, d.address) ?? [] : []), [solana, d, jupTq.data]);
  const fallbackTape = solana ? jupTape : gtTape;

  // tape: house data is ascending; the terminal shows newest first
  // (oldest first whatever the source's order: the Arc v4 pad sweep answers newest first)
  const allTrades = useMemo(() => {
    const src = needPad ? padTape : termLive.trades.length ? termLive.trades : fallbackTape;
    for (let i = 1; i < src.length; i++) if (src[i].time < src[i - 1].time) return [...src].sort((a, b) => a.time - b.time);
    return src;
  }, [needPad, padTape, termLive.trades, fallbackTape]);
  // The list: newest first, one row per transaction + wallet + side (a swap split over two pools is one trade,
  // lib/tapeLegs.ts); the newest 60. "Load more": the loaded ones first, then pages of older stored trades from the
  // server (`?before=<time>:<tx>`, 200 a page; the list only, the chart keeps its own history), de-duplicated.
  const [tapeN, setTapeN] = useState(60);
  const [older, setOlder] = useState<TerminalTrade[]>([]);
  const [olderNext, setOlderNext] = useState<string | null | undefined>(undefined); // undefined: not asked yet; null: nothing older
  const [olderBusy, setOlderBusy] = useState(false);
  useLayoutEffect(() => { setTapeN(60); setOlder([]); setOlderNext(undefined); }, [address]);
  const listTrades = useMemo(() => {
    if (!older.length) return allTrades;
    const seen = new Set(allTrades.map(tapeKey));
    const out = [...older.filter((t) => !seen.has(tapeKey(t))), ...allTrades];
    for (let i = 1; i < out.length; i++) if (out[i].time < out[i - 1].time) return out.sort((a, b) => a.time - b.time);
    return out;
  }, [older, allTrades]);
  const tape = useMemo(() => tapeRows(listTrades, tapeN), [listTrades, tapeN]);
  const localMore = useMemo(() => new Set(listTrades.map((t) => `${t.txHash}|${t.trader}|${t.side}`)).size > tape.length, [listTrades, tape.length]);
  // (server pages: the house tape only, not a pad's own list or a browser fallback)
  const pageable = !!termUrl && !needPad && termLive.trades.length > 0;
  const tapeMore = localMore || (pageable && olderNext !== null);
  const loadMore = async () => {
    if (localMore) return setTapeN((n) => n + 100);
    if (!pageable || olderBusy || olderNext === null) return;
    const first = listTrades[0];
    const cur = olderNext ?? (first ? `${first.time}:${first.txHash.toLowerCase()}` : null);
    if (!cur) return;
    setOlderBusy(true);
    try {
      const r = await fetch(`${termUrl}&before=${encodeURIComponent(cur)}`);
      if (!r.ok) throw new Error(String(r.status));
      const j = (await r.json()) as { trades?: TerminalTrade[]; next?: { t: number; tx: string } | null };
      const got = Array.isArray(j.trades) ? j.trades : [];
      setOlder((o) => { const seen = new Set(o.map(tapeKey)); return [...got.filter((t) => !seen.has(tapeKey(t))), ...o]; });
      setOlderNext(j.next ? `${j.next.t}:${j.next.tx}` : null);
      setTapeN((n) => n + 100);
    } catch {
      toast({ kind: "err", text: "Older trades didn't load" });
    } finally {
      setOlderBusy(false);
    }
  };
  // A brand-new STARKPad launch with no trade yet: its opening price at launch time, so the chart
  // opens (and the live candle runs from the spot price) instead of "no swaps".
  const snOpen = starknet && !partial && d?.starknetLaunch && !d.trades.length && supply > 0
    ? [{ time: Math.floor(d.starknetLaunch.createdAt / 1000), open: d.starknetLaunch.startMcapUsd / supply, high: d.starknetLaunch.startMcapUsd / supply, low: d.starknetLaunch.startMcapUsd / supply, close: d.starknetLaunch.startMcapUsd / supply, volume: 0 }]
    : null;
  // Before the first trade of a STARKPad launch: its opening candle. After it, the chart is built
  // from the trades themselves (PriceChart: candles per timeframe, folded into the indexer's, markers).
  const candles = useMemo(
    () => (snOpen && !snOpen.some((c) => !(c.close > 0)) ? snOpen : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [snOpen?.[0]?.close, snOpen?.[0]?.time],
  );
  // Real OHLCV for the chart, per timeframe, from GeckoTerminal - from the viewer's browser (its
  // quota is per IP, and the server's is shared). Trades alone (<= 300 recent swaps) left the
  // chart gappy. The launchpad's own curve tokens keep their pad tape.
  const ohlcvNet = solana ? "solana" : gtNet;
  const ohlcvPool = needPad ? "" : solana ? d?.pair?.address || gtTok?.pools[0]?.pool || "" : caseKept ? pairPool : pairPool.toLowerCase();
  const ohlcvToken = solana ? d?.address ?? "" : gtTokenRaw;
  const [ohlcvTf, setOhlcvTf] = useState<OhlcvTf>("15m");
  const [ohlcvCache, setOhlcvCache] = useState<{ key: string; data: Partial<Record<OhlcvTf, Candle[]>> }>({ key: "", data: {} });
  // Starknet: STARKPad's own candles (Ekubo's price history + the main pool's on-chain fills);
  // GeckoTerminal rate-limits too often to carry a chart there.
  // (from the URL: the chart starts loading with the page, not after its data)
  const snChart = starknet && address ? address : "";
  const ohlcvKey = snChart ? `starknet|${snChart}` : ohlcvNet && ohlcvPool && ohlcvToken ? `${ohlcvNet}|${ohlcvPool}|${ohlcvToken}` : "";
  // GeckoTerminal answers a 429 without CORS headers (the browser reports "Failed to fetch"), so
  // retry sooner until the first candles land.
  const ohlcvHave = !!ohlcvCache.data[ohlcvTf]?.length && ohlcvCache.key === ohlcvKey;
  const ohlcvQ = usePoll<unknown>(
    snChart ? withBase(`/api/starknet/chart?token=${snChart}&tf=${ohlcvTf}`) : ohlcvKey ? `${GT_API}${gtOhlcvPath(ohlcvNet, ohlcvPool, ohlcvToken, ohlcvTf)}` : null,
    { every: snChart ? 30000 : ohlcvHave ? 60000 : 20000 },
  );
  // (the poll store hands back the previous URL's answer for one render after the URL changes: on
  // a timeframe switch that answer is the OLD timeframe's and must not be filed under the new one)
  const ohlcvLast = useRef<{ tf: OhlcvTf; data: unknown }>({ tf: ohlcvTf, data: null });
  // Starknet HISTORY: the server merges GeckoTerminal's older candles into /api/starknet/chart (lib/server/starknet/
  // gtHistory.ts, stored and refreshed in the background). The browser no longer calls GeckoTerminal (CORS-refused:
  // console errors and failed requests on every load, 2026-12-06).

  useEffect(() => {
    const was = ohlcvLast.current;
    ohlcvLast.current = { tf: ohlcvTf, data: ohlcvQ.data };
    if (!snChart && ohlcvTf !== was.tf && ohlcvQ.data === was.data) return;
    // Only an answer for the timeframe now shown (a late answer for the previous one must not
    // be drawn under the new label).
    const sn = ohlcvQ.data as { tf?: string; candles?: Candle[] } | undefined;
    let bars = snChart ? (sn?.tf === ohlcvTf ? sn.candles ?? null : null) : parseGtOhlcv(ohlcvQ.data);
    if (!ohlcvKey || !bars?.length) return;
    setOhlcvCache((c) => ({ key: ohlcvKey, data: { ...(c.key === ohlcvKey ? c.data : {}), [ohlcvTf]: bars } }));
  }, [ohlcvQ.data, ohlcvKey, ohlcvTf, snChart]);

  // The chart's newest candles are folded from the very trades the page lists (PriceChart, with
  // lib/chartTrades: STARKPad's rule, on every chain), so the chart and the trades list always agree,
  // even when an indexer lags the chain or the two answers came from different servers.
  // (Starknet: only the fills in the chart's own pair; a fill in another quote's pool is priced off it.)
  const snQuote = snChart ? ((ohlcvQ.data as { quote?: string | null } | undefined)?.quote ?? undefined) : undefined;
  const snPool = snChart ? ((ohlcvQ.data as { pool?: string | null } | undefined)?.pool ?? undefined) : undefined;
  // (the real pools' fills, each at its own pool's price after it, as the server draws them: lib/starknet/poolSet.ts)
  const snPools = snChart ? ((ohlcvQ.data as { pools?: string[] | null } | undefined)?.pools ?? undefined) : undefined;
  const ohlcvData = useMemo(() => (ohlcvCache.key === ohlcvKey ? ohlcvCache.data : {}), [ohlcvCache, ohlcvKey]);
  // A trade priced more than 20x off the trades around it stays in the list (dimmed, "outlier") but never joins the
  // chart: one bad print can't flatten it (lib/chartOutliers.ts; the server's candles get the same guard).
  const outliers = useMemo(() => {
    const f = outlierFlags(allTrades.map((t) => t.priceUsd));
    return new Set(allTrades.filter((_, i) => f[i]).map(tradeKey));
  }, [allTrades]);
  const rowOut = useMemo(() => {
    const n = new Map<string, [number, number]>(); // tx|wallet|side -> [legs, legs off the chart]
    for (const t of allTrades) { const k = `${t.txHash}|${t.trader}|${t.side}`; const v = n.get(k) ?? [0, 0]; v[0]++; if (outliers.has(tradeKey(t))) v[1]++; n.set(k, v); }
    return (t: TerminalTrade) => { const v = n.get(`${t.txHash}|${t.trader}|${t.side}`); return !!v && v[1] > 0 && v[1] === v[0]; };
  }, [allTrades, outliers]);
  const chartTrades = useMemo(
    () => fromTerminalTrades((snChart ? (chartFills(allTrades as (TerminalTrade & { pool?: string; poolAfterUsd?: number })[], snPools?.length ? { price: snPool, real: snPools } : null) ?? mainPoolFills(fillsForQuote(allTrades as (TerminalTrade & { pool?: string })[], snQuote), snPool)) : allTrades).filter((t) => !outliers.has(tradeKey(t)))),
    [allTrades, snChart, snQuote, snPool, snPools, outliers],
  );
  // The dev's wallets, for our own launches (EVM pads and STARKPad): their trades are marked.
  const devChain = starknet ? (d?.starknetLaunch ? "starknet" : null) : !moveChain && !ix && !solana && d?.ours ? chain : null;
  const devs = useDevSet(devChain, d?.address, [d?.starknetLaunch?.creator]);
  // STARKPad: the creator is DEV; the other insiders (wallets it funded, buys in its transactions) are BUNDLE, as on the curve page
  const snCreator = devChain === "starknet" ? d?.starknetLaunch?.creator ?? "" : "";
  // The holders list's one DEV tag: the token's deployer as the server resolved it (any Starknet token: a STARKPad launch's
  // creator, a Launchy / Qubyt / curve record's creator, else its deploy transaction's sender); unknown = no tag.
  const snDeployer = starknet ? d?.deployer || d?.starknetLaunch?.creator || "" : "";
  const insider = (a: string) => (snCreator && canonical(a) !== canonical(snCreator) ? "LINKED" : "DEV");
  const onTf = useCallback((tf: OhlcvTf) => { if (tf in GT_OHLCV_TF) setOhlcvTf(tf); }, []);
  const ohlcv = ohlcvKey ? { data: ohlcvData, onTf, initial: "15m" as const } : undefined;
  const hasOhlcv = Object.values(ohlcvData).some((b) => b && b.length > 0);
  // A Starknet token page is a STARKPad page: its own title (the favicon follows StarkpadTheme).
  useEffect(() => {
    if (!starknet) return;
    if (gone) {
      setStarkpadTitle("Token not found · STARKPad");
      return () => setStarkpadTitle("");
    }
    if (!d) {
      setStarkpadTitle("STARKPad terminal");
      return () => setStarkpadTitle("");
    }
    const sym = String(d.info?.symbol ?? "").trim();
    setStarkpadTitle(`${sym ? `$${sym}` : "Token"}${d.stats?.priceUsd ? ` $${fmtPrice(d.stats.priceUsd)}` : ""} · STARKPad`);
    return () => setStarkpadTitle("");
  }, [starknet, d, gone]);

  const buys = s?.buys[win] ?? 0;
  const sells = s?.sells[win] ?? 0;

  // ── landed-trade flashes (owner 2026-12-07: "when buys land, it needs to be flashy"; rules in lib/tapeFlash.ts) ──
  // The tape holds only receipt-backed trades; of those, only rows arriving after the first settled read flash, at most
  // 5 per burst. Pure CSS (globals.css "tp-"): transform / opacity only, a plain fade under reduced motion.
  const rowKey = tradeKey;
  const flashSt = useRef(newFlashState());
  const [flash, setFlash] = useState<Map<string, FlashKind>>(() => new Map());
  const [bigRows, setBigRows] = useState<Set<string>>(() => new Set());
  const [chartPulse, setChartPulse] = useState(0);
  useLayoutEffect(() => { flashSt.current = newFlashState(); setFlash(new Map()); setBigRows(new Set()); }, [address]);
  // (before paint: a new row mounts with its flash, no frame of it sitting still first)
  useLayoutEffect(() => {
    if (!d) return;
    const got = pickFlashes(flashSt.current, tape.map((t) => ({ key: rowKey(t), txHash: t.txHash, side: t.side, valueUsd: t.valueUsd, time: t.time })), Date.now() / 1000, !partial && !syncing && sameToken(d.address, address));
    if (!got.size) return;
    setFlash((m) => new Map([...m, ...got]));
    const big = [...got].filter(([, k]) => k === "big").map(([k]) => k);
    if (big.length) setBigRows((b) => new Set([...b, ...big].slice(-60)));
    if ([...got.values()].some((k) => k !== "sell")) setChartPulse((n) => n + 1);
    // the class goes once the animation has run, so a remount (Trades / Holders tab) never replays it
    const t = setTimeout(() => setFlash((m) => { const n = new Map(m); for (const k of got.keys()) n.delete(k); return n; }), 2_000);
    return () => clearTimeout(t);
  }, [tape, partial, syncing, !!d]); // eslint-disable-line react-hooks/exhaustive-deps
  // this tab's own trades (posted only after their success receipt, lib/client/liveTrades): marked "You" in the tape
  const [ownTx, setOwnTx] = useState<Set<string>>(() => new Set());
  const [myAddr, setMyAddr] = useState("");
  const [tapeFilter, setTapeFilter] = useState<"all" | "buy" | "sell" | "mine">("all");
  const isMine = (t: TerminalTrade) => ownTx.has(t.txHash.toLowerCase()) || (!!myAddr && canonical(t.trader) === canonical(myAddr));
  // The rows listed under the chosen filter and the largest known USD among them (outliers left out), read once per
  // render: every row's size bar is drawn against that one figure (lib/tapeRow.ts).
  const tapeShown = useMemo(() => {
    const rows = tape.filter((t) => tapeFilter === "all" || (tapeFilter === "mine" ? isMine(t) : t.side === tapeFilter));
    return { rows, maxUsd: maxKnownUsd(rows.filter((t) => !rowOut(t))) };
  }, [tape, tapeFilter, ownTx, myAddr, rowOut]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const on = (e: Event) => {
      const det = (e as CustomEvent<{ trades?: { txHash: string }[] }>).detail;
      const hs = (det?.trades ?? []).map((x) => String(x.txHash).toLowerCase()).filter(Boolean);
      if (hs.length) setOwnTx((o) => new Set([...o, ...hs]));
    };
    window.addEventListener(TRADES_OPTIMISTIC, on);
    return () => window.removeEventListener(TRADES_OPTIMISTIC, on);
  }, []);
  // header: the price ticks green / red when it moves; the buys counter bumps when it grows (never on first paint)
  const livePrice = s && !starknetNoPrice ? s.priceUsd : 0;
  const lastPrice = useRef(0);
  const [tick, setTick] = useState<{ n: number; up: boolean }>({ n: 0, up: true });
  useEffect(() => {
    const was = lastPrice.current;
    lastPrice.current = livePrice;
    if (was > 0 && livePrice > 0 && livePrice !== was) setTick((x) => ({ n: x.n + 1, up: livePrice > was }));
  }, [livePrice]);
  const lastBuys = useRef<{ win: string; n: number } | null>(null);
  const [bump, setBump] = useState(0);
  useEffect(() => {
    const was = lastBuys.current;
    lastBuys.current = { win, n: buys };
    if (was && was.win === win && buys > was.n) setBump((b) => b + 1);
  }, [buys, win]);

  if (!isEvm) {
    return (
      <div className="glass p-10 text-center text-sm text-mut">
        The terminal reads EVM pools - switch to an EVM chain to open it.
      </div>
    );
  }

  return (
    <div className={starknet ? "pb-24 lg:pb-0" : undefined}>
      {starknet && <StarkpadTheme />}
      {starknet && <WalletProbe onAddress={setMyAddr} token={address} />}
      {/* The token switcher: one search field at the top, "/" or Cmd/Ctrl+K (components/TerminalSearch.tsx). */}
      <div className="mb-3 flex items-center gap-2" data-terminal-top>
        <Link href={starknet ? "/starknet" : "/terminal"} aria-label={starknet ? "Back to STARKPad" : "Back to the terminal"} className="inline-flex h-10 min-w-10 shrink-0 items-center justify-center gap-1.5 rounded-xl px-2 text-sm text-mut transition hover:text-acc">
          <ArrowLeft size={14} /> <span className="max-sm:hidden">{starknet ? "STARKPad" : "Terminal"}</span>
        </Link>
        <TerminalSearch prefer={logoKey} className="min-w-0 flex-1 sm:max-w-xl" />
        {/* the watchlist star: from the address alone, so it shows while loading or when the market is unreadable */}
        {starknet && !gone && <FavoriteButton token={d?.address ?? address} symbol={symbol || undefined} className="ms-auto" />}
      </div>

      {gone && (
        <div className="glass p-8 text-center">
          <h1 className="font-display text-xl font-bold">Token not found</h1>
          <p className="mt-1 text-sm text-mut" title="Check the address, or find it on the board">No Starknet token at {address.length > 20 ? shortAddr(address) : address || "this address"}</p>
          <Link href="/starknet#board" prefetch={false} className="btn-ghost btn-sm mt-4 inline-flex">Open the board</Link>
        </div>
      )}
      {q.error && !d && !gone && (
        <div className="glass border-danger/40 p-4 text-sm text-danger" role="alert">Couldn&apos;t read this token on {label}: {q.error}</div>
      )}
      {q.error && d && (
        <div className="glass mb-4 border-warn/40 px-4 py-3 text-xs text-warn">Showing the last good read - refresh failed ({q.error}).</div>
      )}

      {!d && !q.error && !gone && (
        <div className="space-y-4" aria-busy="true" aria-label="Loading the token">
          <Skeleton className="h-24 rounded-2xl" />
          <Skeleton className="h-[418px] rounded-2xl" />
        </div>
      )}

      {d && (
        <>
          {starknet && (
            <>
              {/* Phones: Buy / Sell always one tap away, above the home indicator. */}
              <div id="sp-buybar" className="fixed inset-x-0 bottom-0 z-40 flex gap-2 border-t border-white/10 bg-[#0c0c3a]/95 px-4 pb-[max(env(safe-area-inset-bottom),12px)] pt-3 backdrop-blur lg:hidden">
                <button type="button" onClick={() => trade("buy")} className="flex-[2] rounded-xl py-3 text-sm font-extrabold text-[#062a17]" style={{ background: "linear-gradient(90deg,#3ee08f,#7ff0b4)" }}>Buy {symbol ? `$${symbol}` : ""}</button>
                <button type="button" onClick={() => trade("sell")} className="flex-1 rounded-xl border border-white/15 py-3 text-sm font-bold"><Tr>Sell</Tr></button>
              </div>
            </>
          )}
          {starknet && !d.ours && !snCheck.data && !!snCheck.error && !/not a token|not a Starknet address|No contract is deployed/i.test(snCheck.error) && (
            <div className="glass mb-4 border-warn/40 px-4 py-3 text-xs text-warn" role="note" data-unchecked-token title={`STARKPad couldn't check this token right now. Confirm the contract before trading: ${d.address}`}>
              <b>Not checked</b> · <span className="font-mono text-[11px] text-fg/80">{shortAddr(d.address)}</span>
            </div>
          )}
          {starknet && !d.info.symbol && !!snCheck.error && /No contract is deployed/i.test(snCheck.error) && (
            <div className="glass mb-4 border-warn/40 p-4 text-xs text-warn" role="status" data-not-deployed>{snCheck.error}</div>
          )}
          {starknet && snCheck.data?.trust === "unverified" && !d.ours && (
            <div className="glass mb-4 border-warn/40 px-4 py-3 text-xs text-warn" role="note" data-unverified-token title={`Not on AVNU's verified list or any Starknet launchpad STARKPad reads. Anyone can make a token with any name or ticker. Confirm the contract before trading: ${d.address}`}>
              <b>Unverified</b> · <span className="font-mono text-[11px] text-fg/80">{shortAddr(d.address)}</span>
            </div>
          )}
          {starknet && !d.info.symbol && snCheck.error && /not a token|not a Starknet address/i.test(snCheck.error) && (
            <div className="glass mb-4 border-danger/40 p-4 text-xs text-danger" role="alert" data-not-token>{snCheck.error}</div>
          )}
          {/* ── header (owner 2026-12-07 on a phone: "website, x and tg look on the price ... make sure everything is responsive").
              Row 1: logo, name (ellipsis) + $TICKER, badges under it; price + 24h in a column that never shrinks.
              Row 2: the icon links on their own row, 40px tap areas, wrapping. Then the key figures: a 3-column grid on
              phones, one wrapping line from sm up; never clipped. 320px .. 2560px. ── */}
          <div className="glass mb-4 px-4 py-4 sm:mb-5 sm:px-5" data-terminal-header data-sp-trade={starknet ? tradeFlash(d.address) : undefined}>
            <div className="flex min-w-0 items-start gap-3 sm:gap-4">
              <StarkpadBadge on={!!d.starknetLaunch} size={40}>
                <TokenAvatar src={logo} symbol={symbol} address={d.address} size={40} square className="shrink-0 rounded-xl border border-white/10 object-cover" />
              </StarkpadBadge>
              <div className="min-w-0 flex-1" data-terminal-name>
                <div className="flex min-w-0 flex-wrap items-center gap-x-1.5">
                  <h1 className="min-w-0 max-w-full truncate font-display text-base font-extrabold sm:text-lg" title={name || d.address}>{name || shortAddr(d.address)}</h1>
                  <span className="min-w-0 max-w-full truncate font-mono text-xs text-mut" title={`$${symbol}`}>${symbol}</span>
                  <span className="shrink-0" title={`${label}${d.pair ? ` · ${d.pair.dexId} ${d.pair.label}` : ""}`}><ChainLogo bare chainKey={logoKey} label={label} size={14} /></span>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5 empty:hidden" data-badges>
                  {starknet && symbol && <LookalikePill r={{ token: d.address, symbol, name, official: !!(d.starknetLaunch as { official?: boolean } | undefined)?.official }} className="text-[10px]" />}
                  {starknet && <EcosystemPill token={d.address} />}
                  {starknet && <LockPill lock={d.starknetLaunch?.lpLock} className="text-[10px]" />}
                  {starknet && symbol && <VetBadges vetted={!!teamVet} note={teamVet?.note} r={{ token: d.address, symbol, name, official: !!(d.starknetLaunch as { official?: boolean } | undefined)?.official }} lpLock={d.starknetLaunch?.lpLock} checkFailed={!snCheck.data} className="text-[10px]" />}
                  {d.ours && <span className="chip chip-ok text-[10px]">launched here</span>}
                  {(partial || (starknet && ageS > 90)) && <span className="chip chip-mut animate-pulse text-[10px]" title={partial ? "Trades, chart and holders are being read from the chain" : `This copy is ${Math.round(ageS / 60)} min old; a fresh read is on its way`}>{partial ? "loading…" : `updating · ${ageS < 3600 ? `${Math.max(1, Math.round(ageS / 60))} min` : `${Math.round(ageS / 3600)} h`}`}</span>}
                </div>
              </div>
              <div className="min-w-[5.5rem] shrink-0 whitespace-nowrap text-right" data-terminal-price>
                <div key={tick.n} className={clsx("font-display text-lg font-extrabold leading-tight text-gradient sm:text-2xl", tick.n > 0 && (tick.up ? "tp-tick tp-tick-up" : "tp-tick tp-tick-down"))} data-price-tick title={starknetNoPrice ? "The STRK price didn't load: USD values are unavailable" : undefined}>{s && !starknetNoPrice ? fmtUsd(s.priceUsd) : "-"}</div>
                {s ? (
                  <div className={clsx("num text-xs font-bold", s.change.h24 >= 0 ? "text-up" : "text-down")}>{pct(s.change.h24)} <span className="font-normal text-mut">24h</span></div>
                ) : <div className="num text-xs text-mut">-</div>}
              </div>
            </div>

            <div className="-mb-1 -ml-2.5 mt-2 flex flex-wrap items-center gap-1" data-terminal-links>
              <button type="button" aria-label={`Copy the token address ${d.address}`} title={`Copy ${shortAddr(d.address)}`}
                onClick={() => { navigator.clipboard?.writeText(d.address); toast({ kind: "ok", text: "Address copied" }); }} className="grid h-10 w-10 shrink-0 place-items-center rounded-lg text-mut transition hover:bg-white/[0.06] hover:text-fg">
                <Copy size={14} />
              </button>
              {ex && <a href={ex.token(d.address)} target="_blank" rel="noreferrer" aria-label="Explorer" title="Explorer" className="grid h-10 w-10 shrink-0 place-items-center rounded-lg text-mut transition hover:bg-white/[0.06] hover:text-fg"><ExternalLink size={14} /></a>}
              {d.info.websites.slice(0, 1).map((w) => <a key={w} href={w} target="_blank" rel="noreferrer" aria-label="Website" title={w} className="grid h-10 w-10 shrink-0 place-items-center rounded-lg text-mut transition hover:bg-white/[0.06] hover:text-fg"><Globe size={14} /></a>)}
              {distinctLinks(d.info.socials, d.info.websites.slice(0, 1)).map((so) => <a key={so.url} href={so.url} target="_blank" rel="noreferrer" aria-label={so.type} title={so.type} className="grid h-10 w-10 shrink-0 place-items-center rounded-lg text-mut transition hover:bg-white/[0.06] hover:text-fg"><SocialIcon type={so.type} /></a>)}
            </div>

            {/* ── key figures: MC · Liq · Vol 24h · Holders · Txns (Supply is under More); 3 columns on a phone ── */}
            <dl className="mt-3 grid grid-cols-3 gap-x-4 gap-y-3 border-t border-white/[0.06] pt-3 text-xs leading-relaxed sm:flex sm:flex-wrap sm:gap-x-6 sm:gap-y-2" data-terminal-stats>
              {[
              // An indexer can omit the market cap (Dexscreener does for APT): then say it's FDV. Our own pad tokens read
              // off the pad market (lib/usd.ts): a missing quote price prints the quote asset, never "$0". A priced pool
              // with no reserves read is "-", not "$0"; a fresh STARKPad pool holds only tokens: "LP locked".
              [s && !s.mcapUsd && s.fdvUsd ? "FDV" : "MC", padMcap ? padMcap.text : s ? (starknetNoPrice ? "-" : fmtUsdCompact(s.mcapUsd || s.fdvUsd)) : "-"],
              ["Liq", padLiq ? padLiq.text : s ? (s.liquidityUnread ? "-" : starknetNoPrice ? "-" : starknet && d.starknetLaunch && s.liquidityUsd < 0.5 ? (d.starknetLaunch.lpLock === "not-effective" ? "Not effectively locked" : d.starknetLaunch.lpLock === "unknown" ? "-" : "LP locked") : !(s.liquidityUsd > 0) && s.mcapUsd > 0 ? "-" : fmtUsdCompact(s.liquidityUsd)) : "-"],
              ["Vol 24h", s && !starknetNoPrice ? fmtUsdCompact(s.vol.h24) : "-"],
              ["Holders", holders!.status === "ok" ? fmtCompact(holders!.count) : "-"],
              ["Txns", s ? fmtCompact(s.buys.h24 + s.sells.h24) : "-"],
              ].map(([label, value]) => (
                <div key={label as string} className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-1.5">
                  <dt className="text-[11px] text-mut sm:text-xs">{({ MC: "Market cap", Liq: "Liquidity", Txns: "Trades 24h" } as Record<string, string>)[label as string] ?? label}</dt>
                  <dd className="num break-words font-semibold text-fg">{value}</dd>
                </div>
              ))}
            </dl>
          </div>

          {/* ── 5M / 1H / 6H / 24H: change, and the buy / sell split as a thin bar; counts on the picked one ── */}
          {s && (
            <div className="mb-4 grid grid-cols-4 gap-2 sm:mb-5 sm:gap-3" role="group" aria-label="Time window">
              {WINDOWS.map((w) => {
                const b = s.buys[w] ?? 0, se = s.sells[w] ?? 0;
                return (
                  <button
                    key={w}
                    type="button"
                    onClick={() => setWin(w)}
                    aria-pressed={win === w}
                    title={`${WIN_LABEL[w]}: volume ${fmtUsdCompact(s.vol[w])} · ${fmtCompact(b)} buys · ${fmtCompact(se)} sells`}
                    className={clsx("rounded-lg border min-w-0 px-2 py-2 text-left transition sm:px-3", win === w ? "border-acc/40 bg-acc/10" : "border-white/[0.06] bg-white/[0.02] hover:border-white/15")}
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-x-1">
                      <span className="text-[10px] font-semibold text-mut">{WIN_LABEL[w]}</span>
                      <span className={clsx("num whitespace-nowrap text-xs font-bold", s.change[w] >= 0 ? "text-up" : "text-down")}>{pct(s.change[w])}</span>
                    </div>
                    <div className={clsx("mt-1.5 flex h-1 overflow-hidden rounded-full", b + se > 0 ? "bg-down/50" : "bg-white/10")}>
                      {b + se > 0 && <div className="rounded-full bg-up" style={{ width: `${(b / (b + se)) * 100}%` }} />}
                    </div>
                    {win === w && (
                      <div className="num mt-1 flex flex-wrap justify-between gap-x-1 text-[10px]" data-win-counts>
                        <span className="text-up"><span key={bump} className={clsx(bump > 0 && "tp-bump")}>{fmtCompact(buys)}</span> buys</span>
                        <span className="text-down">{fmtCompact(sells)} sells</span>
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {/* minmax(0,1fr): the chart toolbar and trades table may not widen the page on phones. */}
          <div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-3 lg:gap-6">
            {/* ── chart + tape ─────────────────────────────────────────────────── */}
            <div className="min-w-0 lg:col-span-2">
              <div className="glass relative min-h-[484px] p-3 sm:min-h-[624px] sm:p-4">
                {/* A STARKPad launch nobody has traded yet: say so over the (flat) chart. */}
                {snOpen && (
                  <div className="pointer-events-none absolute inset-x-0 top-1/2 z-10 mx-auto w-fit -translate-y-1/2 rounded-xl border border-white/10 bg-black/50 px-4 py-2 text-center text-xs text-mut backdrop-blur" title="The chart starts with the first buy">
                    <div className="font-semibold text-fg">No trades yet</div>
                    Opened at {fmtUsdCompact(d.starknetLaunch!.startMcapUsd)} MC
                  </div>
                )}
                {candles.length || chartTrades.length || hasOhlcv ? (
                  <PriceChart marksDefault={!starknet} slim pulse={chartPulse} markerLines={orderLines.lines} onLineMove={orderLines.move} onLineCancel={orderLines.cancel} lineTools={orderLines.tools} onLineAdd={orderLines.add} candles={candles} trades={chartTrades} dev={devs} quote={s && s.priceNative > 0 && s.priceUsd > 0 && (d.pair?.quoteSymbol || d.starknetLaunch?.quoteSymbol) ? { symbol: (d.pair?.quoteSymbol || d.starknetLaunch?.quoteSymbol)!, usd: s.priceUsd / s.priceNative } : null} usd prefer="candle" ohlcv={ohlcv} supply={d.info.totalSupply || undefined} defaultMode={starknet && !CORE_TOKENS.some((t) => BigInt(t.address) === BigInt(d.address)) ? "mcap" : "price"}
                    live={starknet && s?.priceUsd && !partial ? { price: s.priceUsd, at: Math.max(d.at, snLive(d.address)?.p === s.priceUsd ? (snLive(d.address)!.at + 1) * 1000 : 0) } : undefined} />
                ) : (
                  <div className="flex min-h-[460px] items-center justify-center text-sm text-mut sm:min-h-[600px]">
                    {partial || syncing ? <span className="animate-pulse">Reading the chart from the chain… <SyncChip history={d.history} syncing={syncing} /></span> : d.pair ? "No recent swaps in the scanned window." : `No indexed pool for this token on ${label}.`}
                  </div>
                )}
              </div>

              <div className="glass mt-4 p-4 lg:mt-6">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="tabs" role="tablist" aria-label="Trades or holders">
                    {(["trades", "holders"] as const).map((k) => (
                      <button key={k} type="button" role="tab" aria-selected={listTab === k} onClick={() => setListTab(k)} className="tab">
                        <Tr>{k === "trades" ? "Trades" : "Holders"}</Tr>
                        {k === "holders" && holders?.status === "ok" && <span className="tab-count">{fmtCompact(holders.count)}</span>}
                      </button>
                    ))}
                  </div>
                  {listTab === "trades" && (
                    <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
                      <SyncChip history={d.history} syncing={syncing} className="whitespace-nowrap max-sm:hidden" />
                      <div className="flex rounded-lg border border-white/[0.07] bg-black/20 p-0.5 text-[11px] font-semibold" role="group" aria-label="Filter trades" data-tape-filter>
                        {([["all", "All"], ["buy", "Buys"], ["sell", "Sells"], ["mine", "Mine"]] as const).map(([k, l]) => (
                          <button key={k} type="button" aria-pressed={tapeFilter === k} onClick={() => setTapeFilter(k)}
                            title={k === "mine" ? "Your trades (this wallet)" : undefined}
                            className={clsx("rounded-md px-2 py-0.5 transition", tapeFilter === k ? (k === "buy" ? "bg-up/15 text-up" : k === "sell" ? "bg-down/15 text-down" : "bg-white/[0.08] text-fg") : "text-mut hover:text-fg")}>{l}</button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
                {listTab === "holders" ? (() => { const topList = (
                  holders?.status !== "ok" ? (
                    <p className="py-6 text-center text-xs text-mut" title={holders?.scanning ? "Reading every transfer since launch" : partial ? undefined : "The holder index didn't answer: unknown, not zero"}>{holders?.scanning || partial ? "Loading holders…" : "Holders unavailable"}</p>
                  ) : !holders.top.length ? (
                    <p className="py-6 text-center text-xs text-mut" title={holders.top10Known === false ? "This chain doesn't publish the list" : "Pools and the pad hold the supply"}>{holders.top10Known === false ? "No holder list" : "No wallet holders yet"}</p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full whitespace-nowrap text-xs leading-5" title="Pools, lockers, burns and platform wallets are left out">
                        <thead>
                          <tr className="text-left text-[10px] uppercase tracking-wide text-mut">
                            <th className="py-2.5 pr-2 font-semibold">#</th>
                            <th className="py-2.5 pr-2 font-semibold">Wallet</th>
                            <th className="py-2.5 pr-2 text-right font-semibold">Share</th>
                            <th className="w-1/3 py-1 font-semibold"><span className="sr-only">Bar</span></th>
                          </tr>
                        </thead>
                        <tbody className="num">
                          {holders.top.map((h, i) => (
                            <tr key={h.address} className="border-t border-white/[0.04]">
                              <td className="py-1.5 pr-2 text-mut">{i + 1}</td>
                              <td className="py-1.5 pr-2">
                                {ex ? <a href={ex.address(h.address)} target="_blank" rel="noreferrer" className="transition hover:text-acc">{shortAddr(h.address)}</a> : shortAddr(h.address)}
                                {snDeployer && canonical(h.address) === canonical(snDeployer) && <span className="ml-1 rounded bg-warn/15 px-1 text-[10px] font-bold text-warn" title="The wallet that deployed this token">DEV</span>}
                                {starknet && feltHex(h.address) === feltHex(EKUBO.core) && <span className="ml-1 rounded border border-line px-1 text-[10px]">Ekubo pools</span>}
                                {allocLabels[h.address.toLowerCase()] && <span className="ml-1 rounded border border-warn/40 px-1 text-[10px] text-warn">{allocLabels[h.address.toLowerCase()]}</span>}
                              </td>
                              <td className="py-1.5 pr-2 text-right">{h.pct.toFixed(2)}%</td>
                              <td className="py-1.5"><div className="h-1.5 overflow-hidden rounded-full bg-white/[0.06]"><div className="h-full rounded-full bg-acc/70" style={{ width: `${Math.min(100, h.pct * (100 / Math.max(1, holders.top[0].pct)))}%` }} /></div></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )
                  );
                  // Starknet: every holder from the holder book (with a wallet search), the top list until it answers
                  return starknet && d ? <AllHolders token={d.address} explorer={ex ? (a) => ex.address(a) : undefined} deployer={snDeployer || undefined} fallback={topList} /> : topList;
                })() : tape.length === 0 ? (
                  partial || syncing ? <div className="space-y-1.5 py-2" aria-busy="true" aria-label="Loading trades">{[0, 1, 2, 3, 4].map((i) => <div key={i} className="skeleton h-5 rounded" />)}</div>
                  : <p className="py-6 text-center text-xs text-mut">{snOpen ? "No trades yet" : "No recent swaps"}</p>
                ) : (
                  <div className="overflow-x-auto">
                    {/* Fixed columns, their widths on the header cells. Under 640px: Time 13%, Type 15%, USD 20%, Maker the rest,
                        Tx 36px. From 640px: Time 14%, Type 10%, USD 12%, amount 15%, Price 17%, Maker the rest, Tx 44px.
                        scripts/terminal-tape-design.test.mjs holds the arithmetic (fits 375px, even gaps at 790px). */}
                    <table className="w-full table-fixed whitespace-nowrap text-xs leading-5" data-tape-table>
                      <thead>
                        <tr className="text-left text-[10px] uppercase tracking-wide text-mut">
                          <th className="w-[13%] py-2.5 ps-2 text-start font-semibold sm:w-[14%] sm:ps-3">Time</th>
                          <th className="w-[15%] py-2.5 text-start font-semibold sm:w-[10%]">Type</th>
                          <th className="w-[20%] py-2.5 pe-2 text-end font-semibold sm:w-[12%]">USD</th>
                          <th className="hidden truncate py-2.5 pe-3 text-end font-semibold sm:table-cell sm:w-[15%]" title={symbol || undefined}>{symbol || "Tokens"}</th>
                          <th className="hidden py-2.5 pe-3 text-end font-semibold sm:table-cell sm:w-[17%]">Price</th>
                          {/* the label starts where the addresses start: an 11-character box (the short address) between the same two spacers as the rows */}
                          <th className="py-2.5 ps-2 text-start font-semibold sm:ps-1.5">
                            <span className="flex"><span className="hidden flex-1 sm:block" /><span className="flex w-[11ch] font-mono text-xs"><span className="font-sans text-[10px] leading-5">Maker</span></span><span className="flex-1" /></span>
                          </th>
                          <th className="w-9 py-2.5 font-semibold sm:w-11"><span className="sr-only">Tx</span></th>
                        </tr>
                      </thead>
                      <tbody className="num">
                        {tapeShown.rows.map((t) => (
                          <tr key={rowKey(t)} data-tape-row data-tx={t.txHash} data-big={isBigTrade(t.valueUsd) ? t.side : undefined} data-flash={flash.get(rowKey(t))} className={clsx("border-t border-white/[0.04] transition-colors hover:bg-white/[0.03]", t.side === "buy" ? "tp-buy" : "tp-sell", isBigTrade(t.valueUsd) && "tp-big", flash.has(rowKey(t)) && `tp-flash tp-flash-${flash.get(rowKey(t))}`, isMine(t) && "tp-mine", rowOut(t) && "opacity-40")} data-outlier={rowOut(t) || undefined} data-legs={t.legs} title={rowOut(t) ? "Outlier: priced far from the trades around it, left off the chart" : `${t.priceUsd > 0 ? `Price ${fmtUsd(t.priceUsd)}` : t.tokenAmount > 0 && t.quoteAmount > 0 ? `Price ${fmtPrice(t.quoteAmount / t.tokenAmount)} ${d.pair?.quoteSymbol ?? ""}` : "Price -"}${t.legs ? ` · ${t.legs} pools` : ""}`}>
                            <td className="py-2.5 ps-2 text-mut sm:ps-3" title={tapeWhen(t.time)}>{shortAge(timeAgo(t.time))}</td>
                            <td className="py-2.5">
                              {bigRows.has(rowKey(t)) ? (
                                <span className="flex h-5 w-fit min-w-[2.5rem] items-center justify-center rounded-md bg-up/25 px-1 font-sans text-[11px] font-bold leading-none text-up" data-tape-side={t.side} data-big-buy>Big buy</span>
                              ) : (
                                <span className={clsx("flex h-5 w-10 items-center justify-center rounded-md font-sans text-[11px] font-semibold leading-none", t.side === "buy" ? "bg-up/[0.14] text-up" : "bg-down/[0.14] text-down")} data-tape-side={t.side}>{t.side === "buy" ? "Buy" : "Sell"}</span>
                              )}
                            </td>
                            <td className={clsx("relative py-2.5 text-end", t.side === "buy" ? "text-up" : "text-down", isBigTrade(t.valueUsd) ? "font-bold" : "font-medium")}>
                              <span aria-hidden data-tape-size className={clsx("pointer-events-none absolute inset-y-[5px] end-0 rounded", t.side === "buy" ? "bg-up/[0.09]" : "bg-down/[0.09]")} style={{ width: `${sizeBarPct(rowOut(t) ? 0 : t.valueUsd, tapeShown.maxUsd)}%` }} />
                              <span className="relative pe-2">{t.valueUsd > 0 ? fmtUsdCompact(t.valueUsd) : "-"}</span>
                            </td>
                            <td className="hidden py-2.5 pe-3 text-end text-fg sm:table-cell">{t.tokenAmount > 0 ? fmtCompact(t.tokenAmount) : "-"}</td>
                            <td className="hidden py-2.5 pe-3 text-end text-fg/75 sm:table-cell">{t.priceUsd > 0 ? `$${fmtPrice(t.priceUsd)}` : "-"}</td>
                            <td className="py-2.5 ps-2 sm:ps-1.5">
                              <div className="flex items-center">
                                <span className="hidden flex-1 sm:block" />
                                {!t.trader ? <span className="text-mut">-</span> : ex ? (
                                  <a href={ex.address(t.trader)} target="_blank" rel="noreferrer" title={t.trader} className="relative min-w-0 text-mut transition hover:text-acc after:absolute after:-inset-y-3 after:-inset-x-1 after:content-['']"><span className="block truncate">{shortAddr(t.trader)}</span></a>
                                ) : <span className="min-w-0 truncate text-mut">{shortAddr(t.trader)}</span>}
                                <span className="flex flex-1 items-center gap-1 ps-1">
                                  {"via" in t && typeof t.via === "string" && t.via && <span className="hidden shrink-0 text-[10px] text-mut/70 sm:inline" title={`Executed through ${t.via}; the wallet shown is the real buyer or seller`} data-trade-via>via {t.via}</span>}
                                  {devs.has(canonical(t.trader)) && (insider(t.trader) === "LINKED" ? <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-white/35" title="Linked to the launch: received tokens in the launch transaction (an allocation or airdrop), was funded by the creator, or traded in the same transaction as the creator" aria-label="Linked wallet" /> : <span className={clsx("shrink-0 rounded px-1 text-[10px] font-bold leading-4", t.side === "sell" ? "bg-down/15 text-down" : "bg-warn/15 text-warn")} title="The dev (creator or a wallet it funded at launch)">DEV</span>)}
                                  {isMine(t) && <span className="shrink-0 rounded bg-acc/15 px-1 text-[10px] font-bold leading-4 text-acc" title="Your trade (this wallet)" data-tape-you>You</span>}
                                </span>
                              </div>
                            </td>
                            <td className="py-2.5 text-end">
                              {ex ? (
                                <a href={ex.tx(t.txHash)} target="_blank" rel="noreferrer" aria-label="Open the transaction in the explorer" className="-my-2.5 inline-grid h-10 w-9 place-items-center text-mut transition hover:text-acc sm:w-10"><ExternalLink size={12} /></a>
                              ) : null}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {tapeShown.rows.length === 0 && <p className="py-6 text-center text-xs text-mut" data-tape-none>{tapeFilter === "mine" ? "None of your trades are in this list" : "No trades match this filter"}</p>}
                    {tapeMore && (
                      <button type="button" onClick={() => void loadMore()} disabled={olderBusy} aria-busy={olderBusy} className="mt-2 min-h-10 w-full rounded-lg border border-white/[0.07] text-xs font-semibold text-mut transition hover:border-white/15 hover:text-fg disabled:animate-pulse" data-tape-more>{olderBusy ? "Loading…" : "Load more"}</button>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* ── rail: trade + pool + holders ─────────────────────────────────── */}
            <div className="min-w-0 space-y-4 lg:space-y-6">
              {/* a mirror of an Arc token: says so (and its Arc-tied market first, where there is one) */}
              {starknet && (
                <div id="trade" className="glass scroll-mt-24 p-4 sm:p-5" data-trade-tabs>
                  {V7 && d.starknetLaunch?.version === 2 && <SnipeTaxBanner token={d.address} />}
                  {V8 && <V8TokenNotices token={d.address} />}
                  {snTok && <MyPositionRow token={d.address} decimals={snTok.decimals} symbol={snTok.symbol} priceUsd={s?.priceUsd ?? 0} />}
                  <div className="mb-3 flex items-center gap-1 text-[13px] font-semibold" role="tablist">
                    <Bolt size={14} className="mr-1 text-acc" />
                    {([["market", "Market"], ["orders", "Limit · TP/SL"]] as const).map(([k, label]) => (
                      <button key={k} role="tab" aria-selected={tradeTab === k} onClick={() => setTradeTab(k)} title={k === "orders" ? "Drag the order lines on the chart to move them" : undefined}
                        className={`rounded-lg px-2.5 py-1 transition ${tradeTab === k ? "bg-white/[0.08] text-fg" : "text-mut hover:text-fg"}`}><Tr>{label}</Tr>{k === "orders" && orderCount > 0 && <span className="num ms-1 rounded-full bg-[#EC796B] px-1.5 text-[10px] font-bold text-[#1a0b08]" data-orders-count>{orderCount}</span>}</button>
                    ))}
                    
                  </div>
                  <div hidden={tradeTab !== "market"}>
                  {!snTok ? <Skeleton className="h-72 rounded-2xl" /> : <SwapBox token={snTok} side={side.s} sideKey={side.k} prefill={buyParam} spot={s && s.priceNative > 0 && d.pair?.quoteAddress ? { quote: d.pair.quoteAddress, perToken: s.priceNative } : undefined} optimistic onDone={() => { termLive.kick(true); q.refresh(); }} />}
                  {snTok && <Link prefetch={false} href={`/starknet/bundle?token=${d.address}`} className="mt-2 block text-center text-[11px] text-mut hover:text-fg" data-sn-bundle-link title="Trade with many wallets of your own">Bundle</Link>}
                  </div>
                  {/* kept mounted on the Market tab too: open orders stay on the chart and their count on the tab */}
                  <div hidden={tradeTab !== "orders"} className="-mx-3 -mb-3"><Suspense fallback={null}>{snTok && <SnOrdersCard token={d.address} symbol={snTok.symbol} decimals={snTok.decimals} route="swap" drafts={tradeTab === "orders"} onCount={onOrderCount} pageQuote={s ? { priceUsd: s.priceUsd, mcapUsd: s.mcapUsd } : null} />}</Suspense></div>
                </div>
              )}
              {starknet && <MirrorCard token={d.address} />}
              {starknet ? null : d.ours ? (
                <div className="lg:sticky lg:top-20">
                  <TradePanel token={d.address} symbol={d.info.symbol} quoteSymbol={d.pair?.quoteSymbol ?? padMarket?.quoteSymbol} priceBase={s?.priceNative ?? 0} onDone={() => { padLive.kick(true); termLive.kick(true); q.refresh(); padTq.refresh(); padMq.refresh(); }} />
                </div>
              ) : (
                <div className="glass p-4">
                  <div className="mb-2.5 flex items-center gap-2 text-sm font-bold" title="The app only routes trades for tokens launched here"><Bolt size={14} className="text-acc" /> Trade</div>
                  <div className="grid gap-1.5">
                    {d.pair?.url && (
                      <a href={d.pair.url} target="_blank" rel="noreferrer" className="btn-ghost btn-sm justify-between">
                        Dexscreener <ExternalLink size={12} />
                      </a>
                    )}
                    {d.info.websites.slice(0, 1).map((w) => (
                      <a key={w} href={w} target="_blank" rel="noreferrer" className="btn-ghost btn-sm justify-between">
                        Project site <ExternalLink size={12} />
                      </a>
                    ))}
                    {ex && (
                      <a href={ex.token(d.address)} target="_blank" rel="noreferrer" className="btn-ghost btn-sm justify-between">
                        Explorer <ExternalLink size={12} />
                      </a>
                    )}
                  </div>
                </div>
              )}

              {/* BUNDLE ANY ARC TOKEN: UniPad launches trade in one transaction through the bundle router; a token
                  from another launchpad (Argus, Peach, Faze, any Arc pool) routes every wallet through the aggregator,
                  all wallets firing at the same moment. */}
              {!moveChain && !ix && !starknet && !solana && cfg.key === "arc-mainnet" && (
                <Link prefetch={false} href={`/bundle?token=${d.address}`}
                  className="glass group flex items-center gap-3 p-4 transition hover:border-acc/40">
                  <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-acc/15 text-acc"><Layers size={17} /></span>
                  <span className="min-w-0 flex-1 leading-tight">
                    <span className="block font-display text-[15px] font-bold text-fg">Bundle {symbol}</span>
                    <span className="block truncate text-[11px] text-mut" title={`Buy or sell from up to 100 wallets at once${d.ours ? "" : ", routed via the best pool"}`}>Up to 100 wallets</span>
                  </span>
                  <span className="text-[12px] font-semibold text-acc group-hover:translate-x-0.5 transition">Open →</span>
                </Link>
              )}

              {starknet && <LaunchStagePanel token={d.address} />}
              {starknet && <DevPanel token={d.address} />}
              {starknet && V8 && <V8Dashboard token={d.address} />}

              {/* ── More: every other panel, one tap away, loaded only when opened ─────── */}
              <button type="button" onClick={() => setMore((v) => !v)} aria-expanded={more} aria-controls="terminal-more" data-terminal-more
                className="glass flex w-full items-center justify-between gap-2 px-4 py-3 text-left text-sm font-semibold transition hover:border-white/20">
                <span className="min-w-0" title={starknet ? "Holders, pool, comments, locks, fees, rewards" : d.pair ? "Pool and holders" : "Holders"}><Tr>More</Tr></span>
                <span aria-hidden className={clsx("shrink-0 text-[10px] text-mut transition-transform", more && "rotate-180")}>▾</span>
              </button>
              {more && (
                <div id="terminal-more" className="space-y-4">
                  <div className="glass flex items-baseline justify-between px-4 py-3 text-xs" data-more-supply><span className="text-mut">Supply</span><span className="num font-semibold">{supply ? fmtCompact(supply) : "-"}</span></div>
                  {starknet && <SnComments token={d.address} />}
                  {starknet && <LocksCard token={d.address} decimals={snTok?.decimals ?? d.info.decimals ?? 18} supply={d.info.totalSupply || 0} />}
                  {starknet && <CreatorFeesStarknet token={d.address} />}
                  {/* a Launchy-factory launch whose creator is connected ($STARKPAD): its creator fees, one signature */}
                  {starknet && <ClaimCreatorFees token={d.address} />}
                  {starknet && <LpLockCard token={d.address} />}
                  {starknet && <RewardsCard token={d.address} symbol={d.info.symbol || "TOKEN"} decimals={snTok?.decimals ?? d.info.decimals ?? 18} />}
                  {starknet && <ReceiversCard token={d.address} />}
                  {starknet && d.starknetLaunch && <LaunchCard token={d.address} l={d.starknetLaunch} onChange={() => q.refresh()} />}
                  {/* the launch's fee split as recorded (rewards launches); unknown reads "-" */}
                  {starknet && d.starknetLaunch?.version === 2 && <SplitShown split={d.starknetLaunch.split} className="glass p-3" />}
                  {/* STARKPad launch: the same market stats as its Discover card, and (creator only) the KYC application. */}
                  {starknet && d.starknetLaunch && (
                    <div className="glass p-4">
                      <div className="label">Market</div>
                      <TokenMarketStrip chain="starknet" address={d.address} kyc={d.starknetLaunch.kyc} stacked />
                    </div>
                  )}
                  {starknet && d.starknetLaunch && <KycApplyPanel chain="starknet" token={d.address} creator={d.starknetLaunch.creator} family="starknet" />}
                  {starknet && d.starknetLaunch && <GetListedPanel chain="starknet" token={d.address} creator={d.starknetLaunch.creator} family="starknet" />}
                  {d.pair && (
                    <div className="glass p-4 text-xs">
                      <div className="label mb-2">Pool</div>
                      <div className="space-y-1.5">
                        <div className="flex justify-between"><span className="text-mut">Pair</span><span className="num">{symbol}/{d.pair.quoteSymbol}</span></div>
                        <div className="flex justify-between"><span className="text-mut">DEX</span><span>{d.pair.dexId} {d.pair.label}</span></div>
                        {pairPool && (
                          <div className="flex justify-between">
                            <span className="text-mut">Address</span>
                            <button onClick={() => { navigator.clipboard?.writeText(pairPool); toast({ kind: "ok", text: "Pool address copied" }); }} className="num transition hover:text-acc">{shortAddr(pairPool)}</button>
                          </div>
                        )}
                        {d.pair.createdAt > 0 && (
                          <div className="flex justify-between"><span className="text-mut">Created</span><span className="num">{timeAgo(d.pair.createdAt) || new Date(d.pair.createdAt * 1000).toLocaleDateString()}</span></div>
                        )}
                        {d.pair.pairCount > 1 && !(starknet && d.pools?.length) && (
                          <div className="flex justify-between"><span className="text-mut">Other pools</span><span className="num" title="The deepest pool is shown">{d.pair.pairCount - 1}</span></div>
                        )}
                      </div>
                    </div>
                  )}
                  {starknet && !!d.pools?.length && <PoolsList pools={d.pools} symbol={symbol} />}

                  <div className="glass p-4 text-xs" id="holders">
                    <div className="mb-2 flex items-baseline justify-between">
                      <h2 className="label">Holders</h2>
                      <div className="num text-sm font-bold">{holders!.status === "ok" ? fmtCompact(holders!.count) : "-"}</div>
                    </div>
                    {holders!.status !== "ok" ? (
                      partial ? <div className="space-y-1.5" aria-busy="true" aria-label="Loading holders">{[0, 1, 2].map((i) => <div key={i} className="skeleton h-4 rounded" />)}</div>
                      : holders!.scanning ? <p className="hint animate-pulse" title="Reading every transfer since launch">Loading holders…</p>
                      : <p className="hint" title="The chain's holder index didn't answer: unknown, not zero">Unavailable</p>
                    ) : (
                      <>
                        {holders!.top10Known !== false && (() => {
                          // Starknet's list includes Ekubo's core (every pool's liquidity): 95% "held by
                          // the top 10" there is the pool, not a whale, so wallets are counted apart.
                          const pools = starknet ? holders!.top.filter((h) => feltHex(h.address) === feltHex(EKUBO.core)) : [];
                          const top10 = pools.length ? holders!.top.filter((h) => !pools.includes(h)).slice(0, 10).reduce((t, h) => t + h.pct, 0) : holders!.top10Pct;
                          return (
                            <div className="mb-2 flex justify-between">
                              {/* Blockscout's list excludes pools and burn; GeckoTerminal's distribution
                                  (no per-holder list) counts every address, so say which one this is. */}
                              <span className="text-mut" title={pools.length ? "Pools excluded" : holders!.top.length ? undefined : "Pools and burn included"}>Top 10</span>
                              <span className={clsx("num font-bold", holders!.top.length && top10 > 40 ? "text-warn" : "text-fg")}>{top10.toFixed(1)}%</span>
                            </div>
                          );
                        })()}
                        {!holders!.top.length && <p className="hint mb-2" title={holders!.count === 0 && holders!.transfers > 0 ? "The launch pool and the pad's own contracts hold the supply" : "The distribution isn't published for this chain"}>{holders!.count === 0 && holders!.transfers > 0 ? "No wallet holders yet" : "No holder list"}</p>}
                        <ul className="space-y-1">
                          {holders!.top.slice(0, 10).map((h, i) => (
                            <li key={h.address} className="flex items-center justify-between">
                              <span className="num text-mut">
                                {i + 1}.{" "}
                                {ex ? (
                                  <a href={ex.address(h.address)} target="_blank" rel="noreferrer" className="transition hover:text-acc">{shortAddr(h.address)}</a>
                                ) : shortAddr(h.address)}
                                {starknet && feltHex(h.address) === feltHex(EKUBO.core) && <span className="ml-1 rounded border border-line px-1 text-[10px]">Ekubo pools</span>}
                                {allocLabels[h.address.toLowerCase()] && <span className="ml-1 rounded border border-warn/40 px-1 text-[10px] text-warn">{allocLabels[h.address.toLowerCase()]}</span>}
                              </span>
                              <span className="num">{h.pct.toFixed(2)}%</span>
                            </li>
                          ))}
                        </ul>
                        {!!holders!.asOf && Date.now() / 1000 - holders!.asOf > 7 * 86400 && (
                          <p className="hint mt-2 text-warn" title="The source hasn't refreshed them since">As of {new Date(holders!.asOf * 1000).toLocaleDateString()}</p>
                        )}
                        {holders!.transfers > 0 && (
                          <p className="hint mt-2">{fmtCompact(holders!.transfers)} transfers</p>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )}

            </div>
          </div>
        </>
      )}
    </div>
  );
}
