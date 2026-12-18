"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useAccount } from "wagmi";
import { erc20Abi, formatUnits, isAddress, type Address } from "viem";
import { readContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import Link from "next/link";
import { useChain } from "@/components/ChainProvider";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { mirrorDeploymentFor } from "@/lib/mirrors";
import { fmtAmount, fmtWei, unitsToInput } from "@/lib/format";
import { useNetwork } from "@/lib/client/useNetwork";
import { exactTradeAmount } from "@/lib/client/walletWriteGuard";
import { swapRouterFor, cappedSwapRouterFor, quotesFor, SWAP_FEE_BPS, MAX_IMPACT_BPS } from "@/lib/chains";
import { quoteSwap, executeSwap, floorFrom, explainWriteError, pendingOnChain, repairArcRpc, probeDepth, ARC_SEND_RPC, SwapUnavailable, type SwapQuote, type SwapToken, type DepthPoint } from "@/lib/client/arcSwap";
import { TokenSelectModal, type PickerToken } from "@/components/swap/TokenSelectModal";
import { TradeSummary, type FeePart } from "@/components/TradeSummary";
import { Avatar } from "@/components/ui";
import { ArrowUpDown, CaretDown, Wrench } from "@/components/icons";
import clsx from "clsx";
import { ChainLogo } from "@/components/ChainLogo";
import { SwapNetworks, SWAP_CHAIN_KEYS } from "@/components/NetworkPicker";
import { visibleInterval } from "@/lib/client/visibleInterval";
import { findArcRoutes, type ArcRoute } from "@/lib/client/arcRoutes";
import { autoSlippage, quoteMoveBps } from "@/lib/autoSlippage";
import { mevRouteFor } from "@/lib/mevRoute";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import { closeExecuted, useConditions, isExecutable, EXECUTE_EVENT, type ExecuteRequest } from "@/lib/client/conditions";
import { SwapOrders, SwapTwap, orderTokenOf } from "@/components/swap/SwapOrders";

/** The tolerance the gear accepts: the old presets topped out at 5%, so a typed value does too. */
const MIN_SLIPPAGE_BPS = 1;
const MAX_SLIPPAGE_BPS = 500;
const clampSlippage = (b: number) => Math.min(MAX_SLIPPAGE_BPS, Math.max(MIN_SLIPPAGE_BPS, Math.round(b)));
/** Past this the trade is moving the pool more than it is trading with it. Uniswap warns at
 *  the same place, and for the same reason: the number is no longer a price, it is a loss.
 *  Tied to the contract's own cap so the warning and the refusal cannot disagree. */
const HIGH_IMPACT_BPS = MAX_IMPACT_BPS;
/** Amber before red: worth seeing, not worth stopping for. */
const WATCH_IMPACT_BPS = 100;

const trim = (s: string, max: number) => {
  const [i, f = ""] = s.split(".");
  if (!f) return i;
  const cut = f.slice(0, max).replace(/0+$/, "");
  return cut ? `${i}.${cut}` : i;
};
const fmt = (v: bigint, d: number, max = 6) => trim(formatUnits(v, d), max);
// A balance is never shown above what is held: the shared formatter rounds DOWN.
const pretty = (v: bigint, d: number) => fmtWei(v, d);

type FeedToken = { address: string; name: string; symbol: string; logo?: string };

/** Bind every balance result to the account, chain and token that requested it. */
function useSwapBalance(chainId: number, owner: Address | undefined, token: SwapToken | null, busy: boolean) {
  const tokenAddress = token?.address;
  const key = `${chainId}:${owner ?? ""}:${tokenAddress ?? ""}`.toLowerCase();
  const [result, setResult] = useState<{ key: string; balance: bigint | null } | null>(null);
  useEffect(() => {
    let cancelled = false;
    let loading = false;
    const read = async () => {
      if (!owner || !tokenAddress || loading) return;
      loading = true;
      try {
        const balance = await readContract(wagmiConfig, {
          chainId, address: tokenAddress, abi: erc20Abi, functionName: "balanceOf", args: [owner],
        });
        if (!cancelled) setResult({ key, balance: balance as bigint });
      } catch {
        if (!cancelled) setResult({ key, balance: null });
      } finally { loading = false; }
    };
    void read();
    const timer = visibleInterval(() => { void read(); }, 15_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [chainId, owner, tokenAddress, key, busy]);
  return result?.key === key ? result.balance : null;
}

export default function SwapPage() {
  const { chain, cfg, setChain } = useChain();
  // /swap is "Swap on Arc": a chain picked elsewhere on the site (Elysium has its own /swap/elysium) must not take it
  // over. Snap to the row's first chain and render nothing for that one frame (no other chain's tokens or quotes shown).
  const swapKeys = SWAP_CHAIN_KEYS ?? [];
  const swapOk = !swapKeys.length || swapKeys.includes(chain);
  useEffect(() => { if (!swapOk) setChain(swapKeys[0]); }, [swapOk, setChain, swapKeys]);
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const net = useNetwork(chain);

  const live = !!swapRouterFor(cfg);
  const cappedLive = !!cappedSwapRouterFor(cfg);
  const baseAddr = (cfg.contracts.weth ?? "") as Address;

  const [sell, setSell] = useState<SwapToken | null>(null);
  const [buy, setBuy] = useState<SwapToken | null>(null);
  const [amount, setAmount] = useState("");
  // null = Auto (the default): the tolerance is computed from the quote itself (lib/autoSlippage.ts); a number = the
  // user's own choice. Auto is the sandwich budget kept as tight as the trade can land with.
  const [slipManual, setSlipManual] = useState<number | null>(null);
  // how far the SAME quote moved between re-quotes (the pool's recent volatility), per input
  const lastOut = useRef<{ key: string; out: bigint } | null>(null);
  const [volBps, setVolBps] = useState(0);
  const [receivedQuote, setQuote] = useState<SwapQuote | null>(null);
  // Every other Arc venue (UniPad pads, v4 pools via UniRouter, UniPool + book, KyberSwap), quoted alongside the v3
  // pool; the page trades whichever pays more (lib/client/arcRoutes.ts). Keyed so a stale answer never prices a new input.
  const [alt, setAlt] = useState<{ key: string; routes: ArcRoute[] } | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const submission = useRef(false);
  const sellBal = useSwapBalance(cfg.chainId, address, sell, busy);
  const buyBal = useSwapBalance(cfg.chainId, address, buy, busy);
  // Which side's token picker is open lives OUTSIDE this page's state (PickerHost below): opening it used to re-render
  // this whole page (55 ms of a 136 ms tap on a 4x-CPU phone, 2026-11-11); now only the picker renders.
  useEffect(() => () => openPicker(null), []);
  const [showSettings, setShowSettings] = useState(false);
  // ON by default where the capped router exists. A protection that ships off protects
  // nobody, and the refusal is not a dead end: when a trade is over the cap the panel below
  // offers both the largest size that fits and a one-click way through without the cap, so
  // nothing is blocked - only made explicit. See the note on `capped` in executeSwap for why
  // the CONTRACT side is nonetheless opt-in rather than the configured default venue.
  const [capOn, setCapOn] = useState(true);
  const [depth, setDepth] = useState<{ curve: DepthPoint[]; maxIn: bigint | null; aboveCeiling: boolean; smallestTested: bigint } | null>(null);
  const [probing, setProbing] = useState(false);
  const [showDepth, setShowDepth] = useState(false);
  const settingsRef = useRef<HTMLDivElement>(null);
  // Swap | Orders: limit / stop / TP-SL / trailing on the pair in the box (server-watched, the user signs on trigger).
  const ordersOn = LIVE_ORDERS_ENABLED && !!cfg.mainnet;
  const [mode, setMode] = useState<"swap" | "orders" | "twap">("swap");
  // The fired order this swap is executing: a successful swap closes it (or advances its DCA round).
  const [pendingCond, setPendingCond] = useState<{ id: string; chain: string } | null>(null);
  const conds = useConditions(ordersOn && address ? address : undefined, 15000);
  const attention = (conds.data?.open || []).filter((o) => o.chain === cfg.key && isExecutable(o)).length;

  const resolveToken = useCallback(
    async (addr: string): Promise<SwapToken | null> => {
      if (!isAddress(addr)) return null;
      try {
        const [symbol, decimals] = await Promise.all([
          readContract(wagmiConfig, { chainId: cfg.chainId, address: addr as Address, abi: erc20Abi, functionName: "symbol" }),
          readContract(wagmiConfig, { chainId: cfg.chainId, address: addr as Address, abi: erc20Abi, functionName: "decimals" }),
        ]);
        return { address: addr as Address, symbol: String(symbol), decimals: Number(decimals) };
      } catch {
        return null;
      }
    },
    [cfg.chainId],
  );

  // Tokens launched here, for the picker. The base asset is prepended because it is the other
  // side of almost every pool on this chain and is never in the launch feed.
  const feed = usePoll<{ tokens: FeedToken[] }>(withBase(`/api/tokens?chain=${chain}&listed=1`), { every: 30000, persist: true });
  // Uni stocks in the picker (own tab + section), priced from the desk's home-chain quotes (USD per share)
  const stocks = useMemo(() => mirrorDeploymentFor(cfg.chainId)?.stocks ?? [], [cfg.chainId]);
  const stockPrices = usePoll<{ prices: Record<string, number> }>(stocks.length ? withBase("/api/mirror/prices") : null, { every: 60_000, persist: true });
  const [resolvedBase, setResolvedBase] = useState<{ chainId: number; token: SwapToken | null } | null>(null);
  const baseTok = resolvedBase?.chainId === cfg.chainId && resolvedBase.token?.address.toLowerCase() === baseAddr.toLowerCase()
    ? resolvedBase.token : null;
  useEffect(() => {
    let dead = false;
    resolveToken(baseAddr).then((token) => { if (!dead) setResolvedBase({ chainId: cfg.chainId, token }); });
    return () => { dead = true; };
  }, [baseAddr, resolveToken, cfg.chainId]);

  const pickerTokens: PickerToken[] = useMemo(() => {
    const out: PickerToken[] = [];
    const seen = new Set<string>();
    const add = (t: PickerToken) => {
      const k = t.address.toLowerCase();
      if (seen.has(k)) return;
      seen.add(k);
      out.push(t);
    };
    if (baseTok) add({ ...baseTok, name: cfg.baseSymbol });

    // THE CHAIN'S PAIRING ASSETS BELONG IN THE SWAP PICKER TOO.
    //
    // They were missing, and on Robinhood Chain that emptied the page of its whole point:
    // ~90 tokenized equities are configured as pairing assets there, every one of them has
    // live v3 pools, and searching "NVDA" in this picker returned "No token matches that".
    // A user could only reach them by pasting a contract address they had to find elsewhere.
    //
    // They come BEFORE the launch feed deliberately: they are the deepest, most recognisable
    // things on the chain, and on a 96-entry list what surfaces first is what gets traded.
    // `decimals` is carried from the config rather than assumed - Arc's USDC is 6 and cirBTC
    // is 8, and a default of 18 misprices the field by orders of magnitude.
    for (const s of stocks) {
      const px = stockPrices.data?.prices?.[s.symbol];
      add({ address: s.token as Address, symbol: s.mirrorSymbol, decimals: s.decimals, name: s.mirrorName, logo: s.icon ?? undefined, group: "stock", price: px ? `$${px.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : undefined });
    }
    for (const q of quotesFor(cfg)) {
      if (!isAddress(q.address)) continue;
      add({ address: q.address as Address, symbol: q.symbol, decimals: q.decimals, name: q.symbol });
    }

    for (const t of feed.data?.tokens ?? []) {
      if (!isAddress(t.address)) continue;
      add({ address: t.address as Address, symbol: t.symbol, decimals: 18, name: t.name, logo: t.logo });
    }
    return out;
  }, [feed.data, baseTok, cfg, stocks, stockPrices.data]);

  // Reset the pair on a chain change: the previous chain's tokens are meaningless here, and
  // resolving them against the new chain shows a symbol for something that may not exist.
  useEffect(() => { setSell(null); setBuy(null); setAmount(""); setQuote(null); setErr(""); }, [chain]);
  useEffect(() => { if (!sell && baseTok) setSell(baseTok); }, [baseTok, sell]);
  useEffect(() => { setMode("swap"); setPendingCond(null); }, [chain]);

  // What an order's USD side trades against: USDC where the chain has one (order amounts on a buy are USDC), else the base.
  const usdcTok: SwapToken | null = useMemo(() => {
    // Arc's order amounts are USDC; every other chain's are its native coin (the swap's base asset).
    const q = cfg.nativeSymbol === "USDC" ? quotesFor(cfg).find((x) => /^usdc$/i.test(x.symbol) && isAddress(x.address)) : undefined;
    return q ? { address: q.address as Address, symbol: q.symbol, decimals: q.decimals } : baseTok;
  }, [cfg, baseTok]);
  const isQuote = useCallback((a: string) => {
    const k = a.toLowerCase();
    return k === baseAddr.toLowerCase() || quotesFor(cfg).some((q) => q.address.toLowerCase() === k && /^(usd|weth|eth|wbnb|bnb|wmon|mon)/i.test(q.symbol));
  }, [cfg, baseAddr]);

  // A fired order (its alert, the ticket's Sign, or one placed already past its trigger): back to Swap, pair and amount
  // filled in, one tap to sign. Non-custodial: nothing trades until the user signs.
  useEffect(() => {
    if (!ordersOn) return;
    const on = async (e: Event) => {
      const d = (e as CustomEvent<ExecuteRequest>).detail;
      if (!d || d.chain !== cfg.key || !usdcTok) return;
      const known = [sell, buy].find((t) => t?.address.toLowerCase() === d.token.toLowerCase()) ?? null;
      const tok = known ?? (await resolveToken(d.token));
      if (!tok) return;
      if (d.side === "sell") { setSell(tok); setBuy(usdcTok); } else { setSell(usdcTok); setBuy(tok); }
      setAmount(d.amount);
      setQuote(null);
      setPendingCond({ id: d.id, chain: d.chain });
      setMode("swap");
    };
    window.addEventListener(EXECUTE_EVENT, on);
    return () => window.removeEventListener(EXECUTE_EVENT, on);
  }, [ordersOn, cfg.key, usdcTok, sell, buy, resolveToken]);
  // A filled order closes; a TWAP slice is recorded by its hash (the server reads the receipt first).
  const closeCond = (hash?: string) => {
    if (pendingCond && address) void closeExecuted(address, pendingCond.chain, pendingCond.id, hash).catch(() => {});
    setPendingCond(null);
  };

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (settingsRef.current && !settingsRef.current.contains(e.target as Node)) setShowSettings(false);
    };
    if (showSettings) document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [showSettings]);

  const { amountIn, amountError } = useMemo(() => {
    const empty = { amountIn: 0n, amountError: "" };
    if (!sell || !amount || amount === ".") return empty;
    const normalized = amount.replace(/^\./, "0.").replace(/\.$/, "").replace(/^0+(?=\d)/, "");
    if (/^0(?:\.0*)?$/.test(normalized)) return empty;
    try { return { amountIn: exactTradeAmount(normalized, sell.decimals), amountError: "" }; }
    catch (error) { return { amountIn: 0n, amountError: error instanceof Error ? error.message : "Invalid amount." }; }
  }, [amount, sell]);

  // Invalidate synchronously, not only after the debounce effect. A previous quote
  // must never price a different amount, token pair or network for even one render.
  const quote = receivedQuote && receivedQuote.chainId === cfg.chainId
    && receivedQuote.tokenIn.toLowerCase() === sell?.address.toLowerCase()
    && receivedQuote.tokenOut.toLowerCase() === buy?.address.toLowerCase()
    && receivedQuote.amountIn === amountIn ? receivedQuote : null;

  // INDICATIVE only (never minOut, never "Max"): the last real quote for this same pair and network, scaled to the
  // amount now typed, so the Buy box shows a number at once instead of "…" while the quoter answers.
  const indicative = !quote && receivedQuote && buy && sell && amountIn > 0n && receivedQuote.chainId === cfg.chainId
    && receivedQuote.tokenIn.toLowerCase() === sell.address.toLowerCase() && receivedQuote.tokenOut.toLowerCase() === buy.address.toLowerCase()
    && receivedQuote.amountIn > 0n ? (receivedQuote.amountOut * amountIn) / receivedQuote.amountIn : null;

  const altKey = sell && buy ? `${cfg.chainId}|${sell.address}|${buy.address}|${amountIn}`.toLowerCase() : "";
  const refresh = useCallback(() => {
    if (!live || !sell || !buy || amountIn <= 0n) { setQuote(null); setErr(""); setQuoting(false); return () => {}; }
    let dead = false;
    setQuoting(true);
    const key = `${cfg.chainId}|${sell.address}|${buy.address}|${amountIn}`.toLowerCase();
    // Quoted against the router this swap will use: its fee is read from chain (routerFeeBps). On Arc every other venue is
    // asked at the same time, so a token with no v3 pool still finds its route - "No route" only when NOTHING can fill.
    Promise.allSettled([
      quoteSwap(chain, sell.address, buy.address, amountIn, { capped: capOn && cappedLive }),
      // each venue's answer shows as it lands (best so far); "No route" still waits for every venue
      cfg.key === "arc-mainnet" ? findArcRoutes(sell.address, buy.address, amountIn, sell.decimals, { in: sell.symbol, out: buy.symbol }, (so) => { if (!dead) setAlt({ key, routes: so }); }) : Promise.resolve([] as ArcRoute[]),
    ]).then(([v3, others]) => {
      if (dead) return;
      const routes = others.status === "fulfilled" ? others.value : [];
      setAlt({ key, routes });
      if (v3.status === "fulfilled") { setQuote(v3.value); setErr(""); return; }
      setQuote(null);
      const e = v3.reason;
      // a venue that said WHY it can't (e.g. "Instant UniTSLA buys start at 5 USDC.") beats a generic "no pool"
      const note = others.status === "fulfilled" ? (others.value as { notes?: string[] }).notes?.[0] : undefined;
      setErr(routes.length ? "" : note ?? (e instanceof SwapUnavailable ? `${e.message} No other Arc venue can fill it either.` : "Could not price this trade."));
    }).finally(() => { if (!dead) setQuoting(false); });
    return () => { dead = true; };
  }, [chain, cfg.chainId, cfg.key, sell, buy, amountIn, live, capOn, cappedLive]);

  // Debounced: typing an amount should not fire a request per keystroke.
  useEffect(() => {
    // The last real quote is kept (not cleared) so `indicative` can scale it; the `quote` gate above still refuses
    // to let it price a different amount.
    setErr("");
    setQuoting(false);
    if (busy) return;
    let cancel = () => {};
    const t = setTimeout(() => { cancel = refresh(); }, 150);
    const interval = setInterval(() => { cancel(); cancel = refresh(); }, 20_000);
    return () => { clearTimeout(t); clearInterval(interval); cancel(); };
  }, [refresh, busy]);

  // The best route elsewhere, used when it beats the v3 pool (or the pair has no v3 pool at all).
  const bestAlt = alt && alt.key === altKey ? alt.routes[0] ?? null : null;
  const useAlt = !!bestAlt && (!quote || bestAlt.amountOut > quote.amountOut);
  const shownOut = useAlt ? bestAlt!.amountOut : quote?.amountOut ?? null;
  useEffect(() => {
    if (shownOut === null || !altKey) return;
    const prev = lastOut.current;
    if (prev && prev.key === altKey && prev.out !== shownOut) setVolBps(quoteMoveBps(prev.out, shownOut));
    else if (!prev || prev.key !== altKey) setVolBps(0);
    lastOut.current = { key: altKey, out: shownOut };
  }, [shownOut, altKey]);
  // every route's amountOut is already NET of the output token's transfer tax (lib/client/arcRoutes.ts, quoteSwap)
  const auto = autoSlippage({
    impactBps: useAlt ? null : quote?.impactBps ?? null,
    volatilityBps: volBps,
    taxBps: useAlt ? bestAlt!.taxBps : Number(quote?.taxBps ?? 0n),
    taxInQuote: true,
  });
  const slipBps = slipManual ?? auto.bps;
  // what the chain lets a bot see before the trade lands (never claims protection it can't see)
  const mev = mevRouteFor(cfg.chainId);
  const minOut = useAlt && buy ? floorFrom(bestAlt!.amountOut, slipBps) : quote && buy ? floorFrom(quote.amountOut, slipBps) : 0n;

  // The real thing, computed the way CappedSwapRouter computes it: the pool's own pre-trade
  // price against what actually lands.
  //
  // What was here before was NOT price impact. It compared the winning tier's output against
  // another TIER's output - a cross-tier spread - and returned null whenever a pair trades on
  // only one tier, which is the normal case on Arc. A trade could move a pool 40% and that
  // number would still read 0.00%, under the label "impact".
  const impactBps = quote?.impactBps ?? null;
  const overCap = !useAlt && capOn && impactBps !== null && impactBps > MAX_IMPACT_BPS;

  // Only ask for the depth ladder when the answer is going to be used - it is 2 multicalls of
  // quoter simulations, far heavier than a quote, and pointless for a trade that already fits.
  useEffect(() => {
    if (!overCap || !quote || !sell || !buy || quote.spotX96 === null) { setDepth(null); setProbing(false); return; }
    let dead = false;
    setProbing(true);
    probeDepth(chain, {
      tokenIn: sell.address, tokenOut: buy.address, poolFee: quote.poolFee,
      decimalsIn: sell.decimals, spotX96: quote.spotX96, taxBps: quote.taxBps, feeBps: quote.feeBps,
    })
      .then((d) => { if (!dead) setDepth(d); })
      .catch(() => { if (!dead) setDepth(null); })
      .finally(() => { if (!dead) setProbing(false); });
    return () => { dead = true; };
  }, [overCap, quote, sell, buy, chain]);

  const flip = () => {
    setSell(buy); setBuy(sell);
    setAmount(quote && buy ? fmt(quote.amountOut, buy.decimals) : "");
    setQuote(null);
  };

  const doAltSwap = async () => {
    if (submission.current || busy || !bestAlt || !sell || !buy || !address) return;
    submission.current = true;
    setBusy(true);
    try {
      const altHash = await bestAlt.run(minOut, slipBps);
      toast({ kind: "ok", text: `Swapped ${sell.symbol} for ${buy.symbol} via ${bestAlt.label}` });
      closeCond(altHash);
      setAmount(""); setQuote(null); setAlt(null);
    } catch (e: any) {
      // Every route eth_calls itself at this floor before it is signed: a price that moved past the tolerance is
      // refused there. Say so and re-quote; NEVER widen the slippage on the user's behalf.
      const moved = /would fail on chain|slippage|price moved|too little received|minOut|insufficient output/i.test(String(e?.message ?? e));
      toast({ kind: "err", text: moved ? `The price moved past your ${slipManual === null ? auto.label : `${(slipBps / 100).toFixed(2)}%`} slippage, so nothing was sent. Getting a fresh quote.` : explainWriteError(e, chain) });
      if (moved) { setAlt(null); refresh(); }
    } finally {
      submission.current = false;
      setBusy(false);
    }
  };

  const doSwap = async () => {
    if (submission.current || busy || !quote || !sell || !buy || !address) return;
    submission.current = true;
    setBusy(true);
    try {
      const { amountOut, hash: swapHash } = await executeSwap(chain, {
        tokenIn: sell.address, tokenOut: buy.address, poolFee: quote.poolFee,
        amountIn, minAmountOut: minOut, owner: address, capped: capOn && cappedLive, quote,
      });
      toast({ kind: "ok", text: `Swapped for ${pretty(amountOut, buy.decimals)} ${buy.symbol}` });
      closeCond(swapHash);
      setAmount(""); setQuote(null);
    } catch (e: any) {
      let text = explainWriteError(e, chain);
      // A nonce read is diagnostic only. It cannot prove that nothing was broadcast
      // or spent, and must never silently change the user's wallet configuration.
      if (/would not broadcast/.test(text) && address) {
        const p = await pendingOnChain(chain, address);
        if (p && p.stuck === 0) {
          text = `The RPC checked does not currently report a pending nonce. Check your wallet activity and the explorer before retrying; this does not prove the transaction was never submitted.${cfg.key === "arc-mainnet" ? " You can use the RPC repair button if your wallet keeps failing." : ""}`;
        } else if (p && p.stuck > 0) {
          text = `You really do have ${p.stuck} pending transaction(s) on chain. Speed up or cancel the oldest in your wallet, then retry.`;
        }
      }
      toast({ kind: "err", text });
    } finally {
      submission.current = false;
      setBusy(false);
    }
  };

  const insufficient = sellBal !== null && amountIn > sellBal;
  const rate = shownOut !== null && sell && buy && amountIn > 0n
    ? `1 ${sell.symbol} = ${fmtAmount(Number(formatUnits(shownOut, buy.decimals)) / Number(formatUnits(amountIn, sell.decimals)), buy.symbol)}`
    : "";

  // Every fee this trade pays, from the quote's own numbers: the router's fee (read from chain
  // by quoteSwap, the same bps executeSwap re-checks before signing), the winning pool's tier
  // (charged on what reaches the pool), and the output token's transfer tax.
  const feeParts: FeePart[] | null = useAlt && sell && buy ? [
    { label: "Platform fee", bps: bestAlt!.feeBps },
    ...(bestAlt!.extraFees ?? []),
    ...(bestAlt!.taxBps > 0 ? [{ label: `${buy.symbol} transfer tax`, bps: bestAlt!.taxBps }] : []),
  ] : quote && sell && buy ? [
    { label: "Platform fee", bps: quote.feeBps ?? SWAP_FEE_BPS, amount: `${pretty(quote.platformFee, sell.decimals)} ${sell.symbol}` },
    { label: "Pool fee", bps: quote.poolFee / 100 },
    ...(quote.taxBps > 0n
      ? [{ label: `${buy.symbol} transfer tax`, bps: Number(quote.taxBps), amount: `${pretty(quote.poolOut - quote.amountOut, buy.decimals)} ${buy.symbol}` }]
      : []),
  ] : null;

  // One button, one clear next action. Order matters: a wrong network must be fixed before
  // anything else is even worth saying, and it must be said BEFORE a signature is requested.
  const action = (() => {
    if (busy) return { label: "Confirming transaction…", disabled: true, onClick: undefined };
    if (!live) return { label: `Swap is not live on ${cfg.label}`, disabled: true, onClick: undefined };
    if (!isConnected) return { label: "Connect wallet", disabled: true, onClick: undefined };
    if (net.wrong) return { label: net.switching ? "Check your wallet…" : `Switch to ${net.targetLabel}`, disabled: net.switching, onClick: net.switchNow, accent: true };
    if (!sell || !buy) return { label: "Select a token", disabled: true, onClick: undefined };
    if (amountError) return { label: "Check amount precision", disabled: true, onClick: undefined };
    if (amountIn <= 0n) return { label: "Enter an amount", disabled: true, onClick: undefined };
    if (insufficient) return { label: `Not enough ${sell.symbol}`, disabled: true, onClick: undefined };
    if (quoting) return { label: "Finding best price…", disabled: true, onClick: undefined };
    if (useAlt) return { label: `Swap via ${bestAlt!.label}`, disabled: false, onClick: doAltSwap };
    if (err) return { label: "No route", disabled: true, onClick: undefined };
    if (!quote) return { label: "Waiting for quote…", disabled: true, onClick: undefined };
    // Disabled rather than left clickable: the router would revert, and a revert the UI could
    // see coming is a wasted signature request, not information.
    if (overCap) return { label: `Over the ${MAX_IMPACT_BPS / 100}% cap`, disabled: true, onClick: undefined };
    return { label: "Swap", disabled: false, onClick: doSwap };
  })();

  if (!swapOk) return <div className="mx-auto min-h-[60vh] w-full max-w-[480px]" aria-busy="true" />;
  return (
    <div className="mx-auto w-full max-w-[480px]">
      {/* The network is picked HERE, by logo: Swap needs no global chain set first. */}
      <SwapNetworks />
      <div className="mb-3 flex items-end justify-between">
        <h1 className="font-display text-2xl font-semibold tracking-tight text-white">Swap</h1>
        {cappedLive && (
        <div className="relative" ref={settingsRef}>
          <button
            type="button"
            onClick={() => setShowSettings((v) => !v)}
            aria-expanded={showSettings}
            aria-label="Swap settings"
            className="grid h-9 w-9 place-items-center rounded-xl border border-white/[0.08] text-mut transition hover:border-white/20 hover:text-white"
          >
            <Wrench size={15} />
          </button>
          {showSettings && (
            <div className="absolute right-0 top-11 z-30 w-[260px] rounded-2xl border border-white/[0.09] bg-[rgb(var(--surface-strong-rgb))] p-4 shadow-2xl">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={capOn}
                    onClick={() => setCapOn((v) => !v)}
                    className="flex w-full items-center justify-between gap-3 text-left"
                  >
                    <span className="label !mb-0">Cap price impact at {MAX_IMPACT_BPS / 100}%</span>
                    <span
                      className={clsx(
                        "relative h-[18px] w-[32px] shrink-0 rounded-full transition",
                        capOn ? "bg-up/70" : "bg-white/15",
                      )}
                    >
                      <span
                        className={clsx(
                          "absolute top-[2px] h-[14px] w-[14px] rounded-full bg-white transition-all",
                          capOn ? "left-[16px]" : "left-[2px]",
                        )}
                      />
                    </span>
                  </button>
            </div>
          )}
        </div>
        )}
      </div>

      {!live && (cfg.kind === "move" ? (
        // Sui/Aptos tokens trade against their own bonding curve or locked pool, on the token's page.
        <div className="glass mb-3 border-acc/30 p-3.5 text-[12px] text-mut">
          On {cfg.label}, every token trades on its own page, against its bonding curve or its locked pool.{" "}
          <Link href="/" className="font-semibold text-acc hover:underline">Pick a token on Discover</Link>.
        </div>
      ) : (
        <div className="glass mb-3 border-warn/40 p-3.5 text-[12px] text-warn">
          The swap router is not deployed on {cfg.label}. Trading is disabled here.
        </div>
      ))}
      {net.wrong && (
        <div className="glass mb-3 flex items-center justify-between gap-3 border-warn/40 p-3.5">
          <span className="text-[12px] text-warn">
            Your wallet is on another network. {cfg.label} is chain {net.targetChainId}.
          </span>
          <button type="button" onClick={net.switchNow} disabled={net.switching} className="btn-ghost shrink-0 !px-3 !py-1.5 !text-[11px]">
            {net.switching ? "Switching…" : "Switch"}
          </button>
        </div>
      )}
      {net.error && <p className="mb-3 text-[12px] text-warn">{net.error}</p>}

      {/* Always reachable, not only after a failure. A wallet pointed at a non-broadcasting
          endpoint fails EVERY write - launches and trades too - and someone who has hit it
          once should be able to fix it without reproducing it. */}
      {live && isConnected && cfg.key === "arc-mainnet" && (
        <button
          type="button"
          onClick={async () => {
            const ok = await repairArcRpc(chain);
            toast(ok
              ? { kind: "ok", text: `Asked your wallet to use ${ARC_SEND_RPC} for ${cfg.label}. Approve it if prompted.` }
              : { kind: "info", text: `The wallet did not accept the update. Check its network settings; the suggested ${cfg.label} RPC is ${ARC_SEND_RPC}.` });
          }}
          className="mb-3 w-full rounded-xl border border-white/[0.08] px-3 py-2 text-[11px] text-mut transition hover:border-white/20 hover:text-white"
        >
          Transactions failing? Repair this network&rsquo;s RPC in your wallet
        </button>
      )}

      {ordersOn && (
        <div className="mb-3 flex rounded-xl border border-white/[0.06] bg-black/25 p-1 text-[13px]" role="group" aria-label="Swap or order">
          {(["swap", "orders", "twap"] as const).map((m) => (
            <button key={m} type="button" aria-pressed={mode === m} onClick={() => setMode(m)}
              className={clsx("relative min-h-[34px] flex-1 rounded-lg py-1.5 font-semibold transition", mode === m ? "bg-white/[0.08] text-white" : "text-mut hover:text-white")}>
              {m === "swap" ? "Swap" : m === "orders" ? "Limit · Stop · TP/SL" : "TWAP"}
              {m === "orders" && attention > 0 && <span className="absolute right-1.5 top-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-acc px-1 text-[10px] font-bold text-ink" aria-label={`${attention} need action`}>{attention}</span>}
            </button>
          ))}
        </div>
      )}
      {pendingCond && mode === "swap" && (
        <div className="glass mb-3 flex items-center justify-between gap-3 border-acc/40 p-3 text-[12px]">
          <span className="text-white">Your order hit. Review and tap Swap to fill it.</span>
          <button type="button" onClick={() => setPendingCond(null)} className="shrink-0 text-mut hover:text-white">Dismiss</button>
        </div>
      )}

      {mode === "twap" && ordersOn ? (
        <SwapTwap chain={cfg.key} sell={sell} buy={buy} isQuote={isQuote} onPickToken={() => openPicker(orderTokenOf(sell, buy, isQuote)?.side === "sell" ? "sell" : "buy")} />
      ) : mode === "orders" && ordersOn ? (
        <SwapOrders chain={cfg.key} sell={sell} buy={buy} isQuote={isQuote} onPickToken={() => openPicker(orderTokenOf(sell, buy, isQuote)?.side === "sell" ? "sell" : "buy")} />
      ) : (<>
      {/* SELL */}
      <div className="glass relative rounded-[22px] p-2">
        <Panel
          label="Sell"
          token={sell}
          onPick={() => openPicker("sell")}
          balance={sellBal}
          onPart={(pct) => sell && sellBal !== null && setAmount(unitsToInput((sellBal * pct) / 100n, sell.decimals))}
        >
          <input
            className="min-h-11 w-full bg-transparent font-mono text-[30px] font-medium leading-none text-white outline-none placeholder:text-white/20"
            inputMode="decimal"
            data-early={"swap-amount" /* typed before hydration: kept (lib/client/earlyInput.ts) */}
            aria-label="Amount to sell"
            aria-invalid={!!amountError}
            aria-describedby={amountError ? "swap-amount-error" : undefined}
            maxLength={336}
            disabled={busy}
            placeholder="0"
            value={amount}
            onChange={(e) => { const v = e.target.value; if (/^\d*\.?\d*$/.test(v)) setAmount(v); }}
          />
        </Panel>

        <div className="relative z-10 -my-3 flex justify-center">
          <button
            type="button"
            onClick={flip}
            aria-label="Switch direction"
            className="group grid h-11 w-11 place-items-center rounded-2xl border-4 border-[rgb(var(--surface-rgb))] bg-[rgb(var(--surface-strong-rgb))] text-white shadow-lg transition hover:text-acc active:scale-95"
          >
            <ArrowUpDown size={16} className="transition-transform duration-300 group-hover:rotate-180" />
          </button>
        </div>

        {/* BUY */}
        <Panel label="Buy" token={buy} onPick={() => openPicker("buy")} balance={buyBal}>
          <div className="font-mono text-[30px] font-medium leading-none">
            {shownOut !== null && buy ? (
              <span className="text-white">{pretty(shownOut, buy.decimals)}</span>
            ) : indicative !== null && buy ? (
              <span className="text-white/60" title="Estimated from the last quote; updating">≈ {pretty(indicative, buy.decimals)}</span>
            ) : quoting ? (
              <span className="text-white/25">…</span>
            ) : quote && buy ? (
              <span className="text-white">{pretty(quote.amountOut, buy.decimals)}</span>
            ) : (
              <span className="text-white/20">0</span>
            )}
          </div>
        </Panel>
      </div>

      {amountError && <p id="swap-amount-error" role="alert" className="mt-3 px-1 text-[12px] text-warn">{amountError}</p>}

      <TradeSummary
        receive={shownOut !== null && buy ? `${pretty(shownOut, buy.decimals)} ${buy.symbol}` : null}
        via={useAlt ? `${bestAlt!.label} · ${bestAlt!.detail}` : undefined}
        loading={quoting}
        fees={feeParts}
        minReceived={shownOut !== null && buy ? `${pretty(minOut, buy.decimals)} ${buy.symbol}` : null}
        details={useAlt ? [
          { label: "Route", value: `${bestAlt!.label} · ${bestAlt!.detail}` },
          ...(quote ? [{ label: "Uniswap v3 would give", value: `${pretty(quote.amountOut, buy!.decimals)} ${buy!.symbol}` }] : []),
          ...(rate ? [{ label: "Rate", value: rate }] : []),
          { label: "MEV", value: mev.label },
        ] : quote ? [
          // An impact we could not compute must never render as a calm one.
          { label: "Price impact", value: impactBps === null ? "Unread" : `${(impactBps / 100).toFixed(2)}%`, warn: impactBps === null || impactBps >= WATCH_IMPACT_BPS },
          ...(rate ? [{ label: "Rate", value: rate }] : []),
          { label: "MEV", value: mev.label },
        ] : []}
        slippage={{ bps: slipBps, onChange: (b) => setSlipManual(clampSlippage(b)), auto: { active: slipManual === null, label: auto.label, reason: auto.reason, onAuto: () => setSlipManual(null) } }}
        error={err || null}
      >
        {/* The one detail that never hides behind the (i): an impact worth reading. Over the cap,
            the panel below says it instead. */}
        {quote && !useAlt && !overCap && (impactBps === null || impactBps >= WATCH_IMPACT_BPS) && (
          <p role="alert" className={clsx("text-[12px] font-semibold", impactBps !== null && impactBps >= HIGH_IMPACT_BPS ? "text-danger" : "text-warn")}>
            {impactBps === null ? "Price impact could not be read." : `${impactBps >= HIGH_IMPACT_BPS ? "High price impact" : "Price impact"}: ${(impactBps / 100).toFixed(2)}%`}
          </p>
        )}
      </TradeSummary>

      {overCap && sell && buy && (
        <div className="mt-3 rounded-2xl border border-danger/35 bg-danger/[0.06] p-4">
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-[12px] font-semibold text-danger">Too big for this pool</span>
            <span className="font-mono text-[12px] text-danger">
              {impactBps === null ? "?" : (impactBps / 100).toFixed(2)}% impact
            </span>
          </div>
          <ImpactBar bps={impactBps} cap={MAX_IMPACT_BPS} />
          <p className="mt-2.5 text-[11px] leading-relaxed text-mut">
            This would move the price {impactBps === null ? "past" : `${(impactBps / 100).toFixed(2)}%, past`} the{" "}
            {MAX_IMPACT_BPS / 100}% cap, so the router would refuse it. Nothing has been sent.
          </p>

          {probing && <p className="mt-3 text-[11px] text-mut">Measuring how much this pool can take…</p>}

          {!probing && depth && depth.maxIn !== null && (
            <button
              type="button"
              onClick={() => setAmount(fmt(depth.maxIn as bigint, sell.decimals))}
              className="mt-3 flex w-full items-center justify-between gap-3 rounded-xl border border-white/[0.09] px-3 py-2.5 text-left transition hover:border-white/25"
            >
              <span className="text-[11px] text-mut">Largest that fits right now</span>
              <span className="font-mono text-[12px] font-semibold text-white">
                {pretty(depth.maxIn, sell.decimals)} {sell.symbol}
              </span>
            </button>
          )}
          {!probing && depth && depth.maxIn === null && (
            <p className="mt-3 text-[11px] leading-relaxed text-warn">
              Nothing from {pretty(depth.smallestTested, sell.decimals)} {sell.symbol} upward fits. This pool is too thin for this size.
            </p>
          )}

          {!probing && depth && depth.curve.some((c) => c.impactBps !== null) && (
            <>
              <button
                type="button"
                onClick={() => setShowDepth((v) => !v)}
                aria-expanded={showDepth}
                className="mt-3 flex items-center gap-1.5 text-[11px] text-mut hover:text-white"
              >
                depth <CaretDown size={11} className={clsx("transition", showDepth && "rotate-180")} />
              </button>
              {showDepth && (
                <>
                  <table className="mt-2 w-full text-[11px]">
                    <tbody>
                      {depth.curve
                        .filter((c) => c.impactBps !== null || !c.fits)
                        .slice(0, 9)
                        .map((c) => (
                          <tr key={String(c.amountIn)} className="border-t border-white/[0.05]">
                            <td className="py-1.5 font-mono tabular-nums text-mut">
                              {pretty(c.amountIn, sell.decimals)} {sell.symbol}
                            </td>
                            <td
                              className={clsx(
                                "py-1.5 text-right font-mono tabular-nums",
                                c.fits ? "text-up" : "text-danger",
                              )}
                            >
                              {c.impactBps === null ? "no fill" : `${(c.impactBps / 100).toFixed(2)}%`}
                            </td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </>
              )}
            </>
          )}

          <button
            type="button"
            onClick={() => setCapOn(false)}
            className="mt-3 w-full rounded-xl border border-white/[0.09] px-3 py-2.5 text-[11px] text-mut transition hover:border-warn/40 hover:text-warn"
          >
            Trade anyway, without the cap
          </button>
        </div>
      )}

      {!isConnected && live ? <div className="mt-3"><ConnectWallet fullWidth /></div> : <button
        type="button"
        disabled={action.disabled}
        onClick={action.onClick}
        className={clsx("btn-primary btn-lg mt-3 w-full", action.accent && "!bg-warn/20 !text-warn")}
      >
        {action.label}
      </button>}
      </>)}

      <PickerHost
        onPick={(picking, t) => {
          const pickedSell = picking === "sell";
          const other = pickedSell ? buy : sell;
          // Picking the token already on the other side swaps them rather than creating an
          // impossible pair the router would just reject.
          if (other && other.address.toLowerCase() === t.address.toLowerCase()) { flip(); return; }
          const picked: SwapToken = { address: t.address, symbol: t.symbol, decimals: t.decimals, logo: t.logo };
          if (pickedSell) setSell(picked); else setBuy(picked);
          setQuote(null);
        }}
        tokens={pickerTokens}
        chainId={cfg.chainId}
        owner={address}
        exclude={undefined}
        resolveUnknown={resolveToken}
      />
    </div>
  );
}

// The open token picker's side, outside SwapPage's state (see SwapPage): a tiny store read by PickerHost only.
type PickSide = null | "sell" | "buy";
let pickSide: PickSide = null;
const pickSubs = new Set<() => void>();
function openPicker(side: PickSide) { if (pickSide === side) return; pickSide = side; pickSubs.forEach((f) => f()); }
const subscribePick = (f: () => void) => { pickSubs.add(f); return () => { pickSubs.delete(f); }; };

function PickerHost({ onPick, ...rest }: Omit<React.ComponentProps<typeof TokenSelectModal>, "open" | "onClose" | "onPick"> & { onPick: (side: "sell" | "buy", t: PickerToken) => void }) {
  const side = useSyncExternalStore(subscribePick, () => pickSide, () => null);
  return <TokenSelectModal {...rest} open={side !== null} onClose={() => openPicker(null)} onPick={(t) => { if (side) onPick(side, t); }} />;
}

function Panel({
  label, token, onPick, balance, onPart, children,
}: {
  label: string;
  token: SwapToken | null;
  onPick: () => void;
  balance: bigint | null;
  /** Quick amounts: a share of the balance, 100n = all of it (exact, no rounding). */
  onPart?: (pct: bigint) => void;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-2xl border border-white/[0.07] bg-white/[0.02] p-4 transition-[border-color,box-shadow] focus-within:border-acc/40 focus-within:shadow-[0_0_0_3px_rgb(var(--ui-rgb)/0.08)] hover:border-white/[0.12]">
      <div className="mb-2 text-[13px] font-medium text-mut">{label}</div>
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">{children}</div>
        <button
          type="button"
          onClick={onPick}
          data-early-click={`swap-pick-${label.toLowerCase()}` /* a tap before hydration opens the picker after it (lib/client/earlyInput.ts) */}
          className={clsx(
            "flex min-h-[40px] shrink-0 items-center gap-2 rounded-full border py-1.5 pl-1.5 pr-3 text-[14px] font-bold transition",
            token ? "border-white/[0.09] bg-white/[0.05] text-white hover:bg-white/[0.08]" : "border-acc/50 bg-acc/15 pl-3 text-acc hover:bg-acc/25",
          )}
        >
          {token && <Avatar address={token.address} symbol={token.symbol} size={22} logo={token.logo} />}
          {token ? token.symbol : "Select token"}
          <CaretDown size={11} className="opacity-60" />
        </button>
      </div>
      <div className="mt-2 flex h-5 items-center justify-end gap-2 text-[12px] text-mut">
        {balance !== null && token && (
          <>
            <span>{pretty(balance, token.decimals)} {token.symbol}</span>
            {onPart && balance > 0n && ([[25n, "25%"], [50n, "50%"], [100n, "Max"]] as const).map(([pct, text]) => (
              <button key={text} type="button" onClick={() => onPart(pct)} className="rounded-md bg-acc/10 px-1.5 py-0.5 font-semibold text-acc transition hover:bg-acc/20">{text}</button>
            ))}
          </>
        )}
      </div>
    </div>
  );
}

/** Impact against the cap, as a length rather than a number. Clamped at the full width, and
 *  the cap's own position is drawn on it - a bar with no marked threshold says "a lot" but
 *  not "a lot compared to what". */
function ImpactBar({ bps, cap }: { bps: number | null; cap: number }) {
  // The scale runs to twice the cap so an over-cap trade still has somewhere to go visually.
  const full = cap * 2;
  const pct = bps === null ? 100 : Math.min(100, (bps / full) * 100);
  return (
    <div className="relative mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
      <div
        className={clsx("h-full rounded-full", bps !== null && bps <= cap ? "bg-up" : "bg-danger")}
        style={{ width: `${pct}%` }}
      />
      <div className="absolute inset-y-0 w-px bg-white/45" style={{ left: "50%" }} aria-hidden />
    </div>
  );
}
