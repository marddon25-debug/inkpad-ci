"use client";
import { useLiveTick, bumpLiveTick } from "@/lib/client/useLiveTick";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSnipeNow } from "@/lib/client/padAntiSnipe";
import { AntiSnipeBuyNotice } from "@/components/AntiSnipePanel";
import type { AntiSnipeQuote } from "@/lib/padAntiSnipeMath";
import clsx from "clsx";
import { formatUnits, parseUnits } from "viem";
import { useAccount } from "wagmi";
import { getBalance, getGasPrice, readContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { fmtBase, fmtCompact, fmtWei, unitsToInput } from "@/lib/format";
import { gasRoom, tooMuch, unitsOf } from "@/lib/inkpad/spend";
import { LAP_MS, STUCK_MS, afterFailedReading, isPriceMoved, widestStep, type Step } from "@/lib/inkpad/liveQuote";
import { covers, lossPress, olderWord } from "@/lib/inkpad/swap/loss";
import { tooSoon } from "@/lib/inkpad/twice";
import { newTrade } from "@/lib/inkpad/tradeStep";
import { useTradeStep } from "@/components/inkpad/useTradeStep";
import { InkGetEth } from "@/components/inkpad/InkGetEth";
import { InkPayWith } from "@/components/inkpad/InkPayWith";
import { INK_ORIGINS, useInkFunds } from "@/components/inkpad/useInkFunds";
import { payable, payFrom } from "@/lib/inkpad/funds";
// The quote/sign code (lib/client/exec, arcSwap, directSell + their viem actions) loads on first need, warmed when the
// page is idle and on the amount field's focus/hover: it is not in the token page's first load (lib/client/tradeConsts.ts).
import { DEFAULT_SLIPPAGE_BPS, HIGH_IMPACT_BPS, clampSlippageBps, loadArcSwap, loadDirectSell, loadExec, warmTradeCode, warmTradeCodeWhenIdle } from "@/lib/client/tradeConsts";
import type { TradeQuote } from "@/lib/client/exec";
import { autoSlippage, quoteMoveBps } from "@/lib/autoSlippage";
import { withBase } from "@/lib/basePath";
import { reportTrade } from "@/lib/client/referral";
import { useToast } from "./Toast";
import { useChain } from "./ChainProvider";
import { ConnectWallet } from "./ConnectWallet";
import { requiresConnectedWallet } from "@/lib/chains";
import { Info } from "./icons";
import { TradeSummary, type FeePart, type SummaryDetail } from "./TradeSummary";
import { TradeStatus, type OptimisticTrade } from "./TradeStatus";
// Pay from any chain (Relay): the payment-source selector + the cross-chain execution path.
import { PaySourcePicker, RelayBuyBox, SellHelp, useDefaultSource, useRelayServes, type PaySource } from "./relay/RelayBuy";
import { originKey, RELAY_ORIGINS } from "@/lib/relayBuy";
import { bpsLabel } from "@/lib/appFee";
import { useAppFeeBps } from "@/lib/client/appFeeLive";
import { DIRECT_SELL_NOTE, RouterSellBlocked } from "@/lib/directSellRules";
import { OrderModeBar, type OrderMode } from "@/components/orders/OrderModeBar";
// (loaded when their tab is opened: components/orders/LazyTickets.tsx)
import { LimitOrderTicket, ConditionTicket, TwapTicket } from "@/components/orders/LazyTickets";
import { closeExecuted, refreshConditions, useConditions, useExecuteFromUrl, isExecutable, EXECUTE_EVENT, type ExecuteRequest } from "@/lib/client/conditions";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import { useTokenPriceUsd } from "@/components/orders/useTokenPriceUsd";
import { useAiTicket } from "@/lib/client/aiTicket";
import { FastTradeBar } from "@/components/trade/FastTradeBar";
import { isUsdQuote, prefillAmount, type TicketPrefill } from "@/lib/ai/tradeIntent";
// The Uni-pair route (~24 KB gz with its mirror route) is loaded only to detect a pair and to run a USDC buy.
import type { UniPair, UniPairStep } from "@/lib/client/uniPairBuy";
import { UNI_PAIR_MIN_USDC } from "@/lib/uniPairMin";

/** arcSwap's wallet-error wording, loaded with the trade code; if even that download fails, the raw message. */
async function explainWriteError(e: unknown, chain: string): Promise<string> {
  try { return (await loadArcSwap()).explainWriteError(e, chain); } catch { const x = e as { shortMessage?: string; message?: string } | null; return x?.shortMessage ?? x?.message ?? "trade failed"; }
}
const loadUniPair = () => import("@/lib/client/uniPairBuy");

const SLIP_KEY = "0xvault.slippagePct";
/** Before any exact quote, the linear "(estimate)" is shown only for a trade this small: it ignores price impact, so a
 *  big first input on a thin pool would be wildly off (measured 2026-11-12). Larger ones show loading until exact. */
const EST_MAX_UNPRICED_USD = 50;

/** /api/wallet reports balances as floats. Go back to wei through a fixed-point string:
 *  a dust balance stringifies as "7.5e-8", which parseUnits rejects outright. */
function toWei(n: number): bigint {
  if (!Number.isFinite(n) || n <= 0) return 0n;
  try {
    return parseUnits(n.toFixed(18), 18);
  } catch {
    return 0n;
  }
}

/** Quote amounts span nine orders of magnitude (a billion memecoins vs 0.0004 ETH), so
 *  neither compact notation nor a fixed precision reads well across the whole range. */
function fmtAmount(wei: bigint, decimals: number): string {
  const n = Number(formatUnits(wei, decimals));
  if (!isFinite(n) || n === 0) return "0";
  if (n >= 1000) return fmtCompact(n);
  if (n >= 1) return n.toLocaleString("en-US", { maximumFractionDigits: 4 });
  return n.toLocaleString("en-US", { maximumSignificantDigits: 4 });
}

export function TradePanel({ token, symbol, quoteSymbol, priceBase = 0, taxBps, onDone, quick = true, antiSnipe, orders = true, sellPays, quoteUsd: pairUsd = 0 }: {
  token: string; symbol: string; quoteSymbol?: string; priceBase?: number;
  /** What a sell really pays, when that is not the pair's own coin (INK Launcher's pool tokens pay plain ETH). */
  sellPays?: string;
  /** What the pairing coin is worth in dollars (0 = not read): how much of another chain's USDC buys how much of it. */
  quoteUsd?: number;
  /** The order-type bar (Limit, TWAP, Advanced). Off = market swaps only: for a page whose layout carries no order
   *  alerts or runner (ZKPad, app/(zkpad)), where a resting order would trigger with nobody told. */
  orders?: boolean;
  /** A launch from the anti-snipe pad (token.antiSnipeQuote): the buy box shows the live tax and nets it. */
  antiSnipe?: AntiSnipeQuote;
  /** The one-tap preset row (FastTradeBar). Off on the token page (owner 2026-11-02: "no need to put the quick trades thing"). */
  quick?: boolean;
  /** Display only: names the token levy "Creator tax" in the fee breakdown when it matches. */
  taxBps?: number;
  onDone?: () => void;
}) {
  const { chain, cfg } = useChain();
  // Seed the limit / conditional tickets with the live USD price (fetched only when the flag is on).
  const priceUsd = useTokenPriceUsd(chain, token);
  // Order type: Market (this swap), Limit (Kyber LO), Advanced (server-watched conditionals).
  const [mode, setMode] = useState<OrderMode>("market");
  // A conditional order's "Execute now" prefills Market and is closed on a successful fill.
  const [pendingCond, setPendingCond] = useState<{ id: string; chain: string } | null>(null);
  // A real network (any mainnet, any public testnet) is traded by the visitor's own wallet or not
  // at all: the unconnected fallback signs with a SHARED server key and /api/trade refuses it
  // off a local dev node. So a disconnected visitor here gets a connect button, not a Buy
  // button that fails, and never the dev wallet's balance or copy.
  const needsWallet = requiresConnectedWallet(cfg);
  const { isConnected, address } = useAccount();
  const [side, setSide] = useState<"buy" | "sell">("buy");
  // A launch paired with a UniPad Uni stock (Arc): a buy can be paid in USDC in one click (the Uni stock is bought
  // first through UniPad's instant route, then the token with exactly what arrived: lib/client/uniPairBuy.ts)
  const [uniPair, setUniPair] = useState<UniPair | null>(null);
  const [payUsdc, setPayUsdc] = useState(true);
  const [uniStep, setUniStep] = useState<UniPairStep | null>(null);
  useEffect(() => {
    let dead = false;
    setUniPair(null);
    void loadUniPair().then((m) => m.uniPairOf(chain, token)).then((u) => { if (!dead) setUniPair(u); }, () => {});
    return () => { dead = true; };
  }, [chain, token]);
  const viaUsdc = side === "buy" && !!uniPair && payUsdc;
  const nativePair = !quoteSymbol || quoteSymbol === cfg.baseSymbol; // WETH-paired uses native
  // A wrapped-native pair (WHYPE, WETH, WBNB…) is paid in the GAS coin: the buy wraps what the wallet lacks
  // (lib/client/exec.ts tradeFunding), so the ticket says HYPE and counts HYPE + WHYPE (owner 2026-11-03: "can pay with
  // hype, doesn't need to be whype"). Not where the gas coin IS the base (Arc's USDC) or the base has no deposit().
  const payNative = side === "buy" && !viaUsdc && nativePair && cfg.baseIsWrappedNative !== false
    && cfg.nativeSymbol !== (quoteSymbol ?? cfg.baseSymbol) && /^0x[0-9a-fA-F]{40}$/.test(String(cfg.contracts.weth ?? ""));
  const payAsset = viaUsdc ? "USDC" : payNative ? cfg.nativeSymbol : (side === "sell" && sellPays) || (quoteSymbol ?? cfg.nativeSymbol); // buy pays in the token's quote
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const waiting = useTradeStep(busy); // what the trade waits for, on its button
  // The viewer's own in-flight trade, shown optimistically the instant they submit (pending →
  // confirmed on success, failed on a revert/rejection). Display only; money path unchanged.
  const [opt, setOpt] = useState<OptimisticTrade | null>(null);
  const optTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (optTimer.current) clearTimeout(optTimer.current); }, []);
  const resolveOpt = useCallback((next: OptimisticTrade | null) => {
    setOpt(next);
    if (optTimer.current) clearTimeout(optTimer.current);
    if (next?.stage === "confirmed") optTimer.current = setTimeout(() => setOpt(null), 5000);
  }, []);
  // The balance stays a bigint end to end. Held as a float, the 25% preset on a dust bag
  // stringifies as "7.5e-8" and parseEther throws a raw viem error at the user.
  const [holdingWei, setHoldingWei] = useState(0n);
  // whether the two balances were really read: only then is "0" or "not enough" said
  const [read, setRead] = useState({ buy: false, sell: false });
  // What the connected wallet can actually spend on a BUY, in the pay asset's own units.
  // Read on chain rather than taken from /api/wallet, which reports the shared dev wallet
  // when nobody is connected - and a percentage preset computed off someone else's balance
  // is worse than no preset at all.
  const [spendWei, setSpendWei] = useState(0n);
  const [spendDecimals, setSpendDecimals] = useState(18);
  const [weth, setWeth] = useState(0);
  const [eth, setEth] = useState(0);
  const [slipPct, setSlipPct] = useState(String(DEFAULT_SLIPPAGE_BPS / 100));
  // Auto slippage is the default (lib/autoSlippage.ts): a saved manual choice (sessionStorage) turns it off
  const [slipAuto, setSlipAuto] = useState(true);
  const lastRecv = useRef<{ key: string; out: bigint } | null>(null);
  const [volBps, setVolBps] = useState(0);
  const [quote, setQuote] = useState<TradeQuote | null>(null);
  // which input `quote` was priced for (side|amount): the last good number stays while the next one loads, so the box
  // must know whether it's THIS input's quote or an older one (then it shows the instant estimate instead)
  const [quoteFor, setQuoteFor] = useState("");
  // exact receiveOut / (amount at the page's price) per side, from the last real quote: scales the instant estimate
  const calibLin = useRef<{ buy?: number; sell?: number }>({});
  // the amount the last exact quote was for, per side: the estimate is linear (no price impact), so it is only shown
  // near a size the chain has actually priced (measured 2026-11-12: 5 → 1,000,000 USDC on AMC said 194B tokens for a
  // real 979M)
  const calibAmt = useRef<{ buy?: number; sell?: number }>({});
  const [quoting, setQuoting] = useState(false);
  const [lap, setLap] = useState(0), readingNo = useRef(0), readingOn = useRef(0), readAt = useRef(0), steps = useRef<Step[]>([]); // (INK: one amount, read again and again)
  const [quoteErr, setQuoteErr] = useState("");
  // A live pad v3 router sell that failed simulation (a fee recipient the quote asset blocklists):
  // the direct pool sell is offered instead. Cleared on any change to the trade.
  const [directSell, setDirectSell] = useState<RouterSellBlocked | null>(null);
  useEffect(() => { setDirectSell(null); }, [amount, side, token, chain]);
  const toast = useToast();
  // The owner-set app fee (live, once per session; 0.3% until it arrives).
  const appFeeLive = useAppFeeBps();
  // Where a BUY is paid from: this chain (direct), or another chain through Relay. Real EVM
  // networks only; the default is direct when the connected wallet can sign here.
  const relayOk = useRelayServes(cfg.chainId);
  const defaultSource = useDefaultSource(cfg.chainId, relayOk);
  const [picked, setPicked] = useState<PaySource | null>(null);
  const relayable = needsWallet && cfg.kind !== "move" && chain !== "ink-mainnet"; // (INK pays from other chains in its own box: components/inkpad/InkTradeBox.tsx)
  const ink = chain === "ink-mainnet";
  const source: PaySource = relayable && !(ink && !isConnected) ? picked ?? defaultSource : "direct";
  const relayOrigin = side === "buy" && source !== "direct" && !viaUsdc ? RELAY_ORIGINS.find((o) => originKey(o) === source) ?? null : null;

  // The phone's sticky Buy / Sell bar (token page) picks the side here. UI only: it changes
  // which tab is showing, never an amount.
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<"buy" | "sell">).detail;
      if ((d === "buy" || d === "sell") && d !== side) { setSide(d); setAmount(""); }
    };
    window.addEventListener("trade:side", on);
    return () => window.removeEventListener("trade:side", on);
  }, [side]);

  // A triggered conditional order's "Execute now": switch to Market, prefill, and remember the id
  // so a successful fill closes it (or advances a DCA round). Non-custodial — the user still signs.
  const conds = useConditions(LIVE_ORDERS_ENABLED && address ? address : undefined, 15000);
  const attention = (conds.data?.open || []).filter((o) => o.token.toLowerCase() === token.toLowerCase() && isExecutable(o)).length;
  useEffect(() => {
    if (!LIVE_ORDERS_ENABLED) return;
    const on = (e: Event) => {
      const d = (e as CustomEvent<ExecuteRequest>).detail;
      if (!d || d.token.toLowerCase() !== token.toLowerCase()) return;
      setMode("market");
      setSide(d.side);
      setAmount(d.amount);
      setPendingCond({ id: d.id, chain: d.chain });
    };
    window.addEventListener(EXECUTE_EVENT, on);
    return () => window.removeEventListener(EXECUTE_EVENT, on);
  }, [token, address]);
  useExecuteFromUrl(conds.data?.open, token);
  // A ticket typed in the AI trade chat: open its order type, prefilled. The user still signs.
  const [aiFill, setAiFill] = useState<TicketPrefill | null>(null);
  const [aiPending, setAiPending] = useState(false);
  useAiTicket(token, (p) => {
    setMode(LIVE_ORDERS_ENABLED && orders ? p.mode : "market");
    setAiFill(p);
    if (p.mode === "market") { setSide(p.side); setAmount(p.amount ?? ""); setAiPending(!p.amount); }
    document.getElementById("trade")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });

  // sessionStorage is read in an effect, not in the useState initializer: this component
  // is pre-rendered on the server, where reading it would throw / mismatch on hydration.
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(SLIP_KEY);
      if (saved && saved !== "auto") { setSlipPct(saved); setSlipAuto(false); }
    } catch {
      /* private mode - the default stands */
    }
  }, []);

  // An empty or nonsense box must mean the DEFAULT, never 0: a 0 tolerance sets minOut to
  // the quote exactly, and any rounding at all then reverts the trade.
  const slipNum = Number(slipPct);
  const manualBps = !slipPct.trim() || !Number.isFinite(slipNum) || slipNum <= 0 ? DEFAULT_SLIPPAGE_BPS : clampSlippageBps(Math.round(slipNum * 100));
  // the MARKET part of the quote's impact (impactBps also counts the app fee, the venue fee and the creator tax, which
  // are certain and already in receiveOut: they are no sandwich risk)
  const marketImpact = quote ? Math.max(0, quote.impactBps - quote.appFeeBps - quote.onchainFeeBps - quote.onchainLevyBps) : null;
  const quoteKey = `${chain}|${token}|${side}|${amount}`;
  useEffect(() => {
    if (!quote) return;
    const prev = lastRecv.current;
    if (ink) { // (one amount is read every few seconds: how far it moves is the widest of the last steps)
      const now = Date.now();
      steps.current = prev?.key === quoteKey ? [...steps.current.slice(-7), { at: now, bps: quoteMoveBps(prev.out, quote.receiveOut) }] : [];
      setVolBps(widestStep(steps.current, now));
    } else if (prev && prev.key === quoteKey && prev.out !== quote.receiveOut) setVolBps(quoteMoveBps(prev.out, quote.receiveOut));
    else if (!prev || prev.key !== quoteKey) setVolBps(0);
    lastRecv.current = { key: quoteKey, out: quote.receiveOut };
  }, [quote, quoteKey]);
  const auto = autoSlippage({ impactBps: marketImpact, volatilityBps: volBps, taxBps: quote?.onchainLevyBps ?? 0, taxInQuote: true });
  const slippageBps = slipAuto ? auto.bps : manualBps;
  // a leg that lands seconds LATER (the cross-chain Relay buy, the Uni-stock pair buy after its delivery) can't be
  // priced as tightly as a same-block swap: Auto gives it at least 1%
  const delayedSlipBps = slipAuto ? Math.max(slippageBps, 100) : slippageBps;

  function setSlippage(v: string) {
    setSlipAuto(false);
    setSlipPct(v);
    try {
      sessionStorage.setItem(SLIP_KEY, v);
    } catch {
      /* ignore */
    }
  }

  // `alive` guards against a stale response (chain/account switch) overwriting fresh state.
  const live = useLiveTick(); // balances stay current without a refresh
  const loadWallet = useCallback(async (alive: () => boolean = () => true) => {
    // Connected user → their real on-chain token balance drives the sell presets.
    if (isConnected && address) {
      try {
        const bal = (await readContract(wagmiConfig, {
          chainId: cfg.chainId,
          address: token as `0x${string}`,
          abi: [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] }] as const,
          functionName: "balanceOf",
          args: [address],
        })) as bigint;
        if (alive()) { setHoldingWei(bal); setRead((r) => (r.sell ? r : { ...r, sell: true })); }
        return;
      } catch {
        // A connected user must NEVER fall through to the dev-wallet balance (that would
        // misprice the sell presets). Show 0 and stop; the next poll retries.
        if (alive()) { setHoldingWei(0n); setRead((r) => ({ ...r, sell: false })); }
        return;
      }
    }
    // Not connected → the server dev-wallet fallback (matches how trades execute then), which
    // exists on a local dev node only.
    if (needsWallet) {
      if (alive()) { setHoldingWei(0n); setWeth(0); setEth(0); }
      return;
    }
    try {
      const d = await fetch(withBase(`/api/wallet?chain=${chain}`), { cache: "no-store" }).then((r) => r.json());
      if (!alive() || d.error) return;
      setWeth(d.wethBalance ?? 0);
      setEth(d.ethBalance ?? 0);
      const h = (d.holdings ?? []).find((x: any) => x.address.toLowerCase() === token.toLowerCase());
      setHoldingWei(toWei(h?.balance ?? 0));
    } catch {
      /* ignore */
    }
  }, [address, cfg.chainId, chain, isConnected, token, needsWallet]);

  useEffect(() => {
    let cancelled = false;
    loadWallet(() => !cancelled);
    return () => { cancelled = true; };
  }, [loadWallet, live]);

  // The quote/sign code arrives once the page is idle, so the first typed amount quotes without a download.
  useEffect(() => { warmTradeCodeWhenIdle(); }, []);

  // Live quote, debounced so a typed amount costs one round of reads, not one per keystroke.
  // Purely informational: the number that actually becomes minOut is re-read on-chain
  // inside tradeClient, one block before signing.
  useEffect(() => {
    const amt = Number(amount);
    if (!amount || !Number.isFinite(amt) || amt <= 0) {
      setQuote(null);
      setQuoteErr("");
      setQuoting(false);
      return;
    }
    let cancelled = false;
    // INK: the figure on screen is for this very amount, so this is one more reading of it (lib/inkpad/liveQuote.ts), done
    // without a word: no spinner, no estimate first, and one that fails leaves the figure for a while
    const again = ink && !!quote && quoteFor === `${side}|${amount}`, reading = ++readingNo.current;
    readingOn.current = Date.now();
    if (!again) setQuoting(true);
    // Two steps: the estimate from pool / curve state first (no wallet simulation, cached context), then the
    // simulated quote replaces it. The last good number stays on screen meanwhile.
    const t = setTimeout(async () => {
      let shown = false;
      let ex: Awaited<ReturnType<typeof loadExec>>;
      try { ex = await loadExec(); } catch {
        if (!cancelled) { setQuote(null); setQuoteErr("Could not load the trade code. Check your connection and try again."); setQuoting(false); }
        if (readingNo.current === reading) readingOn.current = 0;
        return;
      }
      // paying USDC for a Uni-stock pair: price the token buy with the Uni stock the USDC buys (live stock price, less
      // ~0.6% for the instant route), the step-1 amount; step 1's exact quote is shown by the stock buy itself
      let qAmount = amount;
      if (viaUsdc && uniPair) {
        const px = await fetch(withBase(`/api/pairing/price?chain=${chain}&address=${uniPair.stock.token}`)).then((x) => x.json()).then((j) => Number(j?.usd)).catch(() => 0);
        if (!(px > 0)) { if (!cancelled) { setQuote(null); setQuoteErr(`No live ${uniPair.stock.mirrorSymbol} price right now.`); setQuoting(false); } return; }
        qAmount = ((amt * 0.994) / px).toFixed(Math.min(12, uniPair.stock.decimals));
      }
      if (!again) ex.quoteTrade(chain, token, side, qAmount, true)
        .then((q) => { if (!cancelled && !shown) { setQuote(q); setQuoteFor(`${side}|${amount}`); setQuoteErr(""); } })
        .catch(() => { /* the full quote below reports the error */ });
      try {
        const q = await ex.quoteTrade(chain, token, side, qAmount);
        if (!cancelled) {
          shown = true;
          readAt.current = Date.now();
          setQuote(q);
          setQuoteFor(`${side}|${amount}`);
          setQuoteErr("");
        }
      } catch (e: any) {
        if (!cancelled && !(again && afterFailedReading(Date.now() - readAt.current) === "keep")) {
          setQuote(null);
          setQuoteErr(e?.shortMessage ?? e?.message ?? "Could not price this trade.");
        }
      } finally {
        if (!cancelled) setQuoting(false);
        if (readingNo.current === reading) readingOn.current = 0;
      }
    }, again ? 0 : 150);
    return () => { cancelled = true; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [amount, side, token, chain, isConnected, address, viaUsdc, uniPair, lap]);
  // the next reading: every few seconds while the page is in view, at once when its price changed or the visitor is back
  const stands = ink && !busy && !relayOrigin && Number(amount) > 0; // (paid from another chain, the box below has its own quote)
  const nextReading = useCallback(() => { if (document.visibilityState === "visible" && Date.now() - readingOn.current > STUCK_MS) setLap((n) => n + 1); }, []);
  useEffect(() => {
    if (!stands) return;
    const t = setInterval(nextReading, LAP_MS);
    document.addEventListener("visibilitychange", nextReading);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", nextReading); };
  }, [stands, amount, side, nextReading]);
  useEffect(() => { if (stands) nextReading(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [priceBase]);

  // The pay-asset balance for a CONNECTED wallet, read on chain in its own decimals.
  // Deliberately not derived from /api/wallet: that reports the shared dev wallet when
  // nobody is connected, and a "50%" preset computed off someone else's balance is worse
  // than no preset. Quiet on failure - the presets simply disable rather than guess.
  useEffect(() => {
    if (!isConnected || !address) { setSpendWei(0n); setRead({ buy: false, sell: false }); return; }
    let dead = false;
    // the asset the buy actually spends: USDC (Arc's 0x3600… / the chain's base) or, for a Uni-stock pair paid in
    // the pair, that Uni stock (it showed the USDC balance labelled as the Uni stock before)
    const pay = (uniPair && !payUsdc ? uniPair.stock.token : cfg.contracts.weth ?? "") as `0x${string}`;
    if (!/^0x[0-9a-fA-F]{40}$/.test(pay)) { setSpendWei(0n); return; }
    const erc = [
      { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
      { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
    ] as const;
    Promise.all([
      readContract(wagmiConfig, { chainId: cfg.chainId, address: pay, abi: erc, functionName: "balanceOf", args: [address] }),
      readContract(wagmiConfig, { chainId: cfg.chainId, address: pay, abi: erc, functionName: "decimals" }),
    ])
      .then(async ([bal, dec]) => {
        // paying in the gas coin: the wrapped balance plus the native one, less a little for the trade's own gas
        let spend = bal as bigint;
        if (payNative) {
          const [{ value: native }, price] = await Promise.all([getBalance(wagmiConfig, { chainId: cfg.chainId, address }), getGasPrice(wagmiConfig, { chainId: cfg.chainId }).catch(() => 0n)]);
          const reserve = gasRoom(price);
          spend += native > reserve ? native - reserve : 0n;
        }
        if (!dead) { setSpendWei(spend); setSpendDecimals(Number(dec)); setRead((r) => (r.buy ? r : { ...r, buy: true })); }
      })
      .catch(() => { if (!dead) { setSpendWei(0n); setRead((r) => ({ ...r, buy: false })); } });
    return () => { dead = true; };
  }, [isConnected, address, cfg.chainId, cfg.contracts.weth, busy, live, uniPair, payUsdc, payNative]);

  // Percentages, not fixed amounts. A flat "1" means a rounding error to one trader and a
  // whole position to another; the sell side already worked this way and the buy side did not.
  const buyPresets = [25, 50, 75, 100];
  const sellPresets = [25, 50, 75, 100];
  // On Arc the pay asset IS the gas token (USDC at 0x3600…), so a buy's Max leaves 0.05 USDC to pay the trade's gas.
  const payIsGas = String(cfg.contracts.weth ?? "").toLowerCase() === "0x3600000000000000000000000000000000000000";
  const buyAmountFor = (p: number): bigint => {
    if (p !== 100 || !payIsGas) return (spendWei * BigInt(p)) / 100n;
    const reserve = 5n * 10n ** BigInt(Math.max(0, spendDecimals - 2));
    return spendWei > reserve ? spendWei - reserve : 0n;
  };
  const holding = Number(formatUnits(holdingWei, 18));
  // The "filled from the chat" line goes once the ticket is traded or cleared.
  useEffect(() => { if (aiFill?.mode === "market" && !aiPending && !amount) setAiFill(null); }, [amount, aiPending, aiFill]);
  // A chat ticket sized as a share of the balance or in USD fills once the balance / price is read.
  useEffect(() => {
    if (!aiPending || !aiFill || aiFill.mode !== "market" || side !== aiFill.side) return;
    const quoteUsd = isUsdQuote(payAsset) ? 1 : priceUsd && priceBase > 0 ? priceUsd / priceBase : null;
    // A whole-balance buy keeps the gas reserve the Max chip keeps.
    const spendable = (aiFill.fraction ?? 0) >= 1 ? buyAmountFor(100) : spendWei;
    const v = prefillAmount(aiFill, side === "buy"
      ? { balance: spendWei > 0n ? spendable : null, decimals: spendDecimals, quoteUsd }
      : { balance: holdingWei > 0n ? holdingWei : null, decimals: 18, priceUsd });
    if (v == null) return;
    setAmount(v);
    setAiPending(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aiPending, aiFill, side, spendWei, holdingWei, priceUsd]);

  // TOTAL_SUPPLY is fixed at 1e9 tokens (Launchpad.TOTAL_SUPPLY = 1_000_000_000 ether), so a
  // trade's share of supply is computable without another call. Traders ask "how much of the
  // token am I buying", and a raw 886,116,763 answers a different question.
  const SUPPLY_WEI = 1_000_000_000n * 10n ** 18n;
  // On a sell the tokens moved are the INPUT; on a buy they are what the quote returns.
  // toWei() rather than parseUnits(amount): the field accepts free text and a dust amount
  // stringifies as "7.5e-8", which parseUnits rejects - the same trap this file already
  // documents for the sell presets.
  const tokensMovedWei = side === "buy" ? (quote?.receiveOut ?? 0n) : toWei(Number(amount));
  const supplyPct = tokensMovedWei > 0n ? Number((tokensMovedWei * 1000000n) / SUPPLY_WEI) / 10000 : 0;
  const outSymbol = side === "buy" ? `$${symbol}` : payAsset;
  // INSTANT "You get" (owner 2026-11-11: "super fast, like instant"): the quote when it's for THIS input; otherwise the
  // page's own price (priceBase, quote units per token) scaled by the last real quote's ratio, marked "(estimate)".
  // Display only: tradeClient re-reads the chain one block before signing, and min-out comes from that.
  // The anti-snipe pad takes its tax from the coin paid, before the curve. A simulated quote (the wallet's own
  // eth_call of buy) already has it; an ESTIMATE does not, so the estimate is netted here and never shown without it.
  const snipeNow = useSnipeNow(side === "buy" ? antiSnipe : undefined, cfg.chainId, token, address);
  const snipeEstBps = snipeNow && snipeNow.premiumBps > 0 ? snipeNow.premiumBps : 0;
  const snipeNet = (x: bigint) => (snipeEstBps && quote?.source === "est" ? (x * BigInt(10000 - snipeEstBps)) / 10000n : x);
  const amtNum = Number(amount);
  const quoteIsCurrent = !!quote && quoteFor === `${side}|${amount}`;
  const linearNum = priceBase > 0 && amtNum > 0 && !viaUsdc ? (side === "buy" ? amtNum / priceBase : amtNum * priceBase) : null;
  useEffect(() => {
    if (!quote || !quoteIsCurrent || !linearNum) return;
    const got = Number(formatUnits(snipeNet(quote.receiveOut), quote.outDecimals));
    if (got > 0) { calibLin.current[side] = got / linearNum; calibAmt.current[side] = amtNum; }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quote, quoteIsCurrent]);
  const lastAmt = calibAmt.current[side];
  // first keystroke (nothing priced yet): a small size, where linear is close; after that, within 10x of the last
  // exact size either way
  // trade value in USD for the uncalibrated case: a buy is paid in the quote (USD-pegged here), a sell is tokens x price
  const tradeUsd = side === "buy" ? amtNum : amtNum * (priceBase || 0);
  const nearPriced = lastAmt ? amtNum / lastAmt <= 10 && amtNum / lastAmt >= 0.1 : tradeUsd <= EST_MAX_UNPRICED_USD;
  const estimateNum = linearNum === null || !nearPriced ? null : linearNum * (calibLin.current[side] ?? (1 - snipeEstBps / 10_000) * (1 - ((taxBps ?? 0) + appFeeLive.bps) / 10_000));
  const receiveText = quoteIsCurrent && quote
    ? `${fmtAmount(snipeNet(quote.receiveOut), quote.outDecimals)} ${outSymbol}`
    : estimateNum !== null && estimateNum > 0
      ? `${estimateNum >= 1000 ? fmtCompact(estimateNum) : estimateNum.toLocaleString("en-US", { maximumSignificantDigits: 4 })} ${outSymbol} (estimate)`
      : null; // an older amount's quote never stands in for this one: the box shows its loading state
  const minReceive = quote ? (snipeNet(quote.receiveOut) * BigInt(10000 - slippageBps)) / 10000n : 0n;
  const highImpact = !!quote && quote.impactBps > HIGH_IMPACT_BPS;
  // INK: what loses a tenth or more goes out on a second press, and so does what moves the price a lot; a buy that loses half does not
  // go out at all. What was agreed to is this side, this amount and this loss: when the price gets worse in between it is asked again
  const taps = useRef(0), [agreed, setAgreed] = useState<{ key: string; bps?: number | null; at: number }>({ key: "", at: 0 });
  const dear = ink && quote && quoteIsCurrent ? olderWord(quote.impactBps, side === "buy", { feesBps: quote.onchainFeeBps + quote.onchainLevyBps, usd: tradeUsd * (isUsdQuote(quoteSymbol) ? 1 : pairUsd) }) : "";
  const dearKey = `${side}|${amount}`, sure = agreed.key === dearKey && covers(agreed.bps, { bps: quote?.impactBps ?? null });

  // The one "Fees" line: the same rates the quote priced with (lib/client/exec.ts priceIt). The
  // token levy is the creator tax on the curve / a v3 sell, and tax plus the token-level platform
  // fee on a pair or v3 buy, so it is named "Creator tax" only when it IS the creator tax.
  const feeParts: FeePart[] | null = quote ? [
    { label: typeof taxBps === "number" && quote.onchainLevyBps === taxBps ? "Creator tax" : "Token tax", bps: quote.onchainLevyBps },
    { label: "App fee", bps: quote.appFeeBps, amount: quote.appFeeBps > 0 ? `${fmtAmount(quote.appFee, quote.appFeeDecimals)} ${payAsset}` : undefined },
    { label: "Pool fee", bps: quote.onchainFeeBps },
    ...(snipeEstBps ? [{ label: `Anti-snipe tax (in ${payAsset})`, bps: snipeEstBps }] : []),
  ] : null;
  const details: SummaryDetail[] = quote ? [
    { label: "Price impact", value: bpsLabel(quote.impactBps), warn: highImpact },
    ...(supplyPct > 0 ? [{ label: side === "buy" ? "Share of supply" : "Share of supply sold", value: `${supplyPct < 0.01 ? "<0.01" : supplyPct.toFixed(supplyPct < 1 ? 3 : 2)}%` }] : []),
    ...(quote.source === "est" ? [{ label: "Quote", value: "estimate" }] : []),
  ] : [];

  async function submit() {
    const amt = Number(amount);
    if (!amt || amt <= 0) {
      toast({ kind: "err", text: "Enter an amount." });
      document.getElementById("trade-amount")?.focus(); // (on a phone this opens its number pad)
      return;
    }
    if (!isConnected && needsWallet) {
      toast({ kind: "err", text: `Connect a wallet to trade on ${cfg.label}.` });
      return;
    }
    if (ink) {
      if (!quote || !quoteIsCurrent) { toast({ kind: "info", text: "The price is still being read. Press again in a moment." }); return; }
      if (dear === "stop") { toast({ kind: "err", text: "This buy would lose half of the money or more, so nothing was sent. Buy less." }); return; }
      if (dear && !sure) { setAgreed({ key: dearKey, bps: quote.impactBps, at: Date.now() }); return; }
      if (dear && tooSoon(taps, agreed.at)) return;
      setAgreed({ key: "", at: 0 });
    }
    setOpt({ stage: "pending", side, symbol, amount: amount.trim() || undefined });
    newTrade();
    setBusy(true);
    // the trade's hash, for a TWAP slice this ticket fills (recorded only once the server reads its receipt)
    let tradeHash: string | undefined;
    try {
      if (isConnected && viaUsdc && uniPair) {
        // one click, two legs: the Uni stock (instant route), then the token with exactly what arrived
        const usdcIn = parseUnits(String(amount), 6);
        const r = await (await loadUniPair()).buyWithUsdcViaUni({ chainKey: chain, token, pair: uniPair, usdcIn, slippageBps: delayedSlipBps, onStep: setUniStep });
        if (r.status !== "bought") {
          resolveOpt({ stage: "failed", side, symbol, note: r.note.slice(0, 80) });
          toast({ kind: "err", text: r.note });
          loadWallet();
          return;
        }
        tradeHash = r.txHash;
        if (address) reportTrade({ trader: address, chain, quoteSymbol: uniPair.stock.mirrorSymbol, volume: Number(formatUnits(r.uniSpent, uniPair.stock.decimals)), txHash: r.txHash });
      } else if (isConnected) {
        // sign with the user's connected wallet
        const ex = await loadExec();
        const r = await ex.tradeClient(chain, token, side, String(amount), { slippageBps, ...(ink && quoteIsCurrent ? { seen: minReceive } : {}) });
        ex.invalidateQuoteCache(token); // the trade moved the pool: the next quote reads fresh
        // The trade is confirmed either way; a fee transfer that was rejected or failed is said so.
        if (r.appFeeError) toast({ kind: "err", text: `Trade confirmed. The ${appFeeLive.label} app fee transfer was not sent: ${r.appFeeError}` });
        // Attribute the trade to the referrer (if any). `volume` is a HINT: the server
        // re-reads this receipt and decodes the size from the venue's own events, and
        // ignores whatever is sent here (app/api/referral/route.ts).
        //
        // WHICH IS WHY IT MUST NOT BE THE GATE. On a sell the hint is `soldTokens *
        // priceBase`, and `priceBase` is 0 whenever the pool's `slot0` did not come back
        // (lib/server/read.ts:689 defaults `sqrtPriceX96` to 0n). Gating on it made a real,
        // confirmed, exactly-priceable sell forfeit the referrer's entire 0.1% because a
        // DISPLAY read failed. A trade that happened is a trade worth reporting.
        tradeHash = r.txHash;
        const volume = side === "buy" ? amt : r.soldTokens * (priceBase || 0);
        if (address) reportTrade({ trader: address, chain, quoteSymbol: payAsset, volume, txHash: r.txHash });
      } else {
        // fall back to the server-side testnet dev wallet
        const res = await fetch(withBase("/api/trade"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chain, token, side, amount: String(amount) }),
        }).then((r) => r.json());
        if (res.error) throw new Error(res.error);
      }
      resolveOpt({ stage: "confirmed", side, symbol });
      if (pendingCond && address) { void closeExecuted(address, pendingCond.chain, pendingCond.id, tradeHash).catch(() => {}); setPendingCond(null); }
      toast({ kind: "ok", text: `${side === "buy" ? "Bought" : "Sold"} $${symbol} · confirmed` });
      setAmount("");
      setQuote(null);
      loadWallet();
      onDone?.();
    } catch (e: any) {
      if (e instanceof RouterSellBlocked) {
        // Not a failed trade — the direct-pool sell is offered instead; clear the optimistic row.
        setOpt(null);
        setDirectSell(e);
        toast({ kind: "err", text: e.message });
        return;
      }
      if (isPriceMoved(e)) { // (nothing was asked for: the box shows the new figure, and the next press is for that one)
        const text = `The price moved, so nothing was ${side === "buy" ? "bought" : "sold"}. Check the new amount, then press ${side === "buy" ? "Buy" : "Sell"} again.`;
        resolveOpt({ stage: "failed", side, symbol, note: text }); // (it waits under the button for a visitor who is still in the wallet's app)
        toast({ kind: "info", text });
        void loadExec().then((x) => { x.invalidateQuoteCache(token); setLap((n) => n + 1); });
        return;
      }
      const raw = e?.message ?? "trade failed";
      const nice = /0xe450d38c|InsufficientBalance/i.test(raw)
        ? "Insufficient balance for that size."
        : /slippage|0x8199f5f3/i.test(raw)
          ? "Price moved past your slippage limit, so nothing was traded. Try again or raise the tolerance."
          // A NODE rejection is not a contract revert, and viem labels it as one. "The
          // contract function 'sell' reverted ... replacement transaction underpriced" sends
          // someone hunting a bug in the pad when the fix is in their wallet - nothing ever
          // reached the contract. Same mapping the swap page uses.
          : await explainWriteError(e, chain);
      resolveOpt({ stage: "failed", side, symbol, note: String(nice).slice(0, 200) }); // (it wraps: a reason cut short helps nobody)
      toast({ kind: "err", text: nice });
    } finally {
      setUniStep(null);
      setBusy(false);
    }
  }

  const inSymbol = side === "buy" ? payAsset : `$${symbol}`;
  // more than the wallet holds: said on the button, before the wallet is asked
  const lacks = isConnected && !viaUsdc && !relayOrigin && (side === "buy" ? tooMuch(amount, read.buy ? spendWei : null, spendDecimals, "buy") : tooMuch(amount, read.sell ? holdingWei : null, 18, "sell"));
  // INK: what the wallet holds on other chains, asked once it matters
  const [askFunds, setAskFunds] = useState(false), [paid, setPaid] = useState(0);
  const short = ink && payNative && isConnected && read.buy && (lacks || spendWei === 0n);
  const funds = useInkFunds(ink && relayOk ? address : undefined, side === "buy" && (askFunds || short || !!relayOrigin), paid);
  const there = ink && relayOrigin ? funds.get(originKey(relayOrigin)) ?? null : null;
  const other = short && !relayOrigin ? payFrom(INK_ORIGINS, funds, unitsOf(amount, 18) ?? 0n, pairUsd) : null;
  const preset = (p: number): bigint => (ink && relayOrigin ? (payNative ? payable(relayOrigin, there ?? 0n, p, pairUsd) : 0n) : buyAmountFor(p));
  // read, and there is nothing to take a part of: no 25/50/75/Max that do nothing
  const nothing = ink && isConnected && (side === "buy" ? (relayOrigin ? there !== null : read.buy) && preset(100) === 0n : read.sell && holdingWei === 0n);
  const balanceNote = isConnected
    ? side === "sell"
      ? read.sell ? `${fmtCompact(holding)} held` : "-"
      : spendWei > 0n
        ? `${fmtAmount(spendWei, spendDecimals)} ${payAsset}`
        : read.buy ? `0 ${payAsset}` : "-"
    : needsWallet
      ? "connect a wallet"
      : side === "buy"
        ? nativePair
          ? `${fmtBase(eth + weth, cfg.nativeSymbol)}`
          : `${payAsset} · testnet faucet`
        : `${fmtCompact(holding)} held`;

  return (
    <div id="trade-panel" className="trade-panel glass scroll-mt-24 p-4">
      {LIVE_ORDERS_ENABLED && orders && <div className="mb-3"><OrderModeBar mode={mode} onChange={setMode} attention={attention} /></div>}
      {LIVE_ORDERS_ENABLED && mode === "limit" ? (
        <LimitOrderTicket chain={chain} token={token} symbol={symbol} priceUsd={priceUsd} onDone={onDone} prefill={aiFill?.mode === "limit" ? aiFill : null} />
      ) : LIVE_ORDERS_ENABLED && mode === "twap" ? (
        <TwapTicket chain={chain} token={token} symbol={symbol} />
      ) : LIVE_ORDERS_ENABLED && mode === "advanced" ? (
        <ConditionTicket chain={chain} token={token} symbol={symbol} priceUsd={priceUsd} onDone={onDone} prefill={aiFill?.mode === "advanced" ? aiFill : null} />
      ) : (
      <>
      {aiFill?.mode === "market" && !pendingCond && (
        <p className="mb-2 rounded-lg border border-acc/30 bg-acc/[0.07] px-2.5 py-2 text-[12px] text-acc" role="status">Filled from the chat. Check the amount and quote, then sign.</p>
      )}
      {pendingCond && (
        <p className="mb-2 flex items-center gap-1.5 rounded-lg border border-acc/30 bg-acc/[0.07] px-2.5 py-2 text-[12px] text-acc" role="status">Prefilled from a triggered order, review the fresh quote and sign to execute.</p>
      )}
      {/* UniRouter one-tap presets through the token's own venue: renders nothing unless NEXT_PUBLIC_FAST_ROUTER=1 + a router */}
      {quick && <FastTradeBar engine="venue" className="mb-3" chainKey={chain} chainId={cfg.chainId} token={token as `0x${string}`} symbol={symbol} onDone={onDone} />}
      <div className="relative mb-4 flex rounded-xl border border-white/[0.06] bg-black/25 p-1" role="group" aria-label="Trade side">
        {(["buy", "sell"] as const).map((s) => (
          <button
            key={s}
            aria-pressed={side === s}
            onClick={() => {
              setSide(s);
              setAmount("");
            }}
            className="relative min-h-[40px] flex-1 rounded-lg py-2 text-[15px] font-bold capitalize transition"
          >
            {side === s && (
              <span className={clsx("absolute inset-0 rounded-lg", s === "buy" ? "bg-acc" : "bg-danger")} />
            )}
            <span className={clsx("relative", side === s ? (s === "buy" ? "text-ink" : "text-white") : "text-mut")}>{s}</span>
          </button>
        ))}
      </div>

      {side === "buy" && uniPair && (
        <div className="mb-3 flex items-center gap-1.5 text-[12px]" role="group" aria-label="Pay with">
          <span className="text-mut">Pay with</span>
          {([true, false] as const).map((v) => (
            <button key={String(v)} type="button" aria-pressed={payUsdc === v} disabled={busy} onClick={() => { setPayUsdc(v); setAmount(""); }}
              className={clsx("rounded-lg border px-2.5 py-1 font-semibold transition", payUsdc === v ? "border-acc/60 bg-acc/10 text-acc" : "border-white/[0.08] text-mut hover:text-white")}>
              {v ? "USDC" : uniPair.stock.mirrorSymbol}
            </button>
          ))}
          {payUsdc && <span className="ml-auto text-[11px] text-mut">one click · min {Number(UNI_PAIR_MIN_USDC) / 1e6} USDC</span>}
        </div>
      )}
      {viaUsdc && uniStep && (
        <p className="mb-2 rounded-lg border border-acc/30 bg-acc/[0.07] px-2.5 py-1.5 text-[12px] text-acc" role="status">
          {uniStep === "token" ? `Step 2 of 2: buying $${symbol} with your ${uniPair!.stock.mirrorSymbol}…` : `Step 1 of 2: buying ${uniPair!.stock.mirrorSymbol} with USDC…`}
        </p>
      )}
      {ink ? (side === "buy" && relayable && isConnected && relayOk ? <InkPayWith value={source} onChange={setPicked} own={read.buy ? fmtWei(spendWei, spendDecimals) : "-"} coin={payAsset} funds={funds} ethUsd={payNative ? pairUsd : 0} onOpen={() => setAskFunds(true)} /> : null) : side === "buy" && relayable && !viaUsdc && (
        <PaySourcePicker destChainId={cfg.chainId} destLabel={cfg.label} destKey={chain} payAsset={payAsset} value={source} onChange={setPicked} relayOk={relayOk} />
      )}
      <div className="mb-1.5 flex items-center justify-between">
        <label className="text-[13px] font-medium text-mut" htmlFor="trade-amount">{side === "buy" ? "You pay" : "You sell"}</label>
        <span className="num text-[12px] text-mut" title={side === "buy" ? "Spendable balance" : "Your balance"}>{relayOrigin ? (ink ? (there === null ? "-" : `${fmtWei(there, relayOrigin.decimals, relayOrigin.symbol)} on ${relayOrigin.chain}`) : `${payAsset} worth, paid from ${relayOrigin.chain}`) : balanceNote}</span>
      </div>
      <div className="amount-box">
        <input
          id="trade-amount"
          aria-label={side === "buy" ? `Amount of ${payAsset} to spend` : `Amount of ${symbol} to sell`}
          className="amount-input"
          inputMode="decimal"
          autoComplete="off"
          placeholder="0.0"
          value={amount}
          onFocus={warmTradeCode}
          onPointerEnter={warmTradeCode}
          onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))}
        />
        <span className="shrink-0 rounded-full border border-white/[0.09] bg-white/[0.05] px-2.5 py-1 font-mono text-[13px] font-semibold text-white">{inSymbol}</span>
      </div>

      <div className={clsx("mt-2 grid grid-cols-4 gap-1.5", nothing && "!hidden")}>
        {side === "buy"
          ? buyPresets.map((p) => (
              // bigint all the way, same as the sell side: (balance * p) / 100 in the pay
              // asset's OWN decimals - 6 on Arc, where an 18-dp assumption is a million-fold
              // error - then rendered once by formatUnits.
              <button
                key={p}
                disabled={preset(p) === 0n}
                onClick={() => setAmount(unitsToInput(preset(p), spendDecimals))}
                className="btn-ghost btn-sm px-0 text-[13px] disabled:opacity-40"
              >
                {p === 100 ? "Max" : `${p}%`}
              </button>
            ))
          : sellPresets.map((p) => (
              // bigint all the way: (balance * p) / 100 in wei, rounded DOWN by unitsToInput.
              // A float round-trip here is what produced "7.5e-8" for a dust holder.
              <button key={p} disabled={holdingWei === 0n} onClick={() => setAmount(unitsToInput((holdingWei * BigInt(p)) / 100n, 18))} className="btn-ghost btn-sm px-0 text-[13px] disabled:opacity-40">
                {p === 100 ? "Max" : `${p}%`}
              </button>
            ))}
      </div>

      {!relayOrigin && (
        <TradeSummary
          receive={receiveText}
          loading={quoting}
          fees={feeParts}
          minReceived={quote && quoteIsCurrent ? `${fmtAmount(minReceive, quote.outDecimals)} ${outSymbol}` : null}
          details={details}
          slippage={{ bps: slippageBps, onChange: (b) => setSlippage(String(b / 100)), auto: { active: slipAuto, label: auto.label, reason: auto.reason, onAuto: () => { setSlipAuto(true); try { sessionStorage.setItem(SLIP_KEY, "auto"); } catch { /* ignore */ } } } }}
          error={!quote && quoteErr ? quoteErr : null}
        >
          {snipeNow && (
            <AntiSnipeBuyNotice premiumBps={snipeNow.premiumBps} totalBps={snipeNow.totalBps} exempt={snipeNow.exempt} left={snipeNow.left} coin={payAsset}
              coinTax={snipeEstBps && amtNum > 0 ? (amtNum * (1 - (quote?.onchainFeeBps ?? 0) / 10_000) * snipeEstBps / 10_000).toLocaleString("en-US", { maximumFractionDigits: 6 }) : null}
              included={quote?.source === "sim"} />
          )}
          {quote && highImpact && (
            <p className="!mt-2.5 flex items-start gap-1.5 rounded-lg border border-warn/30 bg-warn/[0.07] px-2.5 py-2 text-[12px] leading-relaxed text-warn" role="alert">
              <Info size={13} className="mt-0.5 shrink-0" />
              <span>High impact. This fill lands {(quote.impactBps / 100).toFixed(1)}% below the headline price once the platform fee, the venue fee and the creator tax are counted.</span>
            </p>
          )}
        </TradeSummary>
      )}

      {relayOrigin ? (
        <RelayBuyBox chainKey={chain} chainLabel={cfg.label} chainId={cfg.chainId} token={token} symbol={symbol} amount={amount}
          slippageBps={delayedSlipBps} onSlippage={(b) => setSlippage(String(b / 100))} origin={relayOrigin} payAsset={payAsset} held={there} onDone={() => { setAmount(""); setPaid((n) => n + 1); loadWallet(); onDone?.(); }} />
      ) : !isConnected && needsWallet ? (
        <div className="mt-3"><ConnectWallet fullWidth /></div>
      ) : (
      <div className="ink-go"><button onClick={submit} disabled={busy || lacks} data-ink-trade-go className={clsx("btn-lg mt-3 w-full", side === "buy" ? "btn-primary" : "btn-danger")}>
        {busy ? (
          <span className="flex items-center gap-2" aria-live="polite">
            <span className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent" /> {waiting ?? "Getting the price…"}
          </span>
        ) : lacks ? (
          `Not enough ${inSymbol}`
        ) : dear === "ask" && sure ? (
          lossPress({ bps: quote?.impactBps ?? null }, side)
        ) : side === "buy" ? (
          `Buy $${symbol}`
        ) : (
          `Sell $${symbol}`
        )}
      </button></div>
      )}
      {short && !relayOrigin && <InkGetEth from={other} onPay={other ? () => setPicked(originKey(other)) : undefined} />}
      {/* INK: the button says each step and the pop-up the result; only a reason stays here, to be read again */}
      <TradeStatus trade={ink && opt?.stage !== "failed" ? null : opt} onDismiss={() => setOpt(null)} />
      {side === "sell" && directSell && isConnected && (
        <div className="mt-3 rounded-xl border border-warn/30 bg-warn/[0.06] p-3 text-[12px] leading-relaxed">
          <p className="text-warn">{directSell.message}</p>
          <button
            type="button"
            disabled={busy}
            className="btn mt-2 w-full"
            onClick={async () => {
              setOpt({ stage: "pending", side: "sell", symbol, amount: amount.trim() || undefined });
              setBusy(true);
              try {
                const r = await (await loadDirectSell()).directPoolSellClient(directSell.chainKey, directSell.token, directSell.quote, parseUnits(String(amount), 18), slippageBps);
                resolveOpt({ stage: "confirmed", side: "sell", symbol });
                if (pendingCond && address) { void closeExecuted(address, pendingCond.chain, pendingCond.id, r.hash).catch(() => {}); setPendingCond(null); }
                toast({ kind: "ok", text: `Sold $${symbol} directly in the pool · confirmed` });
                if (address) reportTrade({ trader: address, chain, quoteSymbol: payAsset, volume: Number(amount) * (priceBase || 0), txHash: r.hash });
                setDirectSell(null);
                setAmount("");
                setQuote(null);
                loadWallet();
                onDone?.();
              } catch (e: any) {
                const nice = await explainWriteError(e, chain);
                resolveOpt({ stage: "failed", side: "sell", symbol, note: String(nice).slice(0, 80) });
                toast({ kind: "err", text: nice });
              } finally {
                setBusy(false);
              }
            }}
          >
            Sell directly in the pool
          </button>
          <p className="mt-1 text-center text-mut" title={DIRECT_SELL_NOTE}>No creator tax on this route</p>
        </div>
      )}
      {side === "sell" && relayable && isConnected && (
        <SellHelp chainKey={chain} chainId={cfg.chainId} chainLabel={cfg.label} nativeSymbol={cfg.nativeSymbol} />
      )}

      {!relayOrigin && !isConnected && !needsWallet && (
        <p className="mt-1.5 text-center text-[12px] text-mut">Signed by the shared local dev wallet, not yours.</p>
      )}
      </>
      )}
    </div>
  );
}
