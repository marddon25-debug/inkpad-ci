"use client";
// INK's own trade box: ETH for any token on Ink, and back. It stands on the trade engine in lib/inkpad/swap/: one question
// to a node plays the whole trade for this very wallet, the press puts that same trade to the wallet, and the receipt is
// read while the block is still being built.
//
// What it says is only what is known. A figure is a played trade; a trade is done when its receipt says so; and "not known
// yet" is never told as failed, with a button beside it that would buy a second time.
//
// The parts around it (InkTradeDock, typing.ts, the browser tests) find it by #trade-panel, #trade-amount,
// [data-ink-trade-go] and the "trade:side" event.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import clsx from "clsx";
import { useAccount } from "wagmi";
import type { Address, Hex } from "viem";
import { AntiSnipeBuyNotice } from "@/components/AntiSnipePanel";
import { ConnectWallet } from "@/components/ConnectWallet";
import { Close, Info } from "@/components/icons";
import { useToast } from "@/components/Toast";
import { TradeSummary, type SummaryDetail } from "@/components/TradeSummary";
import { bpsLabel } from "@/lib/appFee";
import { autoSlippage } from "@/lib/autoSlippage";
import { useSnipeNow } from "@/lib/client/padAntiSnipe";
import { nameNode } from "@/lib/client/walletWriteGuard";
import { reportTrade } from "@/lib/client/referral";
import { warmSend } from "@/lib/client/sending";
import type { RelayQuote } from "@/lib/client/relay";
import { clampSlippageBps } from "@/lib/client/tradeConsts";
import { bumpLiveTick } from "@/lib/client/useLiveTick";
import { netMinOut } from "@/lib/feeRouter";
import { fmtAmount, fmtWei } from "@/lib/format";
import { dollars } from "@/lib/inkpad/dollars";
import { paidLine } from "@/lib/inkpad/brought";
import { payable, payFrom } from "@/lib/inkpad/funds";
import { widestStep } from "@/lib/inkpad/liveQuote";
import { INKPAD, inkReferralsOn } from "@/lib/inkpad/site";
import { gasRoom } from "@/lib/inkpad/spend";
import { asTyped, feesOf, guessOf, noFigure, refusedByOwner, saidOf, unitsTyped, type Said, type Typed } from "@/lib/inkpad/swap/box";
import { siteFeeNow, soldAgain, soldAgainNow, trade, unwrap, type Quote, type Side, type Traded } from "@/lib/inkpad/swap/client";
import { carried, carriedUsd, covers, instead, lossLine, lossPress, weigh, type Beside, type Weighed } from "@/lib/inkpad/swap/loss";
import { tooSoon } from "@/lib/inkpad/twice";
import { carriedFor, isNotSeenYet, moved } from "@/lib/inkpad/swap/receipt";
import { routeId, type Route } from "@/lib/inkpad/swap/route";
import { inPool } from "@/lib/inkpad/swap/sim";
import { inkReceipt } from "@/lib/inkpad/swap/wait";
import { newTrade, stepNow, tellPlan, TRADE_STEP, type Step } from "@/lib/inkpad/tradeStep";
import { inkUnwrapAmount } from "@/lib/inkpad/unwrap";
import type { AntiSnipeQuote } from "@/lib/padAntiSnipeMath";
import { originKey, RELAY_ORIGINS, type RelayOrigin } from "@/lib/relayBuy";
import { inkChain, inkTxUrl } from "./inkChain";
import { INK_GAS, InkGetEth, InkNeedGas } from "./InkGetEth";
import { InkPayWith } from "./InkPayWith";
import { INK_ORIGINS, useInkFunds } from "./useInkFunds";
import { paidUrl, useInkPayFrom } from "./useInkPayFrom";
import { useInkPurse } from "./useInkPurse";
import { useInkQuote } from "./useInkQuote";
import { useDefaultSource, useRelayServes } from "./useInkRelay";
import { useTradeStep } from "./useTradeStep";

const COIN = "ETH", SLIP_KEY = "ink.slippage", PARTS = [25, 50, 75, 100] as const;
/** A trade that moves the price more than this says so, and so does a slippage picked by hand that is wider. */
const HIGH_IMPACT_BPS = 500;
/** A slippage picked by hand that is wider than this is for one trade: it stood for the whole visit, and the next buy went out with it. */
const WIDE_BPS = 1_000;
/** The typed amount is bought and sold again on the chain after the typing has rested this long, and once more every minute. */
const WHOLE_REST_MS = 400, WHOLE_LAP_MS = 60_000;
/** A wallet that has not answered for this long: there is a way to stop waiting for it. */
const LATE_MS = 15_000;
/** Nothing seen of a trade that was sent: it is looked for this much longer, without holding the button. */
const LOOK_ON_MS = 600_000;

export interface InkTradeBoxProps {
  token: Address; symbol: string; decimals?: number; /** tokens that exist, for the share of them; 0 = not known */ supply?: number;
  /** ETH for one token as the page has it; 0 = not known */ price: number; /** dollars for one ETH; 0 = not known */ ethUsd: number;
  /** the ways from ETH to it; null = still being read */ ways: readonly Route[] | null;
  /** launched here: the creator's tax and the one of its first minutes are known, and it can be paid for from another chain */ own?: boolean; taxBps?: number; antiSnipe?: AntiSnipeQuote;
  /** how far its price jumped between two trades just now, in hundredths of a percent, for Auto slippage */ stirBps?: number;
  /** why it cannot be bought; what somebody holds of it can still be sold */ closed?: string;
  /** where it is really traded, when that is not the pad: its main pool, whose price `price` is, and the name of the place */ main?: { pool: string; /** who holds it, when that is not the pool itself */ at?: string; place: string };
  /** what a small buy and the sale right after it left of the money by this way, 0 to 1; null = not known */ back?: (way: Route) => number | null;
  /** a trade landed: this one, or (paid from another chain) one that is not known in detail */ onDone: (t: Traded | null) => void;
  /** its curve has closed: the ways are to be read again */ onGone?: () => void;
}

/** Whether the box is on the screen: what stands in it is not said a second time in a pop-up. */
const inSight = (): boolean => { const b = document.getElementById("trade-panel")?.getBoundingClientRect(); return !!b && b.height > 0 && b.bottom > 80 && b.bottom - 60 < window.innerHeight; };

const Wheel = () => <span aria-hidden className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent" />;

/** What became of the trade, under its button, until it is read. */
function Told({ said, url, onClose }: { said: Said; url: string; onClose: () => void }) {
  return (
    <div role="status" aria-live="polite" data-ink-told={said.kind} className={clsx("ink-told", said.kind === "err" && "ink-told-no")}>
      <Info size={14} aria-hidden className="mt-0.5 shrink-0" />
      <span className="min-w-0 flex-1 break-words">{said.text}{url ? <>{" "}<a href={url} target="_blank" rel="noopener noreferrer" className="tap whitespace-nowrap font-semibold underline underline-offset-2">View it</a></> : null}</span>
      <button type="button" onClick={onClose} aria-label="Dismiss" className="ink-told-x"><Close size={13} aria-hidden /></button>
    </div>
  );
}

export function InkTradeBox({ token, symbol, decimals = 18, supply = 0, price, ethUsd, ways, own = false, taxBps = 0, antiSnipe, stirBps = 0, closed = "", main, back, onDone, onGone }: InkTradeBoxProps) {
  const cfg = inkChain(), chainId = INKPAD.chainId, toast = useToast();
  const { address, isConnected } = useAccount();
  const who = isConnected ? (address as Address | undefined) : undefined;
  const [side, setSide] = useState<Side>("buy"), [typed, setTyped] = useState<Typed>({ text: "" });
  const buy = side === "buy", mine = `$${symbol}`;

  const curve = ways?.[0]?.via === "curve"; // (the one market that takes ETH in its token form, and pays in it: a pool is paid and pays in ETH itself)
  useEffect(() => { void siteFeeNow().catch(() => {}); }, []); // (read ahead: the first figure needs it)
  useEffect(() => { if (who) nameNode(chainId); const t = window.setTimeout(warmSend, who ? 0 : 3_000); return () => window.clearTimeout(t); }, [who, chainId]); // (the first press needs both)

  const { purse, changed, again: readPurse } = useInkPurse(token, who);
  const room = purse ? gasRoom(purse.gas * 2n) : 0n;
  const money = purse ? purse.eth + (curve ? purse.weth : 0n) : 0n, free = purse ? (purse.eth > room ? purse.eth - room : 0n) + (curve ? purse.weth : 0n) : 0n;

  // "Pay with": ETH on Ink, or a coin on another chain, brought over in the same step (pad tokens)
  const relayOk = useRelayServes(chainId), usual = useDefaultSource(chainId, relayOk);
  const [picked, setPicked] = useState<string | null>(null), [asking, setAsking] = useState(false), [paid, setPaid] = useState(0);
  const pure = own && ways?.length === 1 && (ways[0].via === "curve" || (ways[0].via === "uni" && ways[0].hops.length === 1)); // (Relay runs the pad's own buy, which takes ETH)
  const from = buy && pure && relayOk ? RELAY_ORIGINS.find((o) => originKey(o) === (picked ?? usual)) ?? null : null;

  // the amount. A sale typed a hair above the balance is the balance: a page shows fewer digits than there are
  const raw = unitsTyped(typed, buy ? 18 : decimals), held = purse?.held ?? 0n;
  const amount = !buy && purse && raw > held && raw <= held + held / 10_000n ? held : raw;
  const short = !buy && !!purse && amount > held;
  const [run, setRun] = useState<{ stopped: boolean } | null>(null), busy = !!run;
  // (paid from another chain a curve is bought straight from the pad, without the site's fee: played with what makes up for it)
  const straight = !!from && curve, feeBps = useRef(30), asked = straight ? (amount * 10_000n) / BigInt(10_000 - feeBps.current) : amount;
  const shut = buy && !!closed, deal = useMemo(() => (asked > 0n && !shut ? { side, amount: asked, who: from ? undefined : who, short } : null), [side, asked, who, short, from, shut]);
  const { quote, exact, no, steps, again, soon, coming, take: show } = useInkQuote(ways, deal, busy);
  if (quote) feeBps.current = quote.fee.bps;

  // slippage: Auto from what this trade moves and how restless the price is, or the visitor's own for this token (the wide
  // one that a hard trade needed is not the next token's)
  const [slip, setSlip] = useState<{ auto: boolean; bps: number }>({ auto: true, bps: 100 }), slipKey = `${SLIP_KEY}:${token.toLowerCase()}`;
  useEffect(() => { let s = 0; try { s = Number(sessionStorage.getItem(slipKey)) || 0; } catch { /* a private window */ } setSlip(s > 0 ? { auto: false, bps: clampSlippageBps(s) } : { auto: true, bps: 100 }); }, [slipKey]);
  const pickSlip = (bps: number | null) => { setSlip((s) => (bps === null ? { ...s, auto: true } : { auto: false, bps: clampSlippageBps(bps) })); try { sessionStorage.setItem(slipKey, bps === null || bps > WIDE_BPS ? "auto" : String(clampSlippageBps(bps))); } catch { /* a private window */ } };
  /** A trade went through: the wide slippage it was given ends with it. */
  const once = () => setSlip((s) => (!s.auto && s.bps > WIDE_BPS ? { auto: true, bps: 100 } : s));
  const autoOf = (q: Quote | null) => autoSlippage({ impactBps: q ? q.impactBps : 0, volatilityBps: Math.max(widestStep(steps, Date.now()), stirBps), taxInQuote: true }), auto = autoOf(quote);
  const slipOf = (autoBps: number) => (slip.auto ? Math.max(autoBps, from ? 100 : 0) : slip.bps), slippageBps = slipOf(auto.bps); // (a payment takes seconds longer from another chain)

  // what arrives: this amount's own played trade; for the moment until that is in, the last one's curve
  const out = exact ? quote!.out : guessOf(quote && { ...quote, amount: quote.used }, asked), least = out && out > 0n ? netMinOut(out, slippageBps) : 0n;
  const [outUnit, outDecimals] = buy ? [mine, decimals] : [COIN, 18];
  const snipe = useSnipeNow(buy ? antiSnipe : undefined, chainId, token, address);
  const fees = quote && amount > 0n ? feesOf(quote.feesBps === null || !straight ? quote.feesBps : quote.feesBps - quote.fee.bps, straight || quote.route.via === "v2" ? 0 : quote.fee.bps, { creatorBps: taxBps, openingBps: snipe?.premiumBps, own }) : null;
  const share = supply > 0 && out ? (Number(buy ? out : amount) / 10 ** decimals / supply) * 100 : 0;
  const details: SummaryDetail[] = quote && amount > 0n ? [
    { label: "Price impact", value: quote.impactBps === null ? "-" : bpsLabel(quote.impactBps), warn: (quote.impactBps ?? 0) > HIGH_IMPACT_BPS },
    ...(share > 0 ? [{ label: buy ? "Share of supply" : "Share of supply sold", value: `${share < 0.01 ? "<0.01" : share.toFixed(share < 1 ? 3 : 2)}%` }] : []),
  ] : [];
  // the end of a curve, or of a pool's money: it takes only so much more
  const most = buy && exact && quote!.used < asked ? quote!.used : null, onCurve = quote?.route.via === "curve";

  const toll = purse && quote ? quote.gas * purse.gas : 0n;
  const lacks = !!purse && !from && (buy ? (most ?? amount) > 0n && (most ?? amount) + toll > money : short);
  const wantsGas = !buy && !!purse && purse.eth === 0n && held > 0n;

  // what the wallet holds on other chains, asked once it matters
  const needy = buy && !!purse && (lacks || money === 0n);
  const funds = useInkFunds(relayOk ? address : undefined, buy ? asking || needy || !!from : wantsGas, paid);
  const there = from ? funds.get(originKey(from)) ?? null : null;
  const other = needy && !from && pure ? payFrom(INK_ORIGINS, funds, amount, ethUsd) : wantsGas ? payFrom(INK_ORIGINS, funds, INK_GAS, ethUsd) : null;

  // 25%, 50%, 75%, Max: exact amounts behind a short text
  const part = (p: number): bigint => {
    if (from) return payable(from, there ?? 0n, p, ethUsd);
    if (!buy) return (held * BigInt(p)) / 100n;
    const want = (money * BigInt(p)) / 100n;
    return want < free ? want : free;
  };
  const nothing = isConnected && (from ? there !== null : !!purse) && part(100) === 0n;
  const take = (p: number) => { const exactly = part(p); setTyped({ text: asTyped(exactly, buy ? 18 : decimals), exact: exactly }); };
  const lit = useRef(side);
  lit.current = side;
  const turn = useCallback((s: Side) => { if (s !== lit.current) setTyped({ text: "" }); setSide(s); }, []); // (the side that is lit already keeps what was typed)
  useEffect(() => {
    const on = (e: Event) => { const s = (e as CustomEvent).detail; if (s === "buy" || s === "sell") turn(s); };
    window.addEventListener("trade:side", on);
    return () => window.removeEventListener("trade:side", on);
  }, [turn]);
  const latest = useRef(typed);
  latest.current = typed;

  // ---------------------------------------------------------------------------------------------------------- the press
  const [told, setTold] = useState<Said | null>(null), alive = useRef(true), running = useRef(run);
  running.current = run;
  useEffect(() => { setTold(null); }, [token, who]);
  // (words about something that was never sent are over once another amount stands there; those about one that went out stay)
  useEffect(() => { setTold((x) => (x && !x.hash && !x.url && !x.sent ? null : x)); }, [typed.text, side, picked]);
  // (when this box is gone, another token's may stand in its place: then it is told in a pop-up, with the token's name)
  const tell = useCallback((said: Said) => { const here = alive.current; if (here && said.stays) setTold(said); if (!here || !said.stays || !inSight()) toast({ kind: said.kind, text: here ? said.text : `${mine}: ${said.text}` }); }, [mine, toast]);
  const waiting = useTradeStep(busy);
  useEffect(() => { alive.current = true; return () => { alive.current = false; if (running.current) running.current.stopped = true; }; }, []); // (and the wallet is not asked for this one any more)
  const done = useRef(onDone);
  done.current = onDone;

  const landedNow = useCallback((t: Traded) => {
    const block = Number(t.receipt.blockNumber), bought = t.side === "buy";
    // (a curve pays wrapped ETH; what a buy took of it and of ETH itself is read a moment later)
    changed(bought ? { eth: -t.eth, weth: 0n, held: t.tokens, block } : { eth: t.wrapped ? 0n : t.eth, weth: t.wrapped ? t.eth : 0n, held: -t.tokens, block });
    bumpLiveTick();
    const back = t.back.map((b) => (b.symbol ? ` ${fmtWei(b.amount, b.decimals ?? 18, b.symbol)} came back.` : " A part came back in another coin.")).join("");
    toast({ kind: "ok", text: `${bought ? "Bought" : "Sold"} ${fmtWei(t.tokens, decimals)} ${mine} · confirmed${back ? `.${back}` : ""}` });
    done.current(t);
    if (inkReferralsOn()) void reportTrade({ trader: t.who, chain: INKPAD.chainKey, quoteSymbol: COIN, volume: Number(t.eth) / 1e18, txHash: t.hash });
  }, [changed, decimals, mine, toast]);

  // paid from another chain: what it costs there, the payment, and what became of it
  const far = useInkPayFrom({
    token, symbol, from, who, amount: most === null ? amount : 0n, least: exact ? least : 0n, gas: !!purse && purse.eth < INK_GAS / 10n, tell,
    onBought: () => { setYes(null); once(); toast({ kind: "ok", text: `Bought ${mine} · confirmed` }); setTyped((t) => (t.text === paidText.current ? { text: "" } : t)); setPaid((n) => n + 1); readPurse(); bumpLiveTick(); done.current(null); },
  });
  const paidText = useRef(""); // (an amount typed since then stays)

  // What this trade loses beyond the price, and what the visitor said to that (lib/inkpad/swap/loss.ts): a buy that would lose half
  // or more is not sent, and one that loses a lot goes out on a second press
  const aside = (q: Quote): boolean => !!main && !inPool(q.route, main); // (it goes through another pool than the token's main one)
  const beside = (q: Quote): Beside => ({
    // (the price on the page is a moment old: it counts where the trade goes through another pool, or where nothing else tells the loss)
    price: price > 0 && (q.impactBps === null || aside(q)) ? price * 10 ** (18 - decimals) : undefined,
    back: back?.(q.route), usd: ethUsd,
  });
  // (a token from elsewhere: this very amount is bought and sold again on the chain once the typing has rested for a moment, so that the
  // press need not wait for it)
  const [, heard] = useReducer((n: number) => n + 1, 0), figure = useRef(quote), wholeId = quote && exact && buy && !own && !shut ? `${routeId(quote.route)}:${quote.used}` : "";
  figure.current = quote;
  useEffect(() => {
    if (!wholeId || busy) return;
    let dead = false;
    const look = () => { const q = figure.current; if (q && document.visibilityState !== "hidden") void soldAgain(q, WHOLE_LAP_MS / 2).then(() => { if (!dead) heard(); }); };
    const first = window.setTimeout(look, WHOLE_REST_MS), lap = window.setInterval(look, WHOLE_LAP_MS);
    return () => { dead = true; window.clearTimeout(first); window.clearInterval(lap); };
  }, [wholeId, busy]);
  const known: Beside | null = quote && exact && amount > 0n && !shut ? { ...beside(quote), whole: soldAgainNow(quote), carryBps: from && far.quote ? carried(far.quote) : 0 } : null;
  const loss: Weighed | null = known ? weigh(quote!, known) : null;
  // what loses too much for its size alone: the largest amount that would go out on one press, a tap away
  const fits = loss && known ? instead(loss, quote!, known) : 0n, tight = fits > 0n && fits < amount ? fits : 0n;
  const taps = useRef(0), [yes, setYes] = useState<{ to: string; bps: number | null; at: number } | null>(null), deal0 = `${token}:${who}:${side}:${amount}:${from ? originKey(from) : ""}`;
  const agreed = yes?.to === deal0 ? yes.bps : undefined, blocked = loss?.verdict === "stop", sure = loss?.verdict === "ask" && covers(agreed, loss);
  /** Whether this press may go on. The first one on a trade that loses a lot only agrees to it: the button then says so. */
  const minded = (): boolean => {
    if (!loss || loss.verdict === "fine") return true; // (no figure yet: the trade looks for itself before the wallet opens)
    if (sure) return !tooSoon(taps, yes!.at);
    if (!blocked) setYes({ to: deal0, bps: loss.bps, at: Date.now() });
    return false;
  };
  const cost = from && far.quote ? BigInt(far.quote.in.amount) : null;
  const away = !!from && there !== null && (cost !== null ? cost > there : from.symbol === COIN && amount > there);
  const late = useLate(busy || !!far.busy, !!far.busy);

  /** Sent, and nobody has seen it yet: looked for quietly, and told when it turns up. `step`: it was one before the trade. */
  const lookOn = useCallback((hash: Hex, was: Side, wallet: Address, step?: Step) => {
    inkReceipt(hash, { giveUpMs: LOOK_ON_MS }).then((r) => {
      const m = moved(r, token, wallet), landed = r.status === "success", did = was === "buy" ? "bought" : "sold", press = was === "buy" ? "Buy" : "Sell", say = (kind: Said["kind"], text: string) => toast({ kind, text: alive.current ? text : `${mine}: ${text}` });
      const ok = !step && landed && (was === "buy" ? m.got > 0n : m.gave > 0n);
      if (ok) toast({ kind: "ok", text: `${was === "buy" ? "Bought" : "Sold"} ${mine} · confirmed` });
      else if (step && landed && (r.from.toLowerCase() === wallet.toLowerCase() || carriedFor(r, wallet))) say("info", `${step === "wrap" ? "Your ETH is ready." : "The step before the trade is confirmed."} Press ${press} again.`);
      else say("err", `The ${step ? "step before the trade" : "trade"} was turned back on Ink. Nothing was ${did}.`);
      if (alive.current) setTold((x) => (x?.hash === hash ? null : x));
      readPurse(); bumpLiveTick();
      if (ok) done.current(null);
    }, () => { /* it stands under the button already */ });
  }, [token, mine, toast, readPurse]);

  /** What a curve has paid, or what a buy on one has set aside, into the wallet's ETH. */
  async function toEth(wad: bigint, mineRun: { stopped: boolean }) {
    try { const r = await unwrap(wad, () => mineRun.stopped); changed({ eth: wad, weth: -wad, held: 0n, block: Number(r.blockNumber) }); }
    catch (e) {
      const said = saidOf(e, "sell");
      // (the wallet's own no needs no words: the amount stands under the button, with a way to do it later)
      if (said && !refusedByOwner(e) && alive.current) tell(said);
      readPurse();
    }
  }
  async function unwrapNow() {
    if (busy || !purse?.weth) return;
    const mineRun = { stopped: false };
    setTold(null); newTrade(); tellPlan(["unwrap"]); setRun(mineRun);
    try { await toEth(purse.weth, mineRun); } finally { if (alive.current) setRun((r) => (r === mineRun ? null : r)); }
  }

  // The least that stood on the page as the finger came down: the figure may still change under it, the promise does not.
  const saw = useRef<{ side: Side; amount: bigint; least: bigint } | null>(null), promised = exact && !quote!.lent && (most === null || !onCurve);
  const down = () => { saw.current = promised ? { side, amount, least } : null; soon(); };

  async function press() {
    if (busy) return;
    const held0 = saw.current, shown = exact, seen = !promised ? (most !== null && onCurve ? null : undefined) : held0 && held0.side === side && held0.amount === amount ? held0.least : least;
    saw.current = null;
    if (amount <= 0n) {
      toast({ kind: "err", text: "Enter an amount." });
      document.getElementById("trade-amount")?.focus(); // (on a phone this opens its number pad)
      return;
    }
    if (!who) return toast({ kind: "err", text: `Connect a wallet to trade on ${INKPAD.chainLabel}.` });
    if (!ways?.length) return toast({ kind: "info", text: "Reading this token from Ink. One moment." });
    if (!minded()) return;
    const was = side, text = typed.text, mineRun = { stopped: false };
    setTold(null); newTrade(); setRun(mineRun);
    const here = () => alive.current && !mineRun.stopped;
    try {
      const t = await trade({
        side: was, amount: most ?? amount, slippageBps: (q) => slipOf(autoOf(q).bps), routes: ways, last: !promised ? null : most === null ? quote : { ...quote!, amount: most }, coming: coming(),
        // the least this page showed for exactly this amount; the end of a curve is worked out again
        seen, stopped: () => mineRun.stopped,
        // pressed before this amount had its figure: it stands here before the wallet opens, and a costly one is looked at first
        played: (q) => { show(q); return shown || (q.impactBps ?? 0) <= HIGH_IMPACT_BPS; },
        beside, agreed,
      });
      if (here() && latest.current.text === text) setTyped({ text: "" }); // (what was typed meanwhile stays)
      landedNow(t); setYes(null); once(); // (what was agreed to was this one trade)
      if (t.wrapped && here()) await toEth(t.eth, mineRun); // (told as sold already: this is the last step of its plan)
    } catch (e) {
      const said = saidOf(e, was), miss = e as { name?: string; loss?: Weighed } | null, lost = miss?.name === "LookFirst" ? miss.loss : undefined;
      if (lost && here()) setYes({ to: deal0, bps: lost.bps, at: Date.now() }); // (it stands beside the button now: the next press agrees to it)
      if (said && (here() || said.hash || said.sent)) tell(said);
      if (isNotSeenYet(e)) lookOn(e.hash, was, who, (e as { step?: Step }).step); // (after it was told, whatever becomes of the looking)
      if (said?.gone) onGone?.();
      if (alive.current) { readPurse(); again(); }
      if (said?.sent) window.setTimeout(() => { if (alive.current) readPurse(); }, 1_500); // (a step that was still landing)
    } finally {
      if (alive.current) setRun((r) => (r === mineRun ? null : r));
    }
  }

  const value = buy ? (Number(amount) / 1e18) * ethUsd : (Number(amount) / 10 ** decimals) * price * ethUsd;
  const has = !isConnected ? "connect a wallet" : from ? (there === null ? "-" : `${fmtWei(there, from.decimals, from.symbol)} on ${from.chain}`) : !purse ? "-" : buy ? fmtWei(money, 18, COIN) : `${fmtAmount(Number(held) / 10 ** decimals)} held`;
  return (
    <div id="trade-panel" className="trade-panel glass scroll-mt-24 p-4" data-priced={amount <= 0n || from ? undefined : exact ? "yes" : out ? "nearly" : no ? "no" : "wait"}>
      <div className="relative mb-4 flex p-1" role="group" aria-label="Trade side">
        <i aria-hidden className={clsx("ink-tb-bead", buy ? "bg-acc" : "bg-danger")} data-side={side} />
        {(["buy", "sell"] as const).map((s) => (
          <button key={s} type="button" aria-pressed={side === s} onClick={() => turn(s)} className="relative min-h-[40px] flex-1 py-2 text-[15px] font-bold capitalize">
            <span className={clsx("relative transition-colors", side === s ? (s === "buy" ? "text-ink" : "text-white") : "text-mut")}>{s}</span>
          </button>
        ))}
      </div>

      {buy && pure && isConnected && relayOk ? <InkPayWith value={from ? originKey(from) : "direct"} onChange={setPicked} own={purse ? fmtWei(money, 18) : "-"} coin={COIN} funds={funds} ethUsd={ethUsd} onOpen={() => setAsking(true)} /> : null}

      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-baseline gap-1.5">
          <label className="shrink-0 text-[13px] font-medium text-mut" htmlFor="trade-amount">{buy ? "You pay" : "You sell"}</label>
          {amount > 0n && value > 0 ? <span className="num truncate text-[12px] text-mut" data-ink-worth>{dollars(value)}</span> : null}
        </span>
        <span className="num shrink-0 text-[12px] text-mut" title={buy ? "Spendable balance" : "Your balance"} data-ink-has>{has}</span>
      </div>
      <div className="amount-box">
        <input id="trade-amount" aria-label={buy ? `Amount of ${COIN} to spend` : `Amount of ${symbol} to sell`} className="amount-input" inputMode="decimal" autoComplete="off" placeholder="0.0"
          value={typed.text} onChange={(e) => setTyped({ text: e.target.value.replace(/[^0-9.]/g, "") })} />
        <span className="max-w-[45%] shrink-0 truncate rounded-full border border-white/[0.09] bg-white/[0.05] px-2.5 py-1 font-mono text-[13px] font-semibold text-white">{buy ? COIN : mine}</span>
      </div>
      <div className={clsx("mt-2 grid grid-cols-4 gap-1.5", nothing && "!hidden")}>
        {PARTS.map((p) => (
          <button key={p} type="button" disabled={part(p) === 0n} onClick={() => take(p)} className="btn-ghost btn-sm px-0 text-[13px] disabled:opacity-40">{p === 100 ? "Max" : `${p}%`}</button>
        ))}
      </div>

      <TradeSummary
        receive={out && out > 0n ? `${fmtWei(out, outDecimals, outUnit)}${exact ? "" : " (estimate)"}` : null} loading={amount > 0n && !no && !shut}
        fees={fees} extras={from && far.quote ? [{ label: "Relay fee", text: relayCost(far.quote) }] : undefined}
        minReceived={exact && least > 0n ? fmtWei(least, outDecimals, outUnit) : null} details={[...details, ...charged(from, far.quote)]}
        slippage={{ bps: slippageBps, onChange: pickSlip, auto: { active: slip.auto, label: slip.auto && slippageBps > auto.bps ? `Auto ${bpsLabel(slippageBps)}` : auto.label, reason: auto.reason, onAuto: () => pickSlip(null) } }}
        via={from ? "Relay" : undefined} error={amount > 0n ? (no ? noFigure(no, side) : from ? far.no : null) : null}
      >
          {snipe && <AntiSnipeBuyNotice premiumBps={snipe.premiumBps} totalBps={snipe.totalBps} exempt={snipe.exempt} left={snipe.left} coin={COIN} coinTax={null} included />}
          {most !== null ? <p className="ink-told !mt-2.5" role="note">{onCurve ? `Only ${fmtWei(most, 18, COIN)} is left to buy on this curve.` : `This pool takes only ${fmtWei(most, 18, COIN)}.`} {from ? `Buy less, or pay with ${COIN} on ${INKPAD.chainLabel}.` : "That is what you pay."}</p> : null}
          {quote && amount > 0n && (quote.impactBps ?? 0) > HIGH_IMPACT_BPS && (!loss || loss.verdict === "fine") ? (
              <p className="mt-2.5 flex items-start gap-1.5 text-[12px] leading-relaxed text-warn" role="alert"><Info size={13} className="mt-0.5 shrink-0" /> <span>This {buy ? "buy" : "sale"} moves the price by {bpsLabel(quote.impactBps!)}.</span></p>
            ) : null}
          {!slip.auto && slip.bps > HIGH_IMPACT_BPS ? (
              <p className="mt-2.5 flex items-start gap-1.5 text-[12px] leading-relaxed text-warn" role="alert" data-ink-wide-slip><Info size={13} className="mt-0.5 shrink-0" /> <span>At {bpsLabel(slip.bps)} slippage you may get {bpsLabel(slip.bps)} less.{slip.bps > WIDE_BPS ? " For this trade only." : ""}</span></p>
            ) : null}
      </TradeSummary>
      {shut ? <p className="ink-told" role="note" data-ink-closed><Info size={14} aria-hidden className="mt-0.5 shrink-0" /><span className="min-w-0 flex-1">{closed}</span></p> : null}
      {loss && loss.verdict !== "fine" ? (
        <p id="ink-loss" className={clsx("ink-told", blocked && "ink-told-no")} role="note" data-ink-loss={loss.verdict}><Info size={14} aria-hidden className="mt-0.5 shrink-0" />
          <span className="min-w-0 flex-1">{lossLine(loss, side, { usd: (Number(buy ? most ?? amount : quote!.out) / 1e18) * ethUsd, worth: value, token: mine, place: aside(quote!) ? main!.place : undefined, feesBps: quote!.feesBps, offer: tight > 0n, money: dollars })}
            {tight > 0n ? <>{" "}<button type="button" className="tap whitespace-nowrap font-semibold underline underline-offset-2" data-ink-less onClick={() => setTyped({ text: asTyped(tight, buy ? 18 : decimals), exact: tight })}>{buy ? "Buy" : "Sell"} {fmtWei(tight, buy ? 18 : decimals, buy ? COIN : mine)} instead</button></> : null}</span></p>
      ) : null}
      {!isConnected ? <div className="ink-go"><div className="pt-3"><ConnectWallet fullWidth /></div></div> : (
          <div className="ink-go" data-relay-box={from ? "" : undefined}>
            {from ? (
              <button type="button" onClick={() => { if (!minded()) return; paidText.current = typed.text; far.pay(); }} disabled={!!far.busy || !far.quote || !loss || blocked || away || far.holds} aria-describedby={loss && loss.verdict !== "fine" ? "ink-loss" : undefined} data-ink-trade-go className="btn-lg btn-primary mt-3 w-full">
                {far.busy ? <span className="flex min-w-0 items-center gap-2" aria-live="polite"><Wheel /> <span className="min-w-0">{far.busy}</span></span> : <span className="min-w-0 truncate">{blocked ? BLOCKED : sure && !away ? lossPress(loss!, side) : `${away ? "Not enough" : "Pay with"} ${from.symbol} on ${from.chain}`}</span>}
              </button>
            ) : <button type="button" onClick={() => void press()} onPointerEnter={soon} onPointerDown={down} disabled={busy || lacks || shut || blocked} aria-describedby={loss && loss.verdict !== "fine" ? "ink-loss" : undefined} data-ink-trade-go className={clsx("btn-lg mt-3 w-full", buy ? "btn-primary" : "btn-danger")}>
              {busy ? <span className="flex items-center gap-2" aria-live="polite"><Wheel /> {waiting ?? "Getting the price…"}</span>
                : shut ? "Buying is off" : blocked ? BLOCKED : lacks ? `Not enough ${buy ? COIN : mine}` : <span className="min-w-0 truncate">{sure ? lossPress(loss!, side) : `${buy ? "Buy" : "Sell"} ${mine}`}</span>}
            </button>}
            {(busy || far.busy) && late ? <button type="button" className="btn-ghost mt-2 flex w-full items-center justify-center" data-ink-stop onClick={() => { if (run) run.stopped = true; setRun(null); far.stop(); readPurse(); }}>Stop waiting for the wallet</button> : null}
          </div>
        )}
      {(needy && !from) || (from && far.no) ? <InkGetEth from={other} onPay={other ? () => setPicked(originKey(other)) : undefined} /> : wantsGas && who ? <InkNeedGas from={other} who={who} onArrived={() => { setPaid((n) => n + 1); readPurse(); }} /> : null}
      {far.paid ? (
        <div role="status" aria-live="polite" className="ink-told" data-ink-paid={far.paid.chainId}>
          {far.holds ? <span className="mt-0.5 flex shrink-0"><Wheel /></span> : <Info size={14} aria-hidden className="mt-0.5 shrink-0" />}
          <span className="min-w-0 flex-1 break-words">{paidLine(far.paid, Date.now())}{paidUrl(far.paid) ? <>{" "}<a href={paidUrl(far.paid)} target="_blank" rel="noopener noreferrer" className="tap whitespace-nowrap font-semibold underline underline-offset-2">View it</a></> : null}</span>
          {far.holds ? null : <button type="button" onClick={far.dismiss} aria-label="Dismiss" className="ink-told-x"><Close size={13} aria-hidden /></button>}
        </div>
      ) : null}
      {curve && purse && !busy && inkUnwrapAmount(purse.weth) > 0n ? (
        <div className="ink-wrapped" data-ink-unwrap>
          <span className="min-w-0 text-mut"><span className="num font-semibold text-fg" data-ink-unwrap-held>{fmtWei(purse.weth, 18)}</span> ETH to collect</span>
          <button type="button" onClick={() => void unwrapNow()} data-ink-unwrap-go>Collect</button>
        </div>
      ) : null}
      {told ? <Told said={told} url={told.url ?? (told.hash ? inkTxUrl(cfg, told.hash) : "")} onClose={() => setTold(null)} /> : null}
    </div>
  );
}

const BLOCKED = "This buy is blocked";
const cents = (n: number) => (n < 0.01 ? "<$0.01" : `$${n.toFixed(2)}`);
/** All that the way over takes. */
const relayCost = (q: RelayQuote): string => { const usd = carriedUsd(q); return usd === null ? "-" : cents(usd); };
/** What the paying chain charges for it. */
const charged = (from: RelayOrigin | null, q: RelayQuote | null): SummaryDetail[] => (from && q ? [
  { label: `Charged on ${from.chain}`, value: `${fmtWei(BigInt(q.in.amount), from.decimals, from.symbol)}${q.in.usd ? ` (${cents(q.in.usd)})` : ""}` },
  ...(q.gas && q.gas !== "0" ? [{ label: "For your network fees on Ink", value: fmtWei(BigInt(q.gas), 18, COIN) }] : []),
  { label: "Time", value: `about ${Math.max(1, Math.round(q.seconds))} s` },
] : []);

/** Whether the wallet has been asked and has not answered for a while. `far`: on another chain, where no step is told. */
function useLate(busy: boolean, far: boolean): boolean {
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!busy) return;
    let timer = 0;
    const on = () => { window.clearTimeout(timer); setLate(false); if (far || stepNow().stage === "ask" || stepNow().stage === "switch") timer = window.setTimeout(() => setLate(true), LATE_MS); };
    window.addEventListener(TRADE_STEP, on); on();
    return () => { window.removeEventListener(TRADE_STEP, on); window.clearTimeout(timer); setLate(false); };
  }, [busy, far]);
  return late;
}
