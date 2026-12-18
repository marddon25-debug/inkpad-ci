"use client";
// Buy or sell a Uni token on Arc with USDC from the user's own wallet: through MirrorExpress once it is
// deployed (on-chain price, instant from stock or an escrow order; no pool), else MirrorDesk quotes.
import { useEffect, useMemo, useState } from "react";
import { visiblePoll } from "@/lib/client/visibleInterval";
import clsx from "clsx";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useAccount } from "wagmi";
import { formatUnits, getAddress, parseUnits, type Address } from "viem";
import { useToast } from "@/components/Toast";
import { MIRROR_SOURCE_LABEL, MIRROR_SOURCE_VENUE, usdcLegForBudget, type MirrorDeployment, type MirrorStock } from "@/lib/mirrors";
import { deskErrorText, deskState, fetchMirrorQuote, mirrorBalance, prepareMirrorTrade, tradeMirror, usdcBalance, type DeskState, type MirrorQuote, type TradeStep } from "@/lib/client/mirrorDesk";
import { ROUTE_MAX_LOSS_BPS, ROUTE_MIN_USDC, previewRoute, ROUTE_STEP_TEXT, buyInstant, buyViaRobinhood, cashOutToArc, depositAndMint, homeBalance, instantQuote, instantRouteLive, instantSellLive, instantSellQuote, primeSell, redeemHome, sellInstant, vaultBacking, type InstantQuote, type RouteStep } from "@/lib/client/mirrorRoute";
import { expressCancel, expressClaimIou, expressErrorText, expressIou, expressLive, expressOrders, expressQuote, expressTrade, type ExpressOrder, type ExpressQuote } from "@/lib/client/mirrorExpress";
import { LivePrice, MirrorLogo, MirrorPicker, MultiplierChip, OracleChip, fmtUnits, fmtUsd, sharesNote, useMirrorBoard } from "@/components/mirrors/MirrorBits";
import { reportFee } from "@/lib/client/referral";
import { recordTrade, type TradeStatus } from "@/lib/client/mirrorHistory";
import { AddToWallet } from "@/components/mirrors/MirrorPortfolio";

const STEP_TEXT: Record<TradeStep, string> = {
  switch: "Switching to Arc…",
  attest: "Confirm eligibility in your wallet…",
  approve: "Approve in your wallet…",
  quote: "Getting a live price…",
  fill: "Confirm the swap in your wallet…",
  done: "Done",
};
const TOLERANCE_BPS = 100n;
const INSTANT_MIN_USDC = 5_000_000n; // ROUTE_BUY_MIN_USDC (lib/server/mirrorBuyRoute.ts)
const BOT_MIN_USDC = 25_000_000n; // FILL.minUsd (lib/mirrorsDeploy.ts): below it the route's fixed fees eat the fill margin
const USDC_ICON = { symbol: "USDC", icon: "https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v/logo.png" };

function parseAmount(s: string, decimals: number): bigint | null {
  const t = s.trim();
  if (!/^\d*\.?\d*$/.test(t) || t === "" || t === ".") return null;
  try {
    const v = parseUnits(t, decimals);
    return v > 0n ? v : null;
  } catch {
    return null;
  }
}

/** `raw` as text cut (never rounded up) to `places` decimals: a balance shown or filled in is never more than is held. */
function downText(raw: bigint, decimals: number, places: number): string {
  const [i, f = ""] = formatUnits(raw, decimals).split(".");
  const t = f.slice(0, places).replace(/0+$/, "");
  return t ? `${i}.${t}` : i;
}

function Leg({ label, children, right }: { label: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="rounded-2xl border border-white/[0.07] bg-black/20 px-4 py-3.5 transition focus-within:border-white/25 focus-within:bg-black/30 focus-within:shadow-[0_0_0_4px_rgba(255,255,255,0.04)]">
      <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-[0.12em] text-mut"><span>{label}</span>{right}</div>
      <div className="mt-2 flex items-center gap-2">{children}</div>
    </div>
  );
}

export function MirrorTrade({ dep, selected, onSelect }: { dep: MirrorDeployment; selected: MirrorStock; onSelect: (s: MirrorStock) => void }) {
  const { address } = useAccount();
  const toast = useToast();
  const { byToken } = useMirrorBoard(dep.chainId);
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [text, setText] = useState("");
  const [state, setState] = useState<DeskState | null>(null);
  const [bal, setBal] = useState<{ usdc: bigint; mirror: bigint } | null>(null);
  const [landed, setLanded] = useState<MirrorStock | null>(null); // "add to wallet" after a buy lands
  const [preview, setPreview] = useState<MirrorQuote | null>(null);
  const [previewErr, setPreviewErr] = useState("");
  const [agree, setAgree] = useState(false);
  const [showFees, setShowFees] = useState(false);
  const [step, setStep] = useState<TradeStep | RouteStep | null>(null);
  const [home, setHome] = useState<bigint>(0n); // real stock in the user's own Robinhood wallet
  const [tick, setTick] = useState(0);
  const [xLive, setXLive] = useState(false);
  const [xq, setXq] = useState<ExpressQuote | null>(null);
  const [orders, setOrders] = useState<ExpressOrder[]>([]);
  const [iou, setIou] = useState(0n);
  // the instant route (one Arc signature: Relay -> buy + lock on Robinhood -> courier delivers on Arc)
  const [instant, setInstant] = useState(false);
  useEffect(() => { let on = true; void instantRouteLive(dep).then((x) => { if (on) setInstant(x); }); return () => { on = false; }; }, [dep]);
  const [sellLive, setSellLive] = useState(false);
  useEffect(() => { let on = true; void instantSellLive(dep).then((x) => { if (on) setSellLive(x && instant); }); return () => { on = false; }; }, [dep, instant]);
  const stock = selected;
  const express = dep.express;
  useEffect(() => { let on = true; void expressLive(dep.chainId, express).then((x) => { if (on) setXLive(x); }); return () => { on = false; }; }, [dep.chainId, express]);
  useEffect(() => {
    if (!xLive || !express || !address) { setOrders([]); return; }
    let on = true;
    const load = () => {
      expressOrders(dep.chainId, express, getAddress(address)).then((o) => { if (on) setOrders(o.filter((x) => !x.done)); }).catch(() => {});
      expressIou(dep.chainId, express, getAddress(address)).then((v) => { if (on) setIou(v); }).catch(() => {});
    };
    void load();
    const t = setInterval(load, 30_000);
    return () => { on = false; clearInterval(t); };
  }, [xLive, express, address, dep.chainId, tick]);
  const row = byToken.get(stock.token.toLowerCase());
  // the vault's real reserve and the Uni supply, live from the chains (refreshed after every trade)
  const [backing, setBacking] = useState<{ reserve: bigint; supply: bigint } | null>(null);
  useEffect(() => {
    let on = true;
    const load = () => vaultBacking(dep, stock).then((b) => { if (on) setBacking(b); }).catch(() => {});
    void load();
    const iv = setInterval(load, 15_000);
    return () => { on = false; clearInterval(iv); };
  }, [dep, stock, tick]);
  const amount = useMemo(() => parseAmount(text, side === "buy" ? 6 : stock.decimals), [text, side, stock.decimals]);

  useEffect(() => {
    if (!address) { setHome(0n); return; }
    let on = true;
    const load = () => homeBalance(stock, getAddress(address)).then((b) => { if (on) setHome(b); }).catch(() => {});
    void load();
    const t = setInterval(load, 30_000);
    return () => { on = false; clearInterval(t); };
  }, [address, stock, tick]);

  useEffect(() => {
    if (!address) { setState(null); setBal(null); return; }
    let live = true;
    // the wallet's own numbers, kept current (owner 2026-11-01: "the balance must be the same as the wallet"): read now,
    // every 8 s, and when the tab comes back; a failed read keeps the last good balance instead of blanking it
    const load = (first: boolean) => Promise.all([deskState(dep.chainId, address, stock.token), usdcBalance(dep.chainId, address), mirrorBalance(dep.chainId, stock.token, address)])
      .then(([s, u, m]) => { if (live) { setState(s); setBal({ usdc: u, mirror: m }); } })
      .catch(() => { if (live && first) { setState(null); setBal(null); } });
    void load(true);
    if (tick) window.dispatchEvent(new Event("unipad:balances")); // a trade just finished: the holdings card re-reads too
    const iv = setInterval(() => { if (document.visibilityState === "visible") void load(false); }, 8_000);
    const back = () => { if (document.visibilityState === "visible") void load(false); };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
    return () => { live = false; clearInterval(iv); document.removeEventListener("visibilitychange", back); window.removeEventListener("focus", back); };
  }, [address, dep.chainId, stock.token, tick]);

  // A different side or stock is a different quote: that one does blank.
  useEffect(() => { setPreview(null); setXq(null); setPreviewErr(""); }, [side, stock.token]);
  useEffect(() => {
    // The last good preview stays on screen while the next one loads (it used to blank on every keystroke); it is
    // display only, the trade signs its own fresh quote.
    // instant routes only (the old Express halted): their own quotes run below, no desk/Express quote here
    if (!address || !amount || (!xLive && instant)) { setPreview(null); setXq(null); setPreviewErr(""); return; }
    if (!state) { setPreview(null); setXq(null); setPreviewErr(""); return; }
    let live = true;
    const run = () => xLive && express
      ? expressQuote(dep.chainId, express, stock.token as Address, side, amount)
        .then((q) => { if (live) { setXq(q); setPreviewErr(""); } })
        .catch((e) => { if (live) { setXq(null); setPreviewErr(expressErrorText(e) ?? "No price right now."); } })
      :
      fetchMirrorQuote(side === "buy"
        ? { chainId: dep.chainId, user: address, token: stock.token, side, usdcAmount: usdcLegForBudget(amount, state.feeBps), preview: true }
        : { chainId: dep.chainId, user: address, token: stock.token, side, mirrorAmount: amount, preview: true })
        .then((q) => { if (live) { setPreview(q); setPreviewErr(""); } })
        .catch((e) => { if (live) { setPreview(null); setPreviewErr(e instanceof Error ? e.message : "No price right now."); } });
    const t0 = setTimeout(run, 150); // debounce typing
    const stop = visiblePoll(run, 30_000);
    return () => { live = false; clearTimeout(t0); stop(); };
  }, [address, amount, side, stock.token, dep.chainId, state, xLive, express, instant]);

  const needsAttest = !stock.open && !(state?.attested ?? false);
  const busy = step !== null;
  // the Robinhood route (no seller waiting): its real expected fill and all-in cost, before anything is sent
  // v3: a buy with no stock here waits on Arc for the fill bot (one signature, nothing off Arc)
  const botFill = xLive && side === "buy" && !!xq && !xq.instant && xq.botFill;
  const botSmall = botFill && !!amount && amount < BOT_MIN_USDC;
  const routesOnly = !xLive && instant; // the exchange runs on the instant routes alone
  const routeBuy = (xLive && side === "buy" && !!xq && !xq.instant && !xq.botFill) || (routesOnly && side === "buy");
  const [routePv, setRoutePv] = useState<{ out: bigint; costBps: number; paid?: bigint; seconds?: number; q?: InstantQuote; at?: number } | null>(null);
  // the last trade's on-chain trail: where the money and the real stock went
  const [receipt, setReceipt] = useState<{ side: "buy" | "sell"; payTx?: string; rhTx?: string; arcTx?: string } | null>(null);
  const [routeErr, setRouteErr] = useState("");
  useEffect(() => {
    setRoutePv(null);
    setRouteErr("");
    if (!routeBuy || !amount) return;
    // quoted before a wallet is connected too (shown, never signed: connecting re-quotes for the real buyer)
    const quoteUser = address ? getAddress(address) : ("0x000000000000000000000000000000000000dEaD" as const);
    if (instant) {
      if (amount < INSTANT_MIN_USDC) { setRouteErr(`Instant buys start at ${Number(INSTANT_MIN_USDC) / 1e6} USDC: below that the bridge and Chainlink fixed fees (~$0.35) cost over 8%.`); return; }
      let on = true;
      let retry: ReturnType<typeof setTimeout> | undefined;
      // fetched while typing and kept fresh: clicking Buy opens the wallet at once with this quote. A failed quote
      // (KyberSwap refuses a call now and then) is retried in 2.5 s, not left on screen until the next refresh
      const load = () => instantQuote({ stock, usdcIn: amount, user: quoteUser })
        .then((q) => { if (on) { setRoutePv({ out: BigInt(q.uniOut), costBps: q.underBps, paid: BigInt(q.usdcIn), seconds: q.seconds, q, at: Date.now() }); setRouteErr(""); } })
        .catch((e) => { if (on) { const m = e instanceof Error ? e.message : "No route right now."; setRouteErr(m); if (/try again|right now/i.test(m)) { clearTimeout(retry); retry = setTimeout(load, 2_500); } } });
      const t = setTimeout(load, 150);
      const stop = visiblePoll(load, 15_000);
      return () => { on = false; clearTimeout(t); clearTimeout(retry); stop(); };
    }
    if (amount < ROUTE_MIN_USDC) { setRouteErr(`The Robinhood route starts at ${Number(ROUTE_MIN_USDC) / 1e6} USDC: its fixed fees (~$0.21) cost more than 1% below that.`); return; }
    const price = row?.oraclePriceUsd;
    if (!(price && price > 0)) return;
    let on = true;
    const t = setTimeout(() => {
      if (!address) return;
      previewRoute({ dep, stock, usdcIn: amount, priceUsd: price, user: getAddress(address) })
        .then((r) => { if (on) setRoutePv(r); })
        .catch((e) => { if (on) setRouteErr(e instanceof Error ? e.message : "No route right now."); });
    }, 300);
    return () => { on = false; clearTimeout(t); };
  }, [routeBuy, amount, address, dep, stock, row?.oraclePriceUsd, instant]);
  // the instant route can sign before its exact quote is back (the trade fetches a fresh one itself): only a known
  // error or a quote past the loss limit blocks it
  const routeOk = !routeBuy || (instant && routesOnly ? !routeErr && !(routePv && routePv.costBps > ROUTE_MAX_LOSS_BPS) : !!routePv && routePv.costBps <= ROUTE_MAX_LOSS_BPS && !routeErr);
  // the instant sell (no buyer waiting): burn on Arc, the real stock sold on Robinhood, USDC back on Arc
  const sellRoute = ((xLive && !!xq && !xq.instant) || routesOnly) && side === "sell" && sellLive;
  const [sellPv, setSellPv] = useState<{ usdcOut: bigint; underBps: number; seconds: number; at?: number } | null>(null);
  const [sellErr, setSellErr] = useState("");
  useEffect(() => {
    setSellPv(null);
    setSellErr("");
    if (!sellRoute || !amount) return;
    let on = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // a refused quote (503: KyberSwap throttling) is retried in 2.5 s; a hard refusal (min/max size) isn't
    const load = () => (void primeSell(dep, stock, amount)?.catch(() => {}), instantSellQuote({ stock, amount })).then((q) => { if (on) { setSellPv({ ...q, at: Date.now() }); setSellErr(""); } }).catch((e) => { if (on) { const m = e instanceof Error ? e.message : "No route right now."; setSellErr(m); if (/try again/i.test(m)) { clearTimeout(retry); retry = setTimeout(load, 2_500); } } });
    const t = setTimeout(load, 150);
    const stop = visiblePoll(load, 15_000);
    return () => { on = false; clearTimeout(t); clearTimeout(retry); stop(); };
  }, [sellRoute, amount, stock, dep]);
  const out = sellRoute ? (sellPv ? sellPv.usdcOut : null) : routeBuy ? (routePv ? (instant ? routePv.out : (routePv.out * BigInt(10_000 - (xq?.feeBps ?? 40))) / 10_000n) : null) : xLive ? (xq ? xq.out : null) : preview ? (side === "buy" ? BigInt(preview.quote.mirrorAmount) : BigInt(preview.quote.usdcAmount) - BigInt(preview.fee)) : null;
  // shown the moment an amount is typed: the live on-chain price less the usual all-in cost (exact quote follows)
  const est = useMemo(() => {
    const px = row?.oraclePriceUsd;
    if (!routesOnly || !amount || !(px && px > 0)) return null;
    if (side === "buy") {
      const usd = Number(amount) / 1e6;
      const net = (usd * (1 - 0.003) - 0.3) * (1 - 0.004); // ~0.3% bridge, ~$0.30 Robinhood gas + Chainlink, then the 0.4% instant fee
      return net > 0 ? BigInt(Math.floor((net / px) * 1e6)) * 10n ** BigInt(stock.decimals - 6) : null;
    }
    const usd = (Number(amount) / 10 ** stock.decimals) * px * (1 - 0.005); // slippage room + swap + bridge
    return usd > 0 ? BigInt(Math.floor(usd * 1e6)) : null;
  }, [routesOnly, amount, row?.oraclePriceUsd, side, stock.decimals]);
  const shown = out ?? est;
  // a buy is short when the quoted payment (bridge fee included) or the amount is more than the wallet holds
  const short = !!amount && !!bal && (side === "buy" ? amount > bal.usdc || (!!routePv?.paid && routePv.paid > bal.usdc) : amount > bal.mirror);
  const payBal = bal ? (side === "buy" ? bal.usdc : bal.mirror) : null;
  const payDec = side === "buy" ? 6 : stock.decimals;

  // hovering a size chip starts its quote, so the number is usually there by the time it's clicked
  function prefetchChip(v: number) {
    if (busy || !routesOnly) return;
    if (side === "buy" && routeBuy && instant) {
      const usdc = BigInt(v) * 1_000_000n;
      if (usdc >= INSTANT_MIN_USDC) void instantQuote({ stock, usdcIn: usdc, user: address ? getAddress(address) : ("0x000000000000000000000000000000000000dEaD" as const) }).catch(() => {});
    } else if (side === "sell" && sellRoute && payBal) {
      const amt = parseAmount(downText((payBal * BigInt(v)) / 100n, payDec, payDec), payDec);
      if (amt && amt > 0n) { void instantSellQuote({ stock, amount: amt }).catch(() => {}); void primeSell(dep, stock, amt)?.catch(() => {}); }
    }
  }

  async function go(mode?: "wait") {
    if (!amount || out === null) return;
    try {
      if (routesOnly) {
        // ONE signature each way, nothing else (no desk attestation transaction: the box above is the consent)
        setReceipt(null);
        if (side === "buy") {
          const id = `b${Date.now()}`;
          const base = { id, side: "buy" as const, symbol: stock.mirrorSymbol, token: stock.token, amount: `${fmtUnits(amount, 6, 2)} USDC`, at: Date.now() };
          const r = await buyInstant({ dep, stock, usdcIn: amount, quote: routePv?.q && routePv.at ? { ...routePv.q, at: routePv.at } : undefined, onStep: setStep,
            onTrail: (t) => { setReceipt({ side: "buy", ...t }); if (t.payTx && address) recordTrade(address, { ...base, status: "pending", payTx: t.payTx, requestId: t.requestId ?? routePv?.q?.requestId }); } });
          setReceipt({ side: "buy", payTx: r.payTx, rhTx: r.rhTx, arcTx: r.arcTx });
          const bs: TradeStatus = r.status === "delivered" ? "done" : r.status === "refunded" ? "refunded" : r.status === "ccip" ? "chainlink" : "pending";
          if (address) recordTrade(address, { ...base, status: bs, payTx: r.payTx, rhTx: r.rhTx, arcTx: r.arcTx, requestId: r.requestId, note: r.note });
          if (r.status === "delivered") setLanded(stock);
          toast({ kind: r.status === "delivered" ? "ok" : r.status === "refunded" ? "err" : "info", text: r.status === "delivered" ? `${stock.mirrorSymbol} is in your Arc wallet, backed by real ${stock.symbol} bought and locked for you.` : r.note ?? "Paid: your Uni token is on its way." });
        } else {
          const id = `s${Date.now()}`;
          const base = { id, side: "sell" as const, symbol: stock.mirrorSymbol, token: stock.token, amount: `${fmtUnits(amount, stock.decimals, 4)} ${stock.mirrorSymbol}`, at: Date.now() };
          const r = await sellInstant({ dep, stock, amount, quotedAt: sellPv?.at, onStep: setStep,
            onTrail: (t) => { setReceipt({ side: "sell", ...t }); if (t.payTx && address) recordTrade(address, { ...base, status: "pending", payTx: t.payTx }); } });
          setReceipt({ side: "sell", payTx: r.burnTx, rhTx: r.rhTx, arcTx: r.arcTx });
          const ss: TradeStatus = r.status === "paid" || r.status === "sold" ? "done" : r.status === "ccip" ? "chainlink" : r.status === "failed" ? "failed" : "pending";
          if (address) recordTrade(address, { ...base, status: ss, payTx: r.burnTx, rhTx: r.rhTx, arcTx: r.arcTx, note: r.note });
          toast({ kind: r.status === "paid" ? "ok" : r.status === "failed" ? "err" : "info", text: r.status === "paid" ? `Sold: USDC is in your Arc wallet.` : r.note ?? "Sold: your USDC is on its way." });
        }
        setText("");
        return;
      }
      if (out === null) return;
      const { user, state: s } = await prepareMirrorTrade({ chainId: dep.chainId, stock, attest: needsAttest && agree, onStep: setStep });
      // No P2P match: a buy goes through Robinhood with the buyer's own USDC (instant by voucher); a sale
      // either waits for a buyer in escrow or redeems the real stock to the seller's own wallet.
      if (xLive && express && xq && !xq.instant && mode !== "wait" && !botFill) {
        if (side === "buy") {
          const price = row?.oraclePriceUsd;
          if (!(price && price > 0)) throw new Error("No on-chain price right now.");
          if (instant) {
            const r = await buyInstant({ dep, stock, usdcIn: amount, onStep: setStep });
            toast({ kind: r.status === "delivered" ? "ok" : r.status === "refunded" ? "err" : "info", text: r.status === "delivered" ? `${stock.mirrorSymbol} is in your Arc wallet, backed 1:1 by real ${stock.symbol} bought and locked for you.` : r.note ?? "Paid: your Uni token is on its way." });
          } else {
            const r = await buyViaRobinhood({ dep, stock, usdcIn: amount, priceUsd: price, onStep: setStep });
            toast({ kind: r.instant ? "ok" : "info", text: r.instant ? `${stock.mirrorSymbol} is in your Arc wallet, backed by real ${stock.symbol} you bought and locked.` : r.note });
          }
        } else if (sellLive) {
          const r = await sellInstant({ dep, stock, amount, onStep: setStep });
          toast({ kind: r.status === "paid" ? "ok" : r.status === "failed" ? "err" : "info", text: r.status === "paid" ? `Sold: USDC is in your Arc wallet. The real ${stock.symbol} behind your ${stock.mirrorSymbol} was sold on Robinhood Chain.` : r.note ?? "Sold: your USDC is on its way." });
        } else {
          await redeemHome({ dep, stock, amount, onStep: setStep });
          toast({ kind: "ok", text: `Redeemed: real ${stock.symbol} lands in your own Robinhood Chain wallet in about 30 minutes. Cash it out to USDC here when it does.` });
        }
        setText("");
        return;
      }
      if (xLive && express) {
        let x;
        try {
          x = await expressTrade({ chainId: dep.chainId, express, usdc: dep.usdc, token: stock.token as Address, user, side, amount, minOut: (out * (10_000n - TOLERANCE_BPS)) / 10_000n, onStep: setStep, queue: mode === "wait" || botFill });
        } catch (e) {
          // the waiting seller/buyer was taken since the quote: fall back to the Robinhood route (buy)
          if (expressErrorText(e) === "Not in stock right now." && side === "buy" && instant) {
            throw new Error("The seller here was just taken: check the new price and buy again (it routes through Robinhood).");
          }
          if (expressErrorText(e) === "Not in stock right now." && side === "buy" && row?.oraclePriceUsd) {
            const r = await buyViaRobinhood({ dep, stock, usdcIn: amount, priceUsd: row.oraclePriceUsd, onStep: setStep });
            toast({ kind: r.instant ? "ok" : "info", text: r.instant ? `${stock.mirrorSymbol} is in your Arc wallet, backed by real ${stock.symbol} you bought and locked.` : r.note });
            setText("");
            return;
          }
          if (expressErrorText(e) === "Not in stock right now.") throw new Error("The buyer here was just taken: redeem the real stock, or wait in escrow for the next buyer.");
          throw e;
        }
        toast({
          kind: "ok",
          text: x.instant
            ? side === "buy" ? `Bought ${fmtUnits(x.tokenAmount, stock.decimals)} ${stock.mirrorSymbol} for ${fmtUnits(x.usdc, 6, 2)} USDC.` : `Sold ${fmtUnits(x.tokenAmount, stock.decimals)} ${stock.mirrorSymbol} for ${fmtUnits(x.usdc, 6, 2)} USDC.`
            : side === "buy"
              ? `Order placed: real ${stock.symbol} is being bought and locked for you; ${fmtUnits(x.tokenAmount, stock.decimals)} ${stock.mirrorSymbol} lands in your wallet in a few minutes. Not filled in 3 hours? Take back all ${fmtUnits(x.usdc, 6, 2)} USDC.`
              : `Waiting in escrow: ${fmtUnits(x.usdc, 6, 2)} USDC is yours the moment a buyer takes it. Take it back any time after 3 hours if nobody does.`,
        });
        setText("");
        return;
      }
      const r = await tradeMirror({ chainId: dep.chainId, stock, side, amount, minOut: (out * (10_000n - TOLERANCE_BPS)) / 10_000n, user, feeBps: s.feeBps, onStep: setStep });
      // the referrer's 20% of the desk fee this fill paid (mainnet only; read from the tx by the server)
      if (dep.chainId === 5042) void reportFee({ trader: user, chain: "arc-mainnet", product: "unistock", txHash: r.hash });
      toast({
        kind: "ok",
        text: side === "buy"
          ? `Bought ${fmtUnits(r.mirrorAmount, stock.decimals)} ${stock.mirrorSymbol} for ${fmtUnits(r.usdc, 6, 2)} USDC.`
          : `Sold ${fmtUnits(r.mirrorAmount, stock.decimals)} ${stock.mirrorSymbol} for ${fmtUnits(r.usdc, 6, 2)} USDC.`,
      });
      setText("");
    } catch (e) {
      toast({ kind: "err", text: expressErrorText(e) ?? deskErrorText(e) });
    } finally {
      setStep(null);
      setTick((t) => t + 1);
    }
  }

  const assetBox = (
    <span className="flex shrink-0 items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.06] py-1 pl-1 pr-3">
      <MirrorLogo a={stock} size={24} brand />
      <span className="text-[13px] font-semibold text-white">{stock.mirrorSymbol}</span>
    </span>
  );
  const usdcBox = (
    <span className="flex shrink-0 items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.06] py-1 pl-1 pr-3">
      <MirrorLogo a={USDC_ICON} size={24} badge={false} />
      <span className="text-[13px] font-semibold text-white">USDC</span>
    </span>
  );

  return (
    <div className="glass rounded-3xl p-4 shadow-[0_30px_80px_-40px_rgba(0,0,0,0.9)] sm:p-5">
      <AddToWallet stock={landed} onClose={() => setLanded(null)} />
      <div className="lg:hidden">
        <MirrorPicker items={dep.stocks} value={stock} onChange={(s) => { onSelect(s); setAgree(false); }} disabled={busy}
          priceOf={(s) => byToken.get(s.token.toLowerCase())?.priceUsd} />
      </div>

      <div className="relative mt-3 grid grid-cols-2 rounded-2xl border border-white/[0.06] bg-black/25 p-1 lg:mt-0" role="tablist" aria-label="Side">
        <span aria-hidden className={clsx("absolute inset-y-1 left-1 w-[calc(50%-4px)] rounded-xl transition-all duration-300 ease-out",
          side === "buy" ? "translate-x-0 bg-gradient-to-b from-emerald-400/25 to-emerald-500/10 shadow-[0_6px_20px_-8px_rgba(52,211,153,0.6)] ring-1 ring-emerald-400/30"
            : "translate-x-full bg-gradient-to-b from-rose-400/25 to-rose-500/10 shadow-[0_6px_20px_-8px_rgba(251,113,133,0.6)] ring-1 ring-rose-400/30")} />
        {(["buy", "sell"] as const).map((k) => (
          <button key={k} type="button" role="tab" aria-selected={side === k} disabled={busy} onClick={() => { setSide(k); setText(""); }}
            className={clsx("relative z-10 rounded-xl py-2 text-[13px] font-bold tracking-wide transition", side === k ? (k === "buy" ? "text-emerald-200" : "text-rose-200") : "text-mut hover:text-white")}>
            {k === "buy" ? "Buy" : "Sell"}
          </button>
        ))}
      </div>

      {/* Max on a buy keeps 0.5% + 0.10 USDC back: Arc gas is paid in USDC and the bridge quote moves a little */}
      <div className="mt-3 space-y-1.5">
        <Leg label="You pay" right={payBal !== null && (
          <button type="button" disabled={busy} className="hover:text-white"
            onClick={() => setText(side === "buy" ? downText(payBal * 995n / 1000n > 100_000n ? payBal * 995n / 1000n - 100_000n : 0n, 6, 2) : downText(payBal, payDec, payDec))}>
            Balance {downText(payBal, payDec, side === "buy" ? 2 : 6)} · Max
          </button>
        )}>
          <input value={text} onChange={(e) => setText(e.target.value)} inputMode="decimal" placeholder="0.0" disabled={busy} aria-label="Amount"
            className="min-h-11 min-w-0 flex-1 bg-transparent font-mono text-[26px] font-semibold tabular-nums text-white outline-none placeholder:text-white/20" />
          {side === "buy" ? usdcBox : assetBox}
        </Leg>
        <div className="relative z-10 -my-4 flex justify-center">
          <button type="button" disabled={busy} aria-label="Switch buy and sell" onClick={() => { setSide((v) => (v === "buy" ? "sell" : "buy")); setText(""); }}
            className="grid h-9 w-9 place-items-center rounded-xl border border-white/10 bg-[#121218] text-white/70 shadow-lg transition hover:rotate-180 hover:border-white/25 hover:text-white">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M7 4v16M7 20l-3-3M7 20l3-3M17 20V4M17 4l-3 3M17 4l3 3" /></svg>
          </button>
        </div>
        <Leg label="You receive">
          <span className={clsx("min-w-0 flex-1 truncate font-mono text-[26px] font-semibold tabular-nums", out !== null ? "text-white" : shown !== null ? "text-white/60" : "text-white/25")}>
            {shown !== null ? `${out === null ? "≈ " : ""}${side === "buy" ? fmtUnits(shown, stock.decimals) : fmtUnits(shown, 6, 2)}` : "0.0"}
          </span>
          {side === "buy" ? assetBox : usdcBox}
        </Leg>
      </div>
      <div className="mt-2 grid grid-cols-4 gap-1.5">
        {(side === "buy" ? [10, 50, 100, 500] : [25, 50, 75, 100]).map((v) => (
          <button key={v} type="button" disabled={busy || (side === "sell" && !payBal)}
            onPointerEnter={() => prefetchChip(v)} onFocus={() => prefetchChip(v)}
            onClick={() => setText(side === "buy" ? String(v) : downText((payBal! * BigInt(v)) / 100n, payDec, payDec))}
            className={clsx("rounded-xl border py-2 font-mono text-[12px] font-semibold transition active:scale-95 disabled:opacity-40",
              side === "buy" && text === String(v) ? "border-emerald-400/40 bg-emerald-400/10 text-emerald-200" : "border-white/[0.07] bg-white/[0.025] text-white/75 hover:border-white/20 hover:bg-white/[0.05] hover:text-white")}>
            {side === "buy" ? `$${v}` : v === 100 ? "Max" : `${v}%`}
          </button>
        ))}
      </div>

      <div className="mt-2 min-h-[18px] px-1 text-[11px]">
        {routeBuy && routeErr ? <span className="text-warn">{routeErr}</span>
          : sellRoute && sellErr ? <span className="text-warn">{sellErr}</span>
          : amount && out === null && est !== null ? <span className="text-mut">Exact quote loading…</span>
          : amount && out === null ? <span className={previewErr ? "text-warn" : "text-mut"}>{previewErr || "Getting a live price…"}</span>
          : botSmall ? <span className="text-warn">Buys filled by the bot start at {Number(BOT_MIN_USDC) / 1e6} USDC.</span>
          : botFill ? <span className="text-mut">Filled within minutes · refundable after 3 h</span>
          : routeBuy && routeErr ? <span className="text-warn">{routeErr}</span>
          : routeBuy && routePv && instant ? <Rows rows={[
              ["You pay", `${fmtUnits(routePv.paid ?? 0n, 6, 2)} USDC`],
              ["Minimum received", routePv.q?.uniMin ? `${fmtUnits(BigInt(routePv.q.uniMin), stock.decimals)} ${stock.mirrorSymbol}` : "-"],
              ["Slippage", (() => { const v = row?.priceUsd && routePv.paid ? (Number(routePv.out) / 10 ** stock.decimals) * row.priceUsd : null; const paid = Number(routePv.paid ?? 0n) / 1e6; return v != null && paid > 0 ? `${(Math.max(0, 1 - v / paid) * 100).toFixed(2)}%` : "-"; })()],
              ["Arrives", `~${Math.max(4, (routePv.seconds ?? 15) - 10)} s`],
            ]} />
          : routeBuy && routePv ? <span className={routePv.costBps > ROUTE_MAX_LOSS_BPS ? "text-warn" : "text-mut"}>All-in {(Math.abs(routePv.costBps) / 100).toFixed(2)}% + {((xq?.feeBps ?? 40) / 100).toFixed(2)}% fee · ~1 min{routePv.costBps > ROUTE_MAX_LOSS_BPS ? ` · over the ${ROUTE_MAX_LOSS_BPS / 100}% limit` : ""}</span>
          : routeBuy ? <span className="text-mut">Checking the Robinhood route…</span>
          : sellRoute && sellErr ? <span className="text-warn">{sellErr}</span>
          : sellRoute && sellPv ? <Rows rows={[
              ["You receive", `${fmtUnits(sellPv.usdcOut, 6, 2)} USDC`],
              ["Slippage", `${(Math.max(0, sellPv.underBps) / 100).toFixed(2)}%`],
              ["Arrives", `~${sellPv.seconds} s`],
            ]} />
          : sellRoute ? <span className="text-mut">Checking the Robinhood Chain sale…</span>
          : xq && !xq.instant ? <span className="text-mut">No buyer waiting: redeem the real {stock.symbol} (~30 min) or wait in escrow</span>
          : xq && xq.instant ? <span className="text-emerald-300">{side === "buy" ? "A seller is waiting" : "A buyer's USDC is here"}: fills instantly at the on-chain price.</span>
          : out !== null && side === "buy" && sharesNote(out, stock.decimals, row?.multiplier) ? <span className="text-mut">{sharesNote(out, stock.decimals, row?.multiplier)}</span>
          : null}
      </div>
      {xq && row?.oraclePriceUsd != null && (
        <p className="px-1 text-[11px] text-mut">
          {botFill
            ? <>Fee {(xq.fillFeeBps / 100).toFixed(2)}% ({fmtUnits(xq.fee, 6)} USDC, covers the purchase and insures your order) · price fixed now at {fmtUsd(row.oraclePriceUsd)}</>
            : xq.instant || side === "sell"
            ? <>Fee {(xq.feeBps / 100).toFixed(2)}% ({fmtUnits(xq.fee, 6)} USDC) · at the on-chain price {fmtUsd(row.oraclePriceUsd)} · fills within 1% of this or nothing is sent</>
            : <>About this amount: the real {stock.symbol} is bought on Robinhood Chain within 1% of the on-chain price {fmtUsd(row.oraclePriceUsd)} (or nothing is sent), less the {(xq.feeBps / 100).toFixed(2)}% instant-delivery fee</>}
        </p>
      )}
      {!xLive && preview && (
        <div className="px-1">
          <button type="button" className="text-[11px] text-mut hover:text-white" onClick={() => setShowFees((v) => !v)}>
            Fee {(preview.feeBps / 100).toFixed(2)}% · spread {(preview.spreadBps / 100).toFixed(2)}% {showFees ? "▴" : "▾"}
          </button>
          {showFees && (
            <ul className="mt-1 space-y-0.5 text-[11px] text-mut">
              <li>UniPad fee: {fmtUnits(BigInt(preview.fee), 6)} USDC ({(preview.feeBps / 100).toFixed(2)}%)</li>
              <li>Desk spread over the live {MIRROR_SOURCE_LABEL[stock.source]} ({MIRROR_SOURCE_VENUE[stock.source]}) price: {(preview.spreadBps / 100).toFixed(2)}%</li>
              <li>Fills only within 1% of this price, or nothing is sent</li>
              {row?.oraclePriceUsd != null && <li>The chain itself refuses any fill more than 3% from the on-chain price ({fmtUsd(row.oraclePriceUsd)})</li>}
              {row?.tradable != null && <li>Desk limit for {stock.mirrorSymbol} right now: {fmtUnits(row.tradable, 6, 0)} USDC</li>}
            </ul>
          )}
        </div>
      )}

      {needsAttest && address && (
        <label className="mt-3 flex items-start gap-2 rounded-xl border border-white/[0.07] bg-white/[0.02] p-2.5 text-[11px]">
          <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} disabled={busy} />
          <span>I am not a US person and not otherwise barred from holding tokenized stocks.{routesOnly ? "" : " (Recorded on chain once.)"}</span>
        </label>
      )}
      {!address ? <div className="mt-4"><ConnectWallet fullWidth /></div> : (
      <button type="button" onClick={() => void go()}
        className={clsx("group relative mt-4 flex w-full items-center justify-center gap-2 overflow-hidden rounded-2xl py-3.5 text-[15px] font-bold tracking-wide transition active:scale-[0.99] disabled:cursor-not-allowed",
          "disabled:bg-white/[0.05] disabled:text-white/35 disabled:shadow-none",
          side === "buy" ? "bg-gradient-to-b from-emerald-400 to-emerald-600 text-[#04160e] shadow-[0_10px_30px_-10px_rgba(52,211,153,0.7)] hover:brightness-110"
            : "bg-gradient-to-b from-rose-400 to-rose-600 text-white shadow-[0_10px_30px_-10px_rgba(251,113,133,0.7)] hover:brightness-110")}
        disabled={busy || !address || !amount || out === null || short || (needsAttest && !agree) || !routeOk || botSmall || (sellRoute && !!sellErr)}>
        {busy && <span aria-hidden className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" />}
        {busy ? ({ ...STEP_TEXT, ...ROUTE_STEP_TEXT } as Record<string, string>)[step!] : short ? "Not enough balance"
          : amount && out === null && !(routeBuy && routeErr) && !(sellRoute && sellErr) ? "Getting quote…"
          : side === "buy" ? `Buy ${stock.mirrorSymbol}` : xq && !xq.instant && !sellRoute ? `Redeem real ${stock.symbol}` : `Sell ${stock.mirrorSymbol}`}
      </button>
      )}
      {xLive && side === "sell" && xq && !xq.instant && (
        <button type="button" className="btn-sm mt-1.5 w-full text-[12px] text-mut underline" onClick={() => void go("wait")}
          disabled={busy || !address || !amount || out === null || short || (needsAttest && !agree)}>
          or wait in escrow for a buyer at {fmtUnits(out ?? 0n, 6, 2)} USDC
        </button>
      )}
      {home > 0n && address && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.07] bg-white/[0.02] p-2.5 text-[11px]">
          <span className="text-mut">Real {stock.symbol} in your Robinhood wallet: <span className="font-mono text-white">{fmtUnits(home, stock.decimals)}</span></span>
          <span className="flex gap-2">
            <button type="button" disabled={busy} className="btn-sm underline" onClick={async () => {
              try { const r = await depositAndMint({ dep, stock, amount: home, onStep: setStep }); toast({ kind: r.instant ? "ok" : "info", text: r.instant ? `${stock.mirrorSymbol} is in your Arc wallet.` : r.note }); }
              catch (e) { toast({ kind: "err", text: deskErrorText(e) }); } finally { setStep(null); setTick((t) => t + 1); }
            }}>Lock it → {stock.mirrorSymbol}</button>
            <button type="button" disabled={busy || !(row?.oraclePriceUsd && row.oraclePriceUsd > 0)} className="btn-sm underline" onClick={async () => {
              try { await cashOutToArc({ dep, stock, amount: home, priceUsd: row!.oraclePriceUsd!, onStep: setStep }); toast({ kind: "ok", text: `Sold the real ${stock.symbol}: USDC is on its way to your Arc wallet.` }); }
              catch (e) { toast({ kind: "err", text: deskErrorText(e) }); } finally { setStep(null); setTick((t) => t + 1); }
            }}>Cash out to USDC</button>
          </span>
        </div>
      )}
      {receipt && (
        <div className="mt-3 space-y-1 rounded-xl border border-white/[0.07] bg-white/[0.02] p-2.5 text-[11px]">
          <p className="font-semibold text-white">{receipt.side === "buy" ? "Your buy, step by step" : "Your sale, step by step"}</p>
          <TxLink label={receipt.side === "buy" ? "1. Paid on Arc" : "1. Burned on Arc"} href={receipt.payTx && `${ARC_SCAN}/tx/${receipt.payTx}`} />
          <TxLink label={receipt.side === "buy" ? `2. Real ${stock.symbol} bought + locked in the vault (Robinhood Chain)` : `2. Real ${stock.symbol} released + sold (Robinhood Chain)`} href={receipt.rhTx && `${RH_SCAN}/tx/${receipt.rhTx}`} />
          <TxLink label={receipt.side === "buy" ? `3. ${stock.mirrorSymbol} delivered to you (Arc)` : "3. USDC paid to you (Arc)"} href={receipt.arcTx && `${ARC_SCAN}/tx/${receipt.arcTx}`} />
        </div>
      )}
      {iou > 0n && express && address && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.07] bg-white/[0.02] p-2.5 text-[11px]">
          <span className="text-mut">Refund still owed to you by insurance: <span className="font-mono text-white">{fmtUnits(iou, 6, 2)} USDC</span></span>
          <button type="button" disabled={busy} className="btn-sm underline" onClick={async () => {
            try { await expressClaimIou(dep.chainId, express, getAddress(address)); toast({ kind: "ok", text: "Refund claimed." }); }
            catch (e) { toast({ kind: "err", text: expressErrorText(e) ?? deskErrorText(e) }); } finally { setTick((t) => t + 1); }
          }}>Claim</button>
        </div>
      )}
      {orders.length > 0 && express && address && (
        <div className="mt-3 space-y-1 rounded-xl border border-white/[0.07] bg-white/[0.02] p-2.5 text-[11px]">
          <p className="font-semibold text-white">Your waiting orders</p>
          {orders.map((o) => {
            const s = dep.stocks.find((x) => getAddress(x.token) === getAddress(o.token));
            const canCancel = Date.now() / 1000 >= o.cancelAt;
            return (
              <div key={o.id.toString()} className="flex items-center justify-between gap-2">
                <span className="text-mut">
                  #{o.id.toString()} {o.buy ? `buy ${s ? fmtUnits(o.owed, s.decimals) : ""} ${s?.mirrorSymbol ?? ""} for ${fmtUnits(o.escrow, 6, 2)} USDC` : `sell ${s ? fmtUnits(o.escrow, s.decimals) : ""} ${s?.mirrorSymbol ?? ""} for ${fmtUnits(o.owed, 6, 2)} USDC`}
                </span>
                {canCancel ? (
                  <button type="button" disabled={busy} className="btn-sm text-warn underline" onClick={async () => {
                    try { await expressCancel(dep.chainId, express, getAddress(address), o.id); toast({ kind: "ok", text: `Order #${o.id} taken back in full.` }); } catch (e) { toast({ kind: "err", text: expressErrorText(e) ?? deskErrorText(e) }); } finally { setTick((t) => t + 1); }
                  }}>Take back</button>
                ) : <span className="text-mut">{o.drawn ? "buying the real stock" : "filling"} · take back after {new Date(o.cancelAt * 1000).toLocaleTimeString()}</span>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

const ARC_SCAN = "https://arc.etherscan.io";

function Rows({ rows }: { rows: [string, string][] }) {
  return (
    <span className="mt-1 block space-y-1 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
      {rows.map(([k, v]) => (
        <span key={k} className="flex items-center justify-between gap-3 text-[12px]">
          <span className="text-mut">{k}</span><span className="font-mono tabular-nums text-white/90">{v}</span>
        </span>
      ))}
    </span>
  );
}
const RH_SCAN = "https://robinhoodchain.blockscout.com";

function TxLink({ label, href }: { label: string; href?: string | false }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-mut">{label}</span>
      {href ? <a className="shrink-0 underline hover:text-white" target="_blank" rel="noopener noreferrer" href={href}>view ↗</a> : <span className="shrink-0 text-mut">pending…</span>}
    </div>
  );
}
