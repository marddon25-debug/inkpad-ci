"use client";
// Buy or sell one S- stock with ONE Starknet signature (route B, launchpad/docs/STOCK_ROUTE_B_DESIGN.md):
//   buy : pay Starknet USDC -> receive S-<TICKER> (~1 min);   sell: send S-<TICKER> -> receive Starknet USDC (~45 s).
// The quote shows every fee of §10 on its own line, "Minimum you get" (the signed floor) and the expected time.
// Before the wallet opens, this browser re-derives and checks the server's order (lib/client/stocksVerify.ts, R4) and
// keeps a copy of it. After signing, the live status timeline follows the order's §11.3 states. Owner rule: nothing
// shows as bought or sold, and no balance moves, before the success receipt; "Sent" is a status, never a row.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { prefillBuyAmount } from "@/lib/starknet/stockLiquidity";
import { executeStarknet } from "@/lib/client/communityWallets";
import { decimalToRawExact, rawToDecimal, waitStarknetTx } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { useToast } from "@/components/Toast";
import { SpSelect } from "@/components/SpSelect";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { DASH, fmtWei } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { MIN_ORDER_USD6, SN_FEE_WALLET, type RouteBConfig } from "@/lib/starknet/stockRouteB";
import { SN_USDC } from "@/lib/starknet/stockRoute";
import { ETH_REFUND_NOTE } from "@/lib/starknet/stockRouteBFunding";
import { expectLayerswapDeposit } from "@/lib/starknet/signPolicy";
import { STOCK_BALANCES_EVERY_MS, stocksBalancesUrl, stockBalancesStamp, stocksConfirm, stocksQuote, stocksSubmittedSure, type StockQuote } from "@/lib/client/stocksApi";
import { downloadOrder, isCheckFailure, saveOrder, verifyBuy, verifySell, type SavedOrder } from "@/lib/client/stocksVerify";
import { fmtEta, quoteView, signedFloor } from "./quoteLines";
import { etaSeconds } from "./timeline";
import { OrderTracker } from "./StatusTimeline";
import { SLogo } from "./StockList";
import { RemoteImg } from "@/components/TokenAvatar";
import { LOCAL_TOKEN } from "@/lib/coinLogos";
import type { SStock } from "./gate";
import { snHolding, useStarknetBalances } from "@/lib/client/liveBalance";
import { PAY_COINS, needsSwap, payCoin, payCoinsOn, spendableOf, usdcSpentBy, withPaySwap } from "@/lib/starknet/stockPayCoin";
import { payCoinSwap, type PaySwap } from "@/lib/client/stockPayCoin";
import InstantChoice, { instantChoice, instantShown, standardChoice } from "./mintfirst/InstantChoice";

/** STARKStock instant buy (docs/STOCK_MINT_FIRST_DESIGN.md): off unless NEXT_PUBLIC_STARKNET_STOCKS_MINT_FIRST=1. The
 *  standard buy stays the default; instant is asked for only when picked and offered by the server. */
const INSTANT_ON = instantShown();

/** Owner 2026-12-16 "go for pay with strk or other coins": a buy may be paid with STRK, ETH, USDT or WBTC, swapped to
 *  USDC in the same transaction (lib/starknet/stockPayCoin.ts). Off unless NEXT_PUBLIC_STARKNET_STOCKS_PAY_COINS=1. */
const PAY_COINS_ON = payCoinsOn(process.env.NEXT_PUBLIC_STARKNET_STOCKS_PAY_COINS);

type Side = "buy" | "sell";
type Step = "" | "confirm" | "check" | "sign";
const SLIPPAGES = [
  { v: 30, label: "0.3%" },
  { v: 50, label: "0.5%" },
  { v: 100, label: "1%" },
];
const CHIPS = [10, 50, 100, 500];
const SELL_PCTS = [25, 50, 75, 100];
/** Audit L9: the wallet isn't opened (and the user is told to reject an open request) this close to the deadline. */
const SIGN_MARGIN_MS = 5 * 60_000;
const sameSn = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };

interface Holding { address: string; raw: string }

function Leg({ label, right, children }: { label: string; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="rounded-2xl border border-white/[0.07] bg-black/20 px-4 py-3.5 transition focus-within:border-white/25 focus-within:bg-black/30">
      <div className="flex items-center justify-between gap-2 text-[10px] font-semibold uppercase tracking-[0.12em] text-mut"><span>{label}</span>{right}</div>
      <div className="mt-2 flex items-center gap-2">{children}</div>
    </div>
  );
}
/** A pay coin's local logo (owner 2026-12-19: "they all need to be with logos"); a lettered disc only if it fails. */
const CoinLogo = ({ sym, size = 20 }: { sym: string; size?: number }) => (
  <RemoteImg src={(LOCAL_TOKEN as Record<string, string>)[sym] ?? LOCAL_TOKEN.USDC} alt={sym} size={size} className="shrink-0 rounded-full"
    fallback={<span className="grid shrink-0 place-items-center rounded-full bg-[#2775CA] text-[9px] font-bold" style={{ width: size, height: size }}>{sym === "USDC" ? "$" : sym.slice(0, 1)}</span>} />
);
const Pill = ({ text, ticker }: { text: string; ticker?: string }) => (
  <span className="flex shrink-0 items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.06] py-1 pl-1 pr-3 text-[13px] font-semibold text-white">
    {/* owner 2026-12-14: real coin logos everywhere (local file, never a CDN) */}
    {ticker ? <SLogo ticker={ticker} size={20} /> : <CoinLogo sym={text} />}
    {text}
  </span>
);

/** Quote errors that pass by themselves (a provider's rate limit, a moved price): retried quietly first. */
/** Orders tracked at once in the trade box (newest first); older ones stay in "Your orders". */
const ACTIVE_SHOWN = 6;
// 2026-12-15: the server's rate-limit text became "Prices are busy right now: try again in a few seconds." and this
// rule no longer matched it, so the owner saw the error at once. Both wordings are passing states.
export const QUOTE_DEBOUNCE_MS = 250, QUOTE_REFRESH_MS = 10_000;
/** The live-price estimate shown while the exact quote is on its way: the amount at the live price, less about 1%
 *  (the 0.5% fee plus the bridge). Display only, marked with "~"; the exact quote replaces it. */
export function estimateOut(side: "buy" | "sell", amount: bigint, decimals: number, priceUsd: number | null | undefined): string | null {
  if (!priceUsd || !(priceUsd > 0) || !Number.isFinite(priceUsd)) return null;
  const v = side === "buy" ? (Number(amount) / 1e6 / priceUsd) * 0.99 : (Number(amount) / 10 ** decimals) * priceUsd * 0.99;
  if (!(v > 0) || !Number.isFinite(v)) return null;
  return `~${side === "buy" ? v.toPrecision(4) : v.toFixed(2)}`;
}
const TRANSIENT_QUOTE = /retrying|slow down|try again shortly|try again in a few seconds|busy right now|price moved/i;

/** Owner 2026-12-15: the bridge's validators running behind is a wait, not an error. The server still refuses the
 *  order (nothing is built or signed); the box says so calmly, keeps asking, and shows the price when they are back. */
export const BRIDGE_WAIT = /validators .*aren't up to date/i;
export const BRIDGE_WAIT_LONG_MS = 600_000;
/** Owner 2026-12-16 ("Stock trading on Starknet is paused right now. this is showing up again"): the server says this
 *  while the keeper restarts for a release (about 25 s). The same calm wait as the bridge: nothing is built or signed,
 *  the box keeps asking, and the price comes back on its own. The server's rule itself is unchanged. */
export const KEEPER_WAIT = /stock trading on starknet is paused right now/i;
export const updatingWaitText = (sinceMs: number, now = Date.now()) => now - sinceMs > BRIDGE_WAIT_LONG_MS
  ? "Trading has been updating for over 10 minutes. You can keep this open or come back later: nothing was sent."
  : "Trading is updating, usually under a minute. Your price shows here on its own. Nothing is sent until then.";
export const bridgeWaitText = (sinceMs: number, now = Date.now()) => now - sinceMs > BRIDGE_WAIT_LONG_MS
  ? "The bridge has been behind for over 10 minutes. You can keep this open or come back later: nothing was sent."
  : "The bridge is catching up. Your price shows here on its own, usually within a few minutes. Nothing is sent until then.";

export function TradeBox({ stock, config, ack, live, buyMax, priceUsd }: { stock: SStock; config: RouteBConfig; ack: boolean; live: boolean; buyMax?: number; priceUsd?: number | null }) {
  const { t } = useT();
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const [side, setSide] = useState<Side>("buy");
  const [text, setText] = useState("");
  const [slip, setSlip] = useState(50);
  // the liquidity page's "USDC only" step links here with ?amount=<dollars>: it fills the buy box once (then leaves the
  // address, so switching stocks doesn't fill it again). It only types the number: the quote and the order go on as ever.
  useEffect(() => {
    const a = prefillBuyAmount(location.search);
    if (!a) return;
    setSide("buy"); setText(a);
    try { const u = new URL(location.href); u.searchParams.delete("amount"); history.replaceState(history.state, "", u); } catch { /* ignore */ }
  }, []);
  const [quote, setQuote] = useState<{ q?: StockQuote; why?: string; wait?: number; upd?: boolean } | null>(null);
  const [step, setStep] = useState<Step>("");
  // owner 2026-12-14: "no cool down between transactions ... parallel rather than queue": every order signed here is
  // tracked side by side (newest first), and a new trade can start while earlier ones are still on their way
  const [actives, setActives] = useState<{ hash: string; snTx: string; saved: SavedOrder }[]>([]);
  const [reverted, setReverted] = useState<string | null>(null);
  const seq = useRef(0);
  // an order whose floor came out under the minimum on screen: shown, and signed only after a second click (audit M3)
  const asked = useRef<{ key: string; salt: string } | null>(null);

  const inDp = side === "buy" ? 6 : stock.decimals;
  const amount = useMemo(() => { const v = decimalToRawExact(text, inDp); return v && v > 0n ? v : null; }, [text, inDp]);
  const small = side === "buy" && !!amount && amount < MIN_ORDER_USD6;
  // the funding leg's live maximum (Layerswap's limits, USDC direct or through ETH), shown before typing; the quote and
  // the confirm re-check it on the server
  const maxRaw = side === "buy" && typeof buyMax === "number" && Number.isFinite(buyMax) ? BigInt(Math.floor(buyMax * 1e6)) : null;
  const overMax = !!amount && maxRaw !== null && amount > maxRaw;

  // the wallet's USDC and S- balances, read on chain (never moved by this page before a receipt)
  const bal = usePoll<{ holdings: Pick<Holding, "address" | "raw">[]; unknown?: string[] }>(address ? stocksBalancesUrl(address) : null, { every: STOCK_BALANCES_EVERY_MS, enabled: !!address, stamp: stockBalancesStamp });
  const held = (token: string): bigint | null => {
    const d = bal.data;
    if (!d) return null;
    if (d.unknown?.some((u) => sameSn(u, token))) return null;
    const h = d.holdings.find((x) => sameSn(x.address, token));
    return h ? BigInt(h.raw) : 0n;
  };
  const usdcBal = held(SN_USDC), sBal = held(stock.sToken);
  // paying with another coin (behind its flag): that coin's balance, read only while the switch is on
  const [payKey, setPayKey] = useState("USDC");
  const [payOpen, setPayOpen] = useState(false);
  const coin = PAY_COINS_ON && side === "buy" ? payCoin(payKey) : payCoin("USDC");
  const swapping = needsSwap(coin);
  const coinBal = useStarknetBalances(PAY_COINS_ON && side === "buy" && address ? address : null);
  const coinHeld = (c: { token: string }): bigint | null => { const h = snHolding(coinBal.value, c.token); return coinBal.value ? (h ? BigInt(h.raw) : 0n) : null; };
  const coinPx = (() => { const h = snHolding(coinBal.value, coin.token); return h && h.amount > 0 && h.usd ? h.usd / h.amount : null; })();
  /** What the wallet holds of a pay coin, for the Pay with line and its list; unread reads as "-". */
  const payHeld = (c: { key: string; token: string; decimals: number }): string => { const b = c.key === "USDC" ? usdcBal : coinHeld(c); return b === null ? DASH : fmtWei(b, c.decimals); };
  const coinSpend = swapping ? spendableOf(coin, coinHeld(coin)) : null;
  const [payQ, setPayQ] = useState<{ s?: PaySwap; why?: string } | null>(null);
  const [speed, setSpeed] = useState<"instant" | "standard">("standard");
  const payBal = side === "buy" ? (swapping ? coinSpend : usdcBal) : sBal;
  const short = swapping ? !!payQ?.s && coinSpend !== null && payQ.s.inRaw > coinSpend : !!amount && payBal !== null && amount > payBal;

  // a preview quote (no swap is created); the real order is built on the click
  const retries = useRef(0);
  const preview = useCallback(async () => {
    if (!amount || small || !live) { setQuote(null); return; }
    const n = ++seq.current;
    try {
      const q = await stocksQuote({ side, ticker: stock.ticker, amount, slippageBps: slip, snUser: address, instant: INSTANT_ON && side === "buy" });
      if (n === seq.current) { retries.current = 0; setQuote({ q }); }
    } catch (e) {
      if (n !== seq.current) return;
      const why = e instanceof Error ? e.message : "No quote right now.";
      // the bridge is behind: a calm wait (kept from when it began); the 15 s tick asks again until the price is back
      if (BRIDGE_WAIT.test(why)) { setQuote((was) => ({ wait: was?.wait ?? Date.now() })); return; }
      if (KEEPER_WAIT.test(why)) { setQuote((was) => ({ wait: was?.wait ?? Date.now(), upd: true })); return; }
      // 2026-12-14 live: a passing rate limit ("retrying shortly") showed as an error. It now keeps the last price on
      // screen and re-asks in 3 s, at most 3 times in a row, before the trader sees it.
      if (TRANSIENT_QUOTE.test(why) && retries.current < 6) {
        retries.current++;
        setTimeout(() => { if (n === seq.current) void preview(); }, 3_000);
        return;
      }
      // still passing after 6 tries: a price already on screen stays (the 15 s tick asks again); only an empty box says why
      const passing = TRANSIENT_QUOTE.test(why);
      if (passing) retries.current = 0;
      setQuote((was) => (passing && was?.q ? was : { why }));
    }
  }, [amount, small, live, side, stock.ticker, slip, address]);
  // speed (owner 2026-12-15 "make sure quoting price is super fast"): asked 250 ms after typing stops, kept fresh every 10 s
  useEffect(() => { setQuote(null); retries.current = 0; const t0 = setTimeout(() => void preview(), QUOTE_DEBOUNCE_MS); return () => clearTimeout(t0); }, [preview]);
  // 2026-12-19: a hidden tab stops re-quoting (public pages left open shared the price limit with the keeper's trades)
  useEffect(() => { if (step) return; const i = setInterval(() => { if (!document.hidden) void preview(); }, QUOTE_REFRESH_MS); return () => clearInterval(i); }, [preview, step]);
  // paying with another coin: how much of it covers the amount (display; the swap signed is sized and checked again)
  const paySeq = useRef(0), payStart = useRef<bigint | null>(null);
  const hasPx = coinPx !== null;
  const payPreview = useCallback(async () => {
    if (!swapping || !amount || small || !live || !address) { setPayQ(null); return; }
    const n = ++paySeq.current;
    try {
      const s = await payCoinSwap({ coin, buyer: address, need6: amount, slipBps: slip, priceUsd: coinPx, start: payStart.current, quoteOnly: true });
      if (n === paySeq.current) { payStart.current = s.inRaw; setPayQ({ s }); }
    } catch (e) {
      if (n === paySeq.current) setPayQ((was) => (was?.s && TRANSIENT_QUOTE.test((e as Error).message) ? was : { why: e instanceof Error ? e.message : "No price for this coin right now." }));
    }
  }, [swapping, coin.key, amount, small, live, address, slip, hasPx]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setPayQ(null); payStart.current = null; const t0 = setTimeout(() => void payPreview(), QUOTE_DEBOUNCE_MS); return () => clearTimeout(t0); }, [payPreview]);
  useEffect(() => { if (step || !swapping) return; const i = setInterval(() => { if (!document.hidden) void payPreview(); }, QUOTE_REFRESH_MS); return () => clearInterval(i); }, [payPreview, step, swapping]);
  // until the exact quote is back, the live price gives an estimate at once (display only: the order uses the quote)
  const est = !quote?.q && amount && !small ? estimateOut(side, amount, stock.decimals, priceUsd) : null;

  const view = quote?.q ? quoteView(quote.q, stock.decimals) : null;
  const busy = step !== "";

  async function go() {
    if (!conn || !address || !amount) return;
    if (side === "buy" && swapping && !payQ?.s) return; // the coin's price isn't on screen yet: nothing to confirm
    setReverted(null);
    try {
      setStep("confirm");
      const key = `${side}:${stock.ticker}:${amount}:${slip}:${address}`;
      const again = asked.current?.key === key ? asked.current.salt : null;
      asked.current = null;
      let salt = again ?? randomSalt();
      const path = quote?.q?.side === "buy" ? quote.q.funding?.path : undefined;
      // instant only when picked AND offered on the quote on screen (the server checks it all again at confirm)
      const offer = quote?.q?.side === "buy" && quote.q.instant?.ok ? quote.q.instant : null;
      const useInstant = INSTANT_ON && side === "buy" && speed === "instant" && !!offer;
      const ask = () => stocksConfirm({ side, ticker: stock.ticker, amount, snUser: address, salt, slippageBps: slip, ack, path, instant: useInstant });
      // 2026-12-14 live: a passing refusal (rate limit, Layerswap re-quoting a few cents lower) retries once, quietly,
      // as a NEW order (new salt: the refused one may already have a swap). Nothing was signed either way.
      const answer = await ask().catch(async (e: unknown) => {
        if (again || !(e instanceof Error) || !TRANSIENT_QUOTE.test(e.message)) throw e;
        await new Promise((r) => setTimeout(r, 2_000));
        salt = randomSalt();
        return ask();
      });
      // audit M3: what gets signed must not be under "Minimum you get" as it stands on screen. If it is, the new
      // minimum is shown and nothing is signed until the user confirms again (the same order: same salt).
      if (useInstant) {
        // an instant buy promises shares at a firm price, not a floor: they must not be fewer than the offer on screen
        let ok = false;
        try { ok = !!answer.instant && !!offer?.ok && BigInt(answer.instant.shares) * 10_000n >= BigInt(offer.shares) * 9_950n; } catch { ok = false; }
        if (!ok) { void preview(); toast({ kind: "err", text: "The instant price moved: check the new price and confirm again. Nothing was signed." }); return; }
      } else {
      const floor = quote?.q ? signedFloor(quote.q, answer) : null;
      // audit round 2 L-12: the second click is compared too (against the minimum the first ask put on screen)
      if (!floor || floor.moved) {
        if (floor) { setQuote({ q: floor.quote }); asked.current = { key, salt }; }
        toast({ kind: "err", text: "The price moved: check the new minimum and confirm again. Nothing was signed." });
        return;
      }
      // the sheet now shows the ORDER being signed: its floor and its own STARKPad fee (rate and dollars)
      setQuote({ q: floor.quote });
      }
      setStep("check");
      let v = side === "buy"
        ? await verifyBuy({ config, ticker: stock.ticker, amount6: amount, snUser: address, salt, slippageBps: slip, answer, instant: useInstant })
        : await verifySell({ config, ticker: stock.ticker, amount, snUser: address, salt, slippageBps: slip, answer });
      // Starknet audit M3: the STARKPad account signs a Layerswap deposit without asking only when it is exactly the one
      // confirmed here (this browser checked it against Layerswap just above) or under the per-swap cap
      // (the deposit is the transfer right before the watch: on the ETH path a USDC -> ETH swap comes first)
      if (side === "buy") {
        const wi = v.calls.findIndex((c) => c.entry_point === "watch"), watch = v.calls[wi], pay = wi > 0 ? v.calls[wi - 1] : undefined;
        // the STARKPad fee transfer verifyBuy checked first (exact amount, to the fee wallet): signed with the deposit
        const f = v.calls[0], fee = f && wi > 1 && f.entry_point === "transfer" && BigInt(f.calldata[0]) === BigInt(SN_FEE_WALLET) ? BigInt(f.calldata[1]) + (BigInt(f.calldata[2]) << 128n) : undefined;
        if (pay && watch && pay.entry_point === "transfer") expectLayerswapDeposit(address, { token: pay.contract_address, raw: BigInt(pay.calldata[1]) + (BigInt(pay.calldata[2]) << 128n), to: pay.calldata[0], sequence: watch.calldata[0], ...(fee ? { fee, feeToken: f.contract_address } : {}) });
      }
      // paying with another coin: a swap to USDC goes in front of the order (one transaction), sized so its minimum
      // covers every USDC the checked order spends, and checked here before the wallet opens (lib/starknet/stockPayCoin.ts)
      if (side === "buy" && swapping) {
        const need = usdcSpentBy(v.calls);
        const shown = payQ?.s?.inRaw ?? null;
        // at most the amount on screen plus the slippage, and never more than the wallet can spend
        const room = shown !== null ? shown + (shown * BigInt(slip)) / 10_000n : null;
        const maxIn = room !== null && coinSpend !== null ? (room < coinSpend ? room : coinSpend) : room ?? coinSpend;
        let swap: PaySwap;
        try {
          swap = await payCoinSwap({ coin, buyer: address, need6: need, slipBps: slip, priceUsd: coinPx, start: shown, maxIn, quoteOnly: false });
        } catch (e) {
          const m = e instanceof Error ? e.message : "The swap couldn't be checked.";
          toast({ kind: "err", text: /Nothing was signed\.$/.test(m) ? m : `${m} Nothing was signed.` });
          void payPreview();
          return;
        }
        v = { ...v, calls: withPaySwap(swap.calls, v.calls) };
      }
      // kept BEFORE signing: a signed order is never only on our server (design §11.2 step 5)
      const saved: SavedOrder = { hash: answer.hash, side, ticker: stock.ticker, snUser: address, order: answer.order, box: answer.box, homeBox: answer.homeBox, lsSwapId: answer.lsSwapId, at: Date.now() };
      saveOrder(saved);
      setStep("sign");
      // audit L9: an order signed near (or after) its 30-minute deadline arrives too late and is only refunded
      const left = Number(BigInt(answer.order.deadline)) * 1000 - SIGN_MARGIN_MS - Date.now();
      if (!(left > 0)) { toast({ kind: "err", text: "This order is too close to its deadline: start again. Nothing was signed." }); return; }
      const late = setTimeout(() => toast({ kind: "err", text: "This order is close to its deadline: reject the request in your wallet and start again." }), left);
      let snTx: string;
      try { snTx = await executeStarknet(conn, v.calls); } finally { clearTimeout(late); }
      const withTx = { ...saved, snTx };
      saveOrder(withTx);
      setActives((a) => [{ hash: answer.hash, snTx, saved: withTx }, ...a.filter((x) => x.hash !== answer.hash)].slice(0, ACTIVE_SHOWN));
      setText("");
      void stocksSubmittedSure(answer.hash, snTx).catch(() => {});
      if (useInstant) toast({ kind: "ok", text: `Instant: your ${stock.symbol} is sent to your wallet seconds after your payment confirms.` });
      void waitStarknetTx(snTx).then((r) => { if (r.state === "reverted") setReverted(r.reason ? `Your transaction reverted: ${r.reason}. Nothing moved.` : "Your transaction reverted. Nothing moved."); });
    } catch (e) {
      const m = isCheckFailure(e) ? (e as Error).message : walletError(e);
      // refused at the click because the bridge fell behind: the same calm wait, nothing was signed
      if (e instanceof Error && BRIDGE_WAIT.test(e.message)) { setQuote((was) => ({ wait: was?.wait ?? Date.now() })); return; }
      if (e instanceof Error && KEEPER_WAIT.test(e.message)) { setQuote((was) => ({ wait: was?.wait ?? Date.now(), upd: true })); return; }
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled: nothing was sent." : m });
    } finally {
      setStep("");
    }
  }

  const outSym = side === "buy" ? stock.symbol : "USDC";
  const inSym = side === "buy" ? coin.symbol : stock.symbol;
  const label = !live ? "Trading opens soon"
    : step === "confirm" ? "Getting your order..." : step === "check" ? "Checking it in your browser..." : step === "sign" ? t("Confirm in your wallet…")
    : quote?.wait ? (quote.upd ? "Updating..." : "Waiting for the bridge...") : !ack ? "Confirm the notice above" : !amount ? t("Enter an amount") : small ? "Orders start at $5" : side === "buy" && swapping && !payQ?.s ? (payQ?.why ? `Can't pay with ${coin.symbol} right now` : `Getting the ${coin.symbol} price...`) : short ? `Not enough ${inSym}` : side === "buy" ? `Buy ${stock.symbol}` : `Sell ${stock.symbol}`;

  return (
    <div className="space-y-3" data-testid="sn-stocks-b-trade">
      <div className="glass space-y-0 rounded-3xl p-4 sm:p-5">
        <div className="relative grid grid-cols-2 rounded-2xl border border-white/[0.06] bg-black/25 p-1" role="tablist" aria-label="Side">
          <span aria-hidden className={clsx("absolute inset-y-1 left-1 w-[calc(50%-4px)] rounded-xl transition-all duration-300 ease-out",
            side === "buy" ? "translate-x-0 bg-gradient-to-b from-emerald-400/25 to-emerald-500/10 ring-1 ring-emerald-400/30" : "translate-x-full bg-gradient-to-b from-rose-400/25 to-rose-500/10 ring-1 ring-rose-400/30")} />
          {(["buy", "sell"] as const).map((k) => (
            <button key={k} type="button" role="tab" aria-selected={side === k} disabled={busy} onClick={() => { setSide(k); setText(""); }}
              className={clsx("relative z-10 rounded-xl py-2 text-[13px] font-bold tracking-wide transition", side === k ? (k === "buy" ? "text-emerald-200" : "text-rose-200") : "text-mut hover:text-white")}>
              {k === "buy" ? t("Buy") : t("Sell")}
            </button>
          ))}
        </div>

        <div className="mt-3 space-y-1.5">
          <Leg label={t("You pay")} right={address ? (
            <span className="normal-case tracking-normal">
              Balance <span className="num text-fg/80">{payBal === null ? DASH : swapping ? `${fmtWei(payBal, coin.decimals)} ${coin.symbol}` : fmtWei(payBal, inDp)}</span>
              {side === "sell" && payBal !== null && payBal > 0n && <button type="button" disabled={busy} className="ml-1.5 text-acc hover:underline" onClick={() => setText(rawToDecimal(payBal, inDp))}>Max</button>}
            </span>
          ) : null}>
            <input value={text} onChange={(e) => setText(e.target.value)} inputMode="decimal" placeholder="0.0" disabled={busy} aria-label="Amount" data-testid="sn-stocks-b-amount"
              className="min-h-11 min-w-0 flex-1 bg-transparent font-mono text-[26px] font-semibold tabular-nums text-white outline-none placeholder:text-white/20" />
            {PAY_COINS_ON && side === "buy" ? (
              // owner 2026-12-19: the coin picker sits where USDC is named ("the token picker where usdc is mentioned"),
              // USDC by default, every coin with its logo; a tap opens the list under the box
              <button type="button" aria-haspopup="listbox" aria-expanded={payOpen} aria-label="Pay with" disabled={busy} onClick={() => setPayOpen((o) => !o)} data-testid="sn-stocks-b-paywith-open"
                className="flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.06] py-1 pl-1 pr-2.5 text-[13px] font-semibold text-white transition hover:border-white/25">
                <CoinLogo sym={coin.symbol} />
                {coin.symbol}
                <span aria-hidden className={clsx("text-[10px] text-mut transition-transform", payOpen && "rotate-180")}>▾</span>
              </button>
            ) : <Pill text={side === "buy" ? "USDC" : inSym} ticker={side === "sell" ? stock.ticker : undefined} />}
          </Leg>
          <Leg label={t("You receive")}>
            <span className={clsx("min-w-0 flex-1 truncate font-mono text-[26px] font-semibold tabular-nums", view ? "text-white/80" : "text-white/25")}>{view ? view.expected : est ?? "0.0"}</span>
            <Pill text={outSym} ticker={side === "buy" ? stock.ticker : undefined} />
          </Leg>
        </div>

        {PAY_COINS_ON && side === "buy" && (
          // pay with: USDC (as before) or a coin swapped to USDC in the same transaction. Owner 2026-12-19 ("it needs to be
          // on usdc, people can choose from them there .. without showing this"): the list opens from the You pay pill.
          <div className="relative" data-testid="sn-stocks-b-paywith">
            {payOpen && (
              <div role="listbox" aria-label="Pay with" className="absolute inset-x-0 z-20 mt-1 rounded-xl border border-white/[0.1] bg-[#0c0c2e] p-1 shadow-[0_18px_40px_-18px_rgba(0,0,0,.8)]">
                {PAY_COINS.map((c) => (
                  <button key={c.key} type="button" role="option" aria-selected={coin.key === c.key} onClick={() => { setPayKey(c.key); setPayOpen(false); }}
                    className={clsx("flex min-h-11 w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left hover:bg-white/[0.05]", coin.key === c.key ? "text-emerald-300" : "text-white/85")}>
                    <span className="flex items-center gap-2 text-[13px] font-semibold"><CoinLogo sym={c.symbol} size={22} />{c.symbol}</span>
                    <span className="num truncate text-[11px] text-mut">{address ? payHeld(c) : ""}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {side === "buy" && (
          <div className="mt-2 grid grid-cols-4 gap-1.5">
            {CHIPS.map((v) => (
              <button key={v} type="button" disabled={busy} onClick={() => setText(String(v))}
                className="rounded-xl border border-white/[0.07] bg-white/[0.025] py-2 font-mono text-[12px] font-semibold text-white/75 transition hover:border-white/20 hover:text-white active:scale-95">${v}</button>
            ))}
          </div>
        )}
        {side === "sell" && payBal !== null && payBal > 0n && (
          <div className="mt-2 grid grid-cols-4 gap-1.5" data-testid="sn-stocks-b-pct">
            {SELL_PCTS.map((v) => (
              <button key={v} type="button" disabled={busy} onClick={() => setText(rawToDecimal(v === 100 ? payBal : (payBal * BigInt(v)) / 100n, inDp))}
                className="rounded-xl border border-white/[0.07] bg-white/[0.025] py-2 font-mono text-[12px] font-semibold text-white/75 transition hover:border-white/20 hover:text-white active:scale-95">{v === 100 ? "Max" : `${v}%`}</button>
            ))}
          </div>
        )}
        {side === "buy" && maxRaw !== null && (
          <p className={clsx("mt-1.5 px-1 text-[11px]", overMax ? "text-warn" : "text-mut")} data-testid="sn-stocks-b-max">
            {maxRaw < MIN_ORDER_USD6 ? "Buys are paused right now." : `Max per buy right now: $${(Number(maxRaw) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })}`}
          </p>
        )}

        <div className="mt-3 flex items-center justify-between gap-2 text-[11px] text-mut">
          <span>One signature · {fmtEta(etaSeconds(side))}</span>
          <SpSelect label={t("Max slippage")} prefix="Slippage:" value={slip} options={SLIPPAGES} onChange={setSlip} compact />
        </div>

        <div className="mt-2" data-testid="sn-stocks-b-quote">
          {small ? <p className="px-1 text-[12px] text-warn">Orders start at $5.</p>
            : quote?.wait ? (
              <p className="flex items-start gap-2 rounded-xl border border-amber-400/20 bg-amber-400/[0.04] px-3 py-2.5 text-[12px] text-amber-100/90" data-testid="sn-stocks-b-bridge-wait">
                <span aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-amber-300/70 border-t-transparent" />
                {quote.upd ? updatingWaitText(quote.wait) : bridgeWaitText(quote.wait)}
              </p>
            )
            : quote?.why ? <p className="px-1 text-[12px] text-warn">{quote.why}</p>
            : view ? (
              <div className="space-y-1 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2.5 text-[12px]">
                <Row k={t("Minimum you get")} v={view.minimum} strong testid="sn-stocks-b-min" />
                <Row k="Expected" v={view.expected} />
                <Row k={t("Arrives in")} v={view.eta} testid="sn-stocks-b-eta" />
                <Row k="All-in price" v={view.rate} />
                {/* the fee lines fold away: the numbers that decide a trade stay on top (no-scroll order surface) */}
                <details className="group border-y border-white/[0.06] py-1" data-testid="sn-stocks-b-fees">
                  <summary className="flex cursor-pointer list-none items-center justify-between text-mut hover:text-fg"><span>Fees and details</span><span className="transition group-open:rotate-180" aria-hidden>▾</span></summary>
                  <div className="mt-1 space-y-1">
                    {view.lines.map((l) => <Row key={l.key} k={l.label} v={l.value} title={l.hint} testid={`sn-stocks-b-fee-${l.key}`} />)}
                  </div>
                </details>
                {swapping && (
                  <div className="border-t border-white/[0.06] pt-1" data-testid="sn-stocks-b-paycoin">
                    {payQ?.s ? (
                      <>
                        <Row k={`You pay in ${coin.symbol}`} v={`about ${fmtWei(payQ.s.inRaw, coin.decimals)} ${coin.symbol}`} strong />
                        {/* owner 2026-12-16: the normal swap fee applies when paying with a coin, shown before signing */}
                        {(() => { const f = swapFeeView(payQ.s, coin); return f ? <Row k={`Swap fee (${f.pct})`} v={f.amount} testid="sn-stocks-b-swapfee" /> : null; })()}
                        <p className="text-[11px] text-mut">Swapped to at least {fmtWei(payQ.s.minimum, 6)} USDC in the same transaction. Any USDC left over stays in your wallet.</p>
                      </>
                    ) : payQ?.why ? <p className="text-[11px] text-warn">{payQ.why}</p> : <p className="text-[11px] text-mut">Getting the {coin.symbol} price...</p>}
                  </div>
                )}
                {INSTANT_ON && quote?.q?.side === "buy" && quote.q.instant && (() => {
                  const qb = quote.q as Extract<StockQuote, { side: "buy" }>, ins = qb.instant!;
                  let std = null as ReturnType<typeof standardChoice> | null, fast = null as ReturnType<typeof instantChoice> | null;
                  try { const e = BigInt(qb.expect); if (e > 0n && amount) std = standardChoice({ px6: (amount * 10n ** BigInt(stock.decimals)) / e, minShares: BigInt(qb.min), decimals: stock.decimals }); } catch { std = null; }
                  try { if (ins.ok) fast = instantChoice({ firmPx6: BigInt(ins.firmPx6), shares: BigInt(ins.shares), decimals: stock.decimals }); } catch { fast = null; }
                  if (!std) return null;
                  return <div className="border-t border-white/[0.06] pt-2"><InstantChoice instant={fast} standard={std} picked={fast ? speed : "standard"} onPick={setSpeed} reason={ins.ok ? undefined : ins.reason} /></div>;
                })()}
                <p className="text-[11px] text-mut">If it can&apos;t fill: {view.ifNotFilled}</p>
                {quote?.q?.side === "buy" && quote.q.funding?.path === "eth" && <p className="text-[11px] text-warn" data-testid="sn-stocks-b-eth-refund">{ETH_REFUND_NOTE}</p>}
              </div>
            ) : amount && live ? <p className="px-1 text-[12px] text-mut">{t("Getting the price…")}</p> : null}
        </div>

        {!conn ? <div className="mt-4"><StarknetConnect /></div> : (
          <button type="button" onClick={() => void go()} data-testid="sn-stocks-b-go" disabled={!live || busy || !ack || !amount || small || short || !view}
            className={clsx("relative mt-4 flex w-full items-center justify-center gap-2 overflow-hidden rounded-2xl py-3.5 text-[15px] font-bold tracking-wide transition active:scale-[0.99] disabled:cursor-not-allowed disabled:bg-white/[0.05] disabled:text-white/35",
              side === "buy" ? "bg-gradient-to-b from-emerald-400 to-emerald-600 text-[#04160e] hover:brightness-110" : "bg-gradient-to-b from-rose-400 to-rose-600 text-white hover:brightness-110")}>
            {busy && <span aria-hidden className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" />}
            {label}
          </button>
        )}
      </div>

      {reverted && <p className="rounded-xl border border-red-400/30 bg-red-400/[0.06] px-3 py-2 text-[12px] text-red-200">{reverted}</p>}
      {actives.map((o) => (
        <div key={o.hash} className="glass space-y-2 rounded-3xl p-4 sm:p-5" data-testid="sn-stocks-b-active">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[13px] font-semibold">{o.saved.side === "buy" ? `Buying S-${o.saved.ticker}` : `Selling S-${o.saved.ticker}`}</p>
            <button type="button" className="text-[11px] text-acc hover:underline" onClick={() => downloadOrder(o.saved)}>Download your order</button>
          </div>
          <OrderTracker hash={o.hash} symbol={`S-${o.saved.ticker}`} onFinal={() => void bal.refresh()} onStep={() => void bal.refresh()} />
        </div>
      ))}
    </div>
  );
}

/** The swap's own fee when paying with a coin, from the planner's figures: in the coin when taken from the input, in
 *  USDC when taken from the output; its rate as a share of that side. null = no fee. */
export function swapFeeView(s: { feeRaw: bigint; feeOn: "input" | "output" | null; inRaw: bigint; expected: bigint }, c: { symbol: string; decimals: number }): { pct: string; amount: string } | null {
  if (!(s.feeRaw > 0n)) return null;
  const onOut = s.feeOn === "output";
  const base = onOut ? s.expected + s.feeRaw : s.inRaw;
  if (!(base > 0n)) return null;
  const bp = Number((s.feeRaw * 10_000n + base / 2n) / base);
  return { pct: `${(bp / 100).toFixed(bp % 100 ? (bp % 10 ? 2 : 1) : 0)}%`, amount: onOut ? `${fmtWei(s.feeRaw, 6)} USDC` : `${fmtWei(s.feeRaw, c.decimals)} ${c.symbol}` };
}

function Row({ k, v, strong, title, testid }: { k: string; v: string; strong?: boolean; title?: string; testid?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3" title={title} data-testid={testid}>
      <span className={strong ? "font-semibold text-fg" : "text-mut"}>{k}</span>
      <span className={clsx("num text-right", strong ? "font-semibold text-fg" : "text-white/90")}>{v}</span>
    </div>
  );
}

function randomSalt(): string {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  b[0] |= 1; // never zero
  return `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;
}
