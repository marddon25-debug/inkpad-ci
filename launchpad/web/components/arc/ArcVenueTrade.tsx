"use client";
// Buy / sell an ArcV4Launcher token on its Uniswap v4 pool through pad v3.2's PadV4Venue (the same
// pool every other app and aggregator reaches; the hook charges the same on-chain fee on all of
// them). This panel adds the app's own fee (owner-set, 0.3% by default; lib/appFee.ts) ON TOP, as a separate line: a buy
// trades the USDC minus the fee, a sell pays it out of the USDC proceeds, and the fee is a plain
// USDC transfer sent after the trade confirms. Quotes come from simulating the venue call itself.
// When the venue has a PadFeeRouter (`feeRouter()`, deployments from 2026-10-17 on), the app fee is instead taken
// ATOMICALLY by the router in the same transaction (its on-chain `appFeeBps`, cap 1%): a buy approves the ROUTER
// for the USDC, a sell approves the VENUE for the tokens (the router never holds them), min-out is on the net.
import { useLiveTick, bumpLiveTick } from "@/lib/client/useLiveTick";
import { useArcLivePrice, useArcPoolLive } from "@/lib/client/arcPoolLive";
import { quoteArcV4 } from "@/lib/arcV4Quote";
import { autoSlippage, quoteMoveBps } from "@/lib/autoSlippage";
import { linearOut, pickShown, scaleBy } from "@/lib/quoteEstimate";
import { kickTrades, postOptimisticTrades } from "@/lib/client/liveTrades";
import { useEffect, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { readContract, simulateContract, waitForTransactionReceipt, writeContract, switchChain, getAccount } from "wagmi/actions";
import { erc20Abi, formatUnits, getAddress, maxUint256, parseUnits, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { useChain } from "@/components/ChainProvider";
import { ARC_MAINNET_CHAIN_ID, ARC_MAINNET_USDC } from "@/lib/chains";
import { arcTokenLauncher } from "@/lib/client/arcTokenLauncher";
import { ARC_V4_VENUE_ABI } from "@/lib/client/arcV4Launch";
import { useToast } from "@/components/Toast";
import { appFeeOf, netOfAppFee, splitAppFee } from "@/lib/appFee";
import { useAppFeeBps } from "@/lib/client/appFeeLive";
import { appFeeWalletEvm, transferAppFee } from "@/lib/client/appFeeEvm";
import { clampSlippageBps } from "@/lib/client/tradeConsts"; // not exec: the quote/sign code stays off the first load
import { TradeSummary, type FeePart } from "@/components/TradeSummary";
import { TradeStatus, type OptimisticTrade } from "@/components/TradeStatus";
import { OrderModeBar, type OrderMode } from "@/components/orders/OrderModeBar";
// (loaded when their tab is opened: components/orders/LazyTickets.tsx)
import { LimitOrderTicket, ConditionTicket, TwapTicket } from "@/components/orders/LazyTickets";
import { closeExecuted, refreshConditions, useConditions, useExecuteFromUrl, isExecutable, EXECUTE_EVENT, type ExecuteRequest } from "@/lib/client/conditions";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import { useTokenPriceUsd } from "@/components/orders/useTokenPriceUsd";
import { explainTradeError, isPoolEmptyError } from "@/lib/client/tradeErrors";
import { useAiTicket } from "@/lib/client/aiTicket";
import { prefillAmount, type TicketPrefill } from "@/lib/ai/tradeIntent";
import { FastTradeBar } from "@/components/trade/FastTradeBar";
import { mirrorByAddress } from "@/lib/mirrors";
import dynamic from "next/dynamic";

// Only a Uni-stock pair renders it: its route code stays out of every USDC launch's first load.
const UniPairUsdcBuy = dynamic(() => import("@/components/arc/UniPairUsdcBuy").then((m) => m.UniPairUsdcBuy), { ssr: false, loading: () => <div className="skeleton h-40 rounded-xl" aria-hidden /> });

const TOKEN_FEE_ABI = [{ type: "function", name: "platformFeeBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] }] as const;
const VENUE_ROUTER_ABI = [
  { type: "function", name: "feeRouter", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "quoteOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "address" }] },
] as const;
export const PAD_FEE_ROUTER_ABI = [
  { type: "function", name: "appFeeBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "v4Buy", stateMutability: "nonpayable", inputs: [{ name: "venue", type: "address" }, { name: "token", type: "address" }, { name: "amountIn", type: "uint256" }, { name: "minOut", type: "uint256" }, { name: "to", type: "address" }, { name: "deadline", type: "uint256" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "v4Sell", stateMutability: "nonpayable", inputs: [{ name: "venue", type: "address" }, { name: "token", type: "address" }, { name: "amountIn", type: "uint256" }, { name: "minOut", type: "uint256" }, { name: "to", type: "address" }, { name: "deadline", type: "uint256" }], outputs: [{ type: "uint256" }] },
] as const;
/** USDC (6 dp) a buy's Max leaves in the wallet: USDC is Arc's gas token, so the trade must still pay gas. */
const BUY_GAS_RESERVE = 50_000n;

export function ArcVenueTrade({ token, symbol, taxBps, onDone, quick = true }: { token: string; symbol: string; taxBps?: number; onDone?: () => void; /** The one-tap preset row; off on the token page (owner 2026-11-02). */ quick?: boolean }) {
  const { cfg } = useChain();
  // Seed the limit / advanced tickets with the live price (fetched only when the flag is on).
  const priceUsd = useTokenPriceUsd(cfg.key, token);
  const { address, isConnected } = useAccount();
  const toast = useToast();
  // Order type: Market (this venue swap), Limit (Kyber LO), Advanced (server-watched conditionals).
  const [mode, setMode] = useState<OrderMode>("market");
  // When a conditional order's "Execute now" fires, we switch to Market prefilled and remember the
  // order id so a successful fill closes it (or advances a DCA round). Non-custodial: the user signs.
  const [pendingCond, setPendingCond] = useState<{ id: string; chain: string } | null>(null);
  // Count of this wallet's armed-and-ready conditionals, to badge the Advanced tab.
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
  }, [token]);
  useExecuteFromUrl(conds.data?.open, token);
  // The owner-set app fee (live, once per session; 0.3% until it arrives).
  const live = useAppFeeBps();
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState("");
  const [venue, setVenue] = useState<Address | null>(null);
  const [feeBps, setFeeBps] = useState<number | null>(null);
  const [quote, setQuote] = useState<bigint | null>(null);
  // INSTANT quotes: the pool's live state (pushed on every swap) and local v4 maths give a number on every keystroke;
  // the venue simulate below stays the exact quote a trade uses. `calib` = simulated / local (no-fee) per side, so the
  // preview carries the hook fees, tax and router fee the chain actually charges.
  const pool = useArcPoolLive(token);
  // the live USD price off the same stream (arrives even when the pool snapshot doesn't), else the order watcher's
  const livePx = useArcLivePrice(token);
  const calib = useRef<{ buy?: number; sell?: number }>({});
  // the same idea against the PRICE FEED (no pool state needed): exact / linear-at-price, per side. Used when the pool's
  // live state hasn't arrived (it never did for AMC on prod, 2026-11-11: "You get" waited ~1.4 s per keystroke)
  const calibLin = useRef<{ buy?: number; sell?: number }>({});
  // the input size each side's last exact quote was for: the linear estimate is only shown near it (or, before any
  // exact quote, for a trade worth <= $50) - it ignores price impact
  const calibAt = useRef<{ buy?: bigint; sell?: bigint }>({});
  // Why the live quote failed, in plain words (shown before the click, not as a revert after it).
  const [quoteErr, setQuoteErr] = useState("");
  const [quoteFailed, setQuoteFailed] = useState(false);
  // What the live quote was for and when: a click within QUOTE_FRESH_MS of it trades on that quote
  // instead of simulating the same call again (one RPC round trip off every trade).
  const quoteFor = useRef<{ key: string; at: number } | null>(null);
  const [feeTo, setFeeTo] = useState<Address | null>(null);
  // The venue's atomic app-fee router and its on-chain rate (null = none: the post-trade transfer applies).
  const [router, setRouter] = useState<{ at: Address; bps: number } | null>(null);
  // null = Auto (the default, lib/autoSlippage.ts); a number = the user's own choice
  const [slipManual, setSlipManual] = useState<number | null>(null);
  const lastShown = useRef<{ key: string; out: bigint } | null>(null);
  const [volBps, setVolBps] = useState(0);
  // The wallet's balance of what this side spends (USDC on a buy, the token on a sell), for the chips.
  const [bal, setBal] = useState<bigint | null>(null);
  // The viewer's own in-flight trade, shown optimistically the instant they submit (pending →
  // confirmed on a successful receipt, failed on a revert/rejection). Display only; the money path
  // and the live tape are unchanged.
  const [opt, setOpt] = useState<OptimisticTrade | null>(null);
  const optTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (optTimer.current) clearTimeout(optTimer.current); }, []);
  const resolveOpt = (next: OptimisticTrade) => {
    setOpt(next);
    if (optTimer.current) clearTimeout(optTimer.current);
    if (next.stage === "confirmed") optTimer.current = setTimeout(() => setOpt(null), 5000);
  };
  const chainId: number = ARC_MAINNET_CHAIN_ID;
  const usdc = getAddress(ARC_MAINNET_USDC);
  const tkn = getAddress(token);
  // The pool's quote: USDC, or the Uni stock a Pair launch (ArcV4LauncherPair) opened against. Read from the venue.
  const [qa, setQa] = useState<{ addr: Address; dec: number; sym: string }>({ addr: usdc, dec: 6, sym: "USDC" });
  const isUsdc = qa.addr === usdc;

  useEffect(() => {
    let dead = false;
    // The token's OWN launcher (AS or Dyn, by getLaunch(token)) and that launcher's venue: each launcher has its own.
    arcTokenLauncher(tkn, cfg).then(async (owner) => {
      if (dead || !owner) return;
      const launcher = owner.launcher;
      const ven = owner.venue;
      // ONE round of reads (they batch into a single multicall), not a chain of awaits: the panel's context used to
      // take five sequential round trips before the first quote could even start (measured 3.4 s on prod 2026-11-11)
      const [f, q, fr] = await Promise.all([
        readContract(wagmiConfig, { chainId, address: tkn, abi: TOKEN_FEE_ABI, functionName: "platformFeeBps" }),
        readContract(wagmiConfig, { chainId, address: ven, abi: VENUE_ROUTER_ABI, functionName: "quoteOf", args: [tkn] }).catch(() => usdc),
        // An older venue has no feeRouter(): the read throws and the post-trade fee path stays.
        readContract(wagmiConfig, { chainId, address: ven, abi: VENUE_ROUTER_ABI, functionName: "feeRouter" }).catch(() => null),
      ]);
      if (dead) return;
      if (!/^0x0{40}$/i.test(q) && getAddress(q) !== usdc) {
        const m = mirrorByAddress(q);
        const dec = m ? m.decimals : Number(await readContract(wagmiConfig, { chainId, address: getAddress(q), abi: erc20Abi, functionName: "decimals" }));
        const sym = m ? m.mirrorSymbol : String(await readContract(wagmiConfig, { chainId, address: getAddress(q), abi: erc20Abi, functionName: "symbol" }));
        if (dead) return;
        setQa({ addr: getAddress(q), dec, sym });
      }
      setVenue(ven); setFeeBps(Number(f));
      if (fr && !/^0x0{40}$/i.test(fr)) {
        readContract(wagmiConfig, { chainId, address: fr, abi: PAD_FEE_ROUTER_ABI, functionName: "appFeeBps" })
          .then((bps) => { if (!dead) setRouter({ at: getAddress(fr), bps: Number(bps) }); })
          .catch(() => {});
      }
      // The app fee's wallet: the launcher's own on-chain feeRecipient (or the operator override).
      appFeeWalletEvm(chainId, launcher as Address).then((w) => { if (!dead) setFeeTo(w); });
    }).catch(() => {});
    return () => { dead = true; };
  }, [cfg, chainId, tkn]);

  // Live: re-read every few seconds (useLiveTick) and right after a trade; the old value stays on screen
  // while the next read runs, so the number never blinks to empty.
  const liveTick = useLiveTick();
  useEffect(() => { setBal(null); }, [address, side, tkn]);
  useEffect(() => {
    if (!address) return;
    let dead = false;
    readContract(wagmiConfig, { chainId, address: side === "buy" ? qa.addr : tkn, abi: erc20Abi, functionName: "balanceOf", args: [address] })
      .then((b) => { if (!dead) setBal(b); }).catch(() => {});
    return () => { dead = true; };
  }, [address, side, chainId, qa.addr, tkn, busy, liveTick]);
  const inDec = side === "buy" ? qa.dec : 18;
  // USDC is Arc's gas token: only a USDC buy's Max keeps a gas reserve back.
  const gasReserve = isUsdc ? BUY_GAS_RESERVE : 0n;
  // A ticket typed in the AI trade chat: open its order type, prefilled. The user still signs.
  const [aiFill, setAiFill] = useState<TicketPrefill | null>(null);
  const [aiPending, setAiPending] = useState(false);
  const sideRef = useRef(side);
  sideRef.current = side;
  useAiTicket(token, (p) => {
    setMode(LIVE_ORDERS_ENABLED ? p.mode : "market");
    setAiFill(p);
    if (p.mode !== "market") return;
    if (p.side !== sideRef.current) setBal(null); // the other side's balance must not size this one
    setSide(p.side);
    setAmount(p.amount ?? "");
    setAiPending(!p.amount);
  });
  // The "filled from the chat" line goes once the ticket is traded or cleared.
  useEffect(() => { if (aiFill?.mode === "market" && !aiPending && !amount) setAiFill(null); }, [amount, aiPending, aiFill]);
  // Sized as a share of the balance or in USD (the quote is USDC): fill once the balance is read.
  useEffect(() => {
    if (!aiPending || !aiFill || side !== aiFill.side) return;
    const max = side === "buy" && (aiFill.fraction ?? 0) >= 1 && bal !== null ? (bal > gasReserve ? bal - gasReserve : 0n) : bal;
    const v = prefillAmount(aiFill, { balance: max, decimals: inDec, quoteUsd: 1, priceUsd });
    if (v == null) return;
    setAmount(v);
    setAiPending(false);
  }, [aiPending, aiFill, side, bal, inDec, priceUsd, gasReserve]);

  const raw = (() => { try { return amount.trim() ? parseUnits(amount.trim(), inDec) : 0n; } catch { return -1n; } })();
  // A buy trades `raw` minus the app fee; a sell trades all of `raw` and pays the fee from the USDC.
  // Through the router the whole `raw` goes in and the quote is already NET of the app fee.
  const appBps = router ? router.bps : feeTo ? live.bps : 0;
  const tradeIn = (() => { if (router || side !== "buy" || raw <= 0n || !appBps) return raw; try { return splitAppFee(raw, appBps).net; } catch { return 0n; } })();
  const appFee = raw <= 0n ? 0n
    : router ? (side === "buy" ? (raw * BigInt(appBps)) / 10_000n : quote === null ? 0n : (quote * BigInt(appBps)) / BigInt(10_000 - appBps))
    : side === "buy" ? raw - tradeIn : quote === null ? 0n : appFeeOf(quote, appBps);

  // The price-feed estimate for `amountIn` (no fees), USDC-paired launches only (a Uni-stock pair would need the
  // stock's price too).
  function linearNow(amountIn: bigint): bigint | null {
    const px = livePx ?? priceUsd;
    if (!isUsdc || !px || amountIn <= 0n) return null;
    return linearOut({ side, amountIn, decIn: side === "buy" ? qa.dec : 18, decOut: side === "buy" ? 18 : qa.dec, priceUsd: px });
  }
  // Live quote: simulate the venue call (exact input, no floor) from the connected wallet.
  const quoteKey = `${venue}|${router?.at}|${address}|${tradeIn}|${side}|${tkn}`;
  useEffect(() => {
    setQuote(null);
    setQuoteErr("");
    setQuoteFailed(false);
    quoteFor.current = null;
    if (!venue || !address || tradeIn <= 0n) return;
    let dead = false;
    const t = setTimeout(() => {
      const dl = BigInt(Math.floor(Date.now() / 1000) + 600);
      (router
        ? simulateContract(wagmiConfig, { chainId, account: address, address: router.at, abi: PAD_FEE_ROUTER_ABI, functionName: side === "buy" ? "v4Buy" : "v4Sell", args: [venue, tkn, tradeIn, 0n, address, dl] })
        : simulateContract(wagmiConfig, { chainId, account: address, address: venue, abi: ARC_V4_VENUE_ABI, functionName: side, args: [tkn, tradeIn, 0n, address, dl] }))
        .then((r) => {
          if (dead) return;
          setQuote(r.result);
          quoteFor.current = { key: quoteKey, at: Date.now() };
          const base = pool ? quoteArcV4(pool.state, side, tradeIn).out : 0n;
          if (base > 0n && r.result > 0n) calib.current[side] = Number(r.result) / Number(base);
          const lin = linearNow(tradeIn);
          if (lin && lin > 0n && r.result > 0n) { calibLin.current[side] = Number(r.result) / Number(lin); calibAt.current[side] = tradeIn; }
        })
        .catch((e) => { if (!dead) { setQuote(null); setQuoteErr(isPoolEmptyError(e) ? explainTradeError(e) : ""); setQuoteFailed(true); } });
    }, 150);
    return () => { dead = true; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [venue, router, address, tradeIn, side, chainId, tkn]);
  const QUOTE_FRESH_MS = 3_000;
  // The local preview for exactly this input (sub-millisecond), scaled by the last calibration, or by the launch's
  // fee bps until the first simulate lands. Display only: never used as a trade floor.
  const preview = (() => {
    if (!pool || tradeIn <= 0n) return null;
    const base = quoteArcV4(pool.state, side, tradeIn).out;
    if (base <= 0n) return null;
    const k = calib.current[side] ?? (1 - pool.feeBps / 10_000) * (side === "sell" && router ? 1 - router.bps / 10_000 : 1);
    return BigInt(Math.floor(Number(base) * k));
  })();
  /** The live quote when it is for exactly this trade and still fresh, else null (simulate again). */
  const freshLiveQuote = (): bigint | null =>
    quote !== null && quoteFor.current?.key === quoteKey && Date.now() - quoteFor.current.at < QUOTE_FRESH_MS ? quote : null;

  // One trade at a time: a double-click used to send two approvals and two trades, because `busy` was only
  // set after the chain switch and the allowance read (audit 2026-10-24).
  const goLock = useRef(false);
  async function go() {
    if (goLock.current) return;
    goLock.current = true;
    setBusy("Preparing…");
    try { await goInner(); } finally { goLock.current = false; bumpLiveTick(); }
  }
  /** The trade just mined: on the chart and the tape at once (the indexed row replaces it a moment later). */
  function showOwn(hash: string, out: bigint) {
    if (!address) return;
    const tokens = Number(side === "buy" ? out : tradeIn) / 1e18;
    const quote = Number(side === "buy" ? tradeIn : out) / 10 ** qa.dec;
    postOptimisticTrades(tkn, [{ time: Math.floor(Date.now() / 1000), side, priceBase: tokens > 0 ? quote / tokens : 0, baseAmount: quote, tokenAmount: tokens, trader: address, txHash: hash, venue: "pool" }]);
    kickTrades();
  }
  async function goInner() {
    if (!venue || !address || raw <= 0n || tradeIn <= 0n) { setBusy(""); return; }
    setOpt({ stage: "pending", side, symbol, amount: amount.trim() || undefined });
    try {
      const acct = getAccount(wagmiConfig);
      if (acct.chainId !== chainId && acct.connector) await switchChain(wagmiConfig, { chainId, connector: acct.connector });
      const tin = side === "buy" ? qa.addr : tkn;
      // Router buys spend USDC through the ROUTER; every sell (router or not) is pulled by the VENUE.
      const spender = router && side === "buy" ? router.at : venue;
      const allowance = await readContract(wagmiConfig, { chainId, address: tin, abi: erc20Abi, functionName: "allowance", args: [address, spender] });
      if (allowance < tradeIn) {
        setBusy("Approve in your wallet…");
        // Once, for good: UniPad's own venue / fee router (audited, no owner path to pull funds). An exact approval
        // made EVERY trade two transactions (approve, then trade) - the single biggest delay on a buy.
        const h = await writeContract(wagmiConfig, { chainId, account: address, address: tin, abi: erc20Abi, functionName: "approve", args: [spender, maxUint256] });
        await waitForTransactionReceipt(wagmiConfig, { chainId, hash: h });
      }
      if (router) {
        // One transaction: the router takes its on-chain app fee and the trade's min-out is on the NET amount.
        setBusy("Quoting…");
        const dl = BigInt(Math.floor(Date.now() / 1000) + 600);
        const fn = side === "buy" ? "v4Buy" as const : "v4Sell" as const;
        const liveR = freshLiveQuote();
        const q = liveR !== null ? { result: liveR } : await simulateContract(wagmiConfig, { chainId, account: address, address: router.at, abi: PAD_FEE_ROUTER_ABI, functionName: fn, args: [venue, tkn, tradeIn, 0n, address, dl] });
        const floor = (q.result * (10_000n - BigInt(slipBps))) / 10_000n;
        setBusy("Confirm in your wallet…");
        const h = await writeContract(wagmiConfig, { chainId, account: address, address: router.at, abi: PAD_FEE_ROUTER_ABI, functionName: fn, args: [venue, tkn, tradeIn, floor, address, dl] });
        setBusy("Waiting for the trade…");
        const r = await waitForTransactionReceipt(wagmiConfig, { chainId, hash: h });
        if (r.status !== "success") throw new Error("The trade reverted.");
        showOwn(h, q.result);
        resolveOpt({ stage: "confirmed", side, symbol });
      if (pendingCond && address) { void closeExecuted(address, pendingCond.chain, pendingCond.id, h).catch(() => {}); setPendingCond(null); }
        toast({ kind: "ok", text: side === "buy" ? `Bought $${symbol}` : `Sold $${symbol}` });
        setAmount("");
        onDone?.();
        return;
      }
      setBusy("Quoting…");
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
      // The floor is built from the quote of what the venue actually trades (after the app fee).
      const liveQ = freshLiveQuote();
      const q = liveQ !== null ? { result: liveQ } : await simulateContract(wagmiConfig, { chainId, account: address, address: venue, abi: ARC_V4_VENUE_ABI, functionName: side, args: [tkn, tradeIn, 0n, address, deadline] });
      const minOut = (q.result * (10_000n - BigInt(slipBps))) / 10_000n;
      const usdcBefore = side === "sell" && appBps ? await readContract(wagmiConfig, { chainId, address: qa.addr, abi: erc20Abi, functionName: "balanceOf", args: [address] }) : 0n;
      setBusy("Confirm in your wallet…");
      const hash = await writeContract(wagmiConfig, { chainId, account: address, address: venue, abi: ARC_V4_VENUE_ABI, functionName: side, args: [tkn, tradeIn, minOut, address, deadline] });
      setBusy("Waiting for the trade…");
      const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash });
      if (rc.status !== "success") throw new Error("The trade reverted.");
      showOwn(hash, q.result);
      resolveOpt({ stage: "confirmed", side, symbol });
      if (pendingCond && address) { void closeExecuted(address, pendingCond.chain, pendingCond.id, hash).catch(() => {}); setPendingCond(null); }
      // The app fee, after the fill: off the input on a buy, off the measured proceeds on a sell.
      let fee = side === "buy" ? raw - tradeIn : 0n;
      if (side === "sell" && appBps) {
        const after = await readContract(wagmiConfig, { chainId, address: qa.addr, abi: erc20Abi, functionName: "balanceOf", args: [address] }).catch(() => usdcBefore);
        fee = appFeeOf(after > usdcBefore ? after - usdcBefore : 0n, appBps);
      }
      const paid = feeTo && fee > 0n ? (setBusy("Confirm the app fee in your wallet…"), await transferAppFee({ chainId, account: address, asset: qa.addr, to: feeTo, amount: fee })) : {};
      toast(paid.error
        ? { kind: "err", text: `${side === "buy" ? `Bought $${symbol}` : `Sold $${symbol}`}. The ${live.label} app fee transfer was not sent: ${paid.error}` }
        : { kind: "ok", text: side === "buy" ? `Bought $${symbol}` : `Sold $${symbol}` });
      setAmount("");
      onDone?.();
    } catch (e) {
      const m = explainTradeError(e);
      if (isPoolEmptyError(e)) setQuoteErr(m);
      resolveOpt({ stage: "failed", side, symbol, note: m.slice(0, 80) });
      toast({ kind: "err", text: m });
    } finally {
      setBusy("");
    }
  }

  const fmt = (v: bigint, d: number, max: number) => Number(formatUnits(v, d)).toLocaleString("en-US", { maximumFractionDigits: max });
  // Through the router a sell quote is already net of the app fee.
  const sellNet = (v: bigint) => (router ? v : netOfAppFee(v, appBps));
  // INSTANT on every keystroke: the exact quote when it's for this input, else the local pool maths, else the price
  // feed scaled by the last exact/linear ratio (or the known fees). Marked as an estimate until the exact one lands;
  // the trade itself always simulates (or reuses a fresh EXACT quote) before it signs (go(): freshLiveQuote()).
  const at = calibAt.current[side];
  const pxNow = livePx ?? priceUsd ?? 0;
  const tradeUsd = side === "buy" ? Number(formatUnits(tradeIn > 0n ? tradeIn : 0n, qa.dec)) : Number(formatUnits(tradeIn > 0n ? tradeIn : 0n, 18)) * pxNow;
  const nearPriced = at ? tradeIn <= at * 10n && tradeIn * 10n >= at : tradeUsd <= 50;
  const linear = nearPriced ? linearNow(tradeIn) : null;
  const estimate = linear === null ? null : scaleBy(linear, calibLin.current[side] ?? (1 - ((feeBps ?? 0) + (taxBps ?? 0) + (side === "sell" && router ? router.bps : 0)) / 10_000));
  const shown = pickShown({ exact: quote, exactKey: quoteFor.current?.key, key: quoteKey, local: preview, estimate });
  const shownQuote = shown.value;
  // Auto: the pool's own price impact for this size (local v4 math on the live pool) + how far this quote moved
  // between re-quotes; the hook's fees are certain and already in the quote
  const impactNow = pool && tradeIn > 0n ? quoteArcV4(pool.state, side, tradeIn).priceImpactBps : null;
  useEffect(() => {
    if (quote === null) return;
    const prev = lastShown.current;
    if (prev && prev.key === quoteKey && prev.out !== quote) setVolBps(quoteMoveBps(prev.out, quote));
    else if (!prev || prev.key !== quoteKey) setVolBps(0);
    lastShown.current = { key: quoteKey, out: quote };
  }, [quote, quoteKey]);
  const auto = autoSlippage({ impactBps: impactNow, volatilityBps: volBps, taxInQuote: true });
  const slipBps = slipManual ?? auto.bps;
  // No number for 8 s (the pool's live state did not load and no wallet to simulate from, or a slow node):
  // say so, never an endless shimmer.
  const waiting = raw > 0n && shownQuote === null;
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    setStalled(false);
    if (!waiting) return;
    const t = setTimeout(() => setStalled(true), 8_000);
    return () => clearTimeout(t);
  }, [waiting, quoteKey]);
  const outLabel = shownQuote === null ? null : `${side === "buy" ? `${fmt(shownQuote, 18, 2)} ${symbol}` : `${fmt(sellNet(shownQuote), qa.dec, 6)} ${qa.sym}`}${shown.kind === "exact" ? "" : " (estimate)"}`;
  // the floor is only ever shown for the EXACT quote of this input (an estimate is no floor to promise)
  const minLabel = shownQuote === null || shown.kind !== "exact" ? null : side === "buy" ? `${fmt((shownQuote * (10_000n - BigInt(slipBps))) / 10_000n, 18, 2)} ${symbol}` : `${fmt(sellNet((shownQuote * (10_000n - BigInt(slipBps))) / 10_000n), qa.dec, 6)} ${qa.sym}`;
  // The one "Fees" line: the pool's creator tax and platform fee (the hook charges both on any app;
  // the platform rate is read from the token, null = unread) plus the app fee added here.
  const fees: FeePart[] | null = raw > 0n ? [
    // Creator tax only when the caller supplies it (the token page does; a caller without it omits
    // the itemised line rather than show 0 — the quote/min-received is already net of tax on chain).
    ...(typeof taxBps === "number" ? [{ label: "Creator tax", bps: taxBps }] : []),
    // Platform-side charges (on-chain pool fee + app router fee) shown as ONE "Trading fee" line:
    // the trader still sees the full cost before signing; the platform split is owner-dashboard only.
    { label: "Trading fee", bps: typeof feeBps === "number" ? feeBps + appBps : feeBps },
  ] : null;
  return (
    <div className="trade-panel glass space-y-3 p-4" aria-label="Trade on the Uniswap v4 pool">
      {LIVE_ORDERS_ENABLED && <OrderModeBar mode={mode} onChange={setMode} attention={attention} />}
      {LIVE_ORDERS_ENABLED && mode === "limit" ? (
        <LimitOrderTicket chain={cfg.key} token={token} symbol={symbol} priceUsd={priceUsd} onDone={onDone} prefill={aiFill?.mode === "limit" ? aiFill : null} />
      ) : LIVE_ORDERS_ENABLED && mode === "twap" ? (
        <TwapTicket chain={cfg.key} token={token} symbol={symbol} />
      ) : LIVE_ORDERS_ENABLED && mode === "advanced" ? (
        <ConditionTicket chain={cfg.key} token={token} symbol={symbol} priceUsd={priceUsd} onDone={onDone} prefill={aiFill?.mode === "advanced" ? aiFill : null} />
      ) : (
        <>
      {aiFill?.mode === "market" && !pendingCond && (
        <p className="rounded-lg border border-acc/30 bg-acc/[0.07] px-2.5 py-2 text-[12px] text-acc" role="status">Filled from the chat. Check the amount and quote, then sign.</p>
      )}
      {pendingCond && (
        <p className="flex items-center gap-1.5 rounded-lg border border-acc/30 bg-acc/[0.07] px-2.5 py-2 text-[12px] text-acc" role="status">Order hit, review and sign.</p>
      )}
      {/* UniRouter one-tap presets: renders nothing unless NEXT_PUBLIC_FAST_ROUTER=1 and the Arc router is set */}
      {quick && isUsdc && <FastTradeBar chainKey={cfg.key} chainId={chainId} usdc={usdc} token={tkn} symbol={symbol} venue={venue} pool={pool} onDone={onDone} />}
      {/* A Uni-stock pair (owner 2026-11-02: "it must be always usdc"): buy and sell in USDC only; the hop through the
          stock happens behind the scenes (components/arc/UniPairUsdcBuy.tsx). No pay-with picker, no stock amounts. */}
      {!isUsdc ? <UniPairUsdcBuy chainKey={cfg.key} token={tkn} symbol={symbol} slippageBps={slipManual === null ? Math.max(slipBps, 100) : slipBps} onSlippage={(b) => setSlipManual(b)} priceUsd={priceUsd} onDone={onDone}
        fees={[...(typeof taxBps === "number" ? [{ label: "Creator tax", bps: taxBps }] : []), { label: "Trading fee", bps: typeof feeBps === "number" ? feeBps + appBps : feeBps }]} /> : <>
      <div className="grid grid-cols-2 gap-1 rounded-xl bg-white/[0.04] p-1">
        {(["buy", "sell"] as const).map((s) => (
          <button key={s} type="button" onClick={() => { if (s !== side) { setSide(s); setAmount(""); } }} aria-pressed={side === s} className={`rounded-lg py-1.5 text-sm font-semibold ${side === s ? "bg-acc/15 text-acc" : "text-mut"}`}>{s === "buy" ? "Buy" : "Sell"}</button>
        ))}
      </div>
      <label className="block text-[11px] text-mut">
        <span className="flex justify-between"><span>{side === "buy" ? `Pay · ${qa.sym}` : `Sell · ${symbol}`}</span>{bal !== null && <span className="font-mono">{fmt(bal, inDec, 4)}</span>}</span>
        <input className="input mt-1 font-mono" inputMode="decimal" placeholder="0.0" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label={side === "buy" ? `${qa.sym} to spend` : `${symbol} to sell`} />
      </label>
      <div className="grid grid-cols-4 gap-1.5">
        {/* USDC is Arc's gas token: a buy's Max leaves BUY_GAS_RESERVE behind so the trade can still pay its gas. */}
        {[25, 50, 75, 100].map((p) => {
          const usable = bal === null ? 0n : side === "buy" && p === 100 ? (bal > gasReserve ? bal - gasReserve : 0n) : (bal * BigInt(p)) / 100n;
          return (
            <button key={p} type="button" disabled={!usable} onClick={() => usable && setAmount(formatUnits(usable, inDec))} className="btn-ghost btn-sm px-0 text-[12px] disabled:opacity-40">{p === 100 ? "Max" : `${p}%`}</button>
          );
        })}
      </div>
      <TradeSummary
        className="!mt-0"
        receive={outLabel}
        loading={waiting && !!venue && !quoteFailed && !quoteErr && !stalled}
        error={quoteErr || (waiting && (quoteFailed || stalled || !venue) ? (!venue ? "This market is still loading." : address ? "Could not get a quote right now. It retries as you type." : "Could not read the pool right now. Connect a wallet for an exact quote, or try again.") : null)}
        fees={fees}
        minReceived={minLabel}
        slippage={{ bps: slipBps, onChange: (b) => setSlipManual(clampSlippageBps(b)), auto: { active: slipManual === null, label: auto.label, reason: auto.reason, onAuto: () => setSlipManual(null) } }}
      />
      <button type="button" className="btn-primary w-full" disabled={!isConnected || !venue || raw <= 0n || !!busy || (side === "sell" && !!quoteErr)} onClick={go}>
        {busy || (!isConnected ? "Connect a wallet" : side === "buy" ? `Buy $${symbol}` : `Sell $${symbol}`)}
      </button>
      <TradeStatus trade={opt} onDismiss={() => setOpt(null)} />
      </>}
        </>
      )}
    </div>
  );
}
