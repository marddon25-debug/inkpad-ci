"use client";
// Sui advanced orders on a token page: limit, stop, take-profit + stop-loss, trailing stop, % move and
// recurring (DCA) buys/sells, UniPad's order types on Sui. Watched by the server every 250 ms and by this
// page every 0.5 s (also against the page's own live price); when one fires, "Execute now" quotes fresh
// on chain, builds and dry-runs the trade, and opens the wallet (one tap). Nothing is signed or sent for
// you: the wallet signs each trade. Renders inside its own SuiWalletProviders.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { useSearchParams } from "next/navigation";
import { useSignPersonalMessage } from "@mysten/dapp-kit";
import type { LaunchpadChain } from "@/lib/chains";
import { useToast } from "@/components/Toast";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { fmtPrice, fmtUsdCompact, fmtCompact } from "@/lib/format";
import { dropOptimisticTx, kickTrades, postOptimisticTrades } from "@/lib/client/liveTrades";
import {
  buildBuyTx, buildSellTx, explainSuiError, formatSuiAmount, parseSuiAmount, plainSuiAmount, prepareSuiTx, quoteBuy, quoteSell,
  quotedSpend, suiBalances, suiBuyBounds, suiLaunchpadConfig, suiSellMin, suiTradeContext, waitForGasCoin, type SuiLaunchpadConfig,
} from "@/lib/move/suiLaunchpad";
import { SuiConnectList, SuiWalletProviders, captureSigner, signAndExecute, useSuiSigner } from "@/components/move/SuiTrade";
import { placeSuiOrder, updateSuiOrder, useSuiOrders, suiDcaDue, twapSuiOrder, isSuiTwap, type ConditionOrder, type SuiMessageSigner, type SuiQuote } from "@/lib/client/suiConditions";
import { sliceDecision, twapPlan, twapProgress, validateTwap } from "@/lib/live/twap";

// TWAP (owner 2026-11-11): a total in N slices over a duration, each slice the same one-tap trade a fired order is.
const TWAP_DURATIONS: { ms: number; label: string }[] = [
  { ms: 10 * 60_000, label: "10 min" }, { ms: 30 * 60_000, label: "30 min" }, { ms: 3_600_000, label: "1 hour" },
  { ms: 4 * 3_600_000, label: "4 hours" }, { ms: 86_400_000, label: "1 day" }, { ms: 7 * 86_400_000, label: "7 days" },
];
import { DCA_INTERVALS, DCA_INTERVAL_LABEL, ORDER_EXPIRIES, orderKindLabel } from "@/lib/live/orders";
import type { ConditionKind } from "@/lib/live/conditionTypes";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import { isSuiOrderChain, suiKey, suiOrderUnit, type SuiOrderChain } from "@/lib/sui/conditions";

const KINDS: { k: ConditionKind; label: string; sellOnly?: boolean }[] = [
  { k: "limit", label: "Limit" },
  { k: "stop", label: "Stop" },
  { k: "bracket", label: "TP / SL", sellOnly: true },
  { k: "trailing", label: "Trailing", sellOnly: true },
  { k: "move", label: "% move" },
  { k: "dca", label: "Recurring" },
];
const EXPIRY_LABEL: Record<number, string> = { 3600000: "1 hour", 86400000: "24 hours", 604800000: "7 days" };
const rejected = (m: string) => /reject|denied|cancel|abort by user|user abort/i.test(m);

/** Mount on a Sui market's token page (`chain` sui or sui-mainnet). `market` = the Market object id. */
export function SuiOrdersCard({ cfg, market, coinType, symbol, priceBase }: { cfg: LaunchpadChain; market: string; coinType?: string; symbol: string; priceBase?: number }) {
  const lp = useMemo(() => suiLaunchpadConfig(cfg.move), [cfg.move]);
  if (!LIVE_ORDERS_ENABLED || !isSuiOrderChain(cfg.key) || !lp || !market || !coinType) return null;
  return (
    <SuiWalletProviders lp={lp}>
      <Inner chain={cfg.key} native={cfg.nativeSymbol || "SUI"} lp={lp} market={market} coinType={coinType} symbol={symbol} priceBase={priceBase} />
    </SuiWalletProviders>
  );
}

function Inner({ chain, native, lp, market, coinType, symbol, priceBase }: { chain: SuiOrderChain; native: string; lp: SuiLaunchpadConfig; market: string; coinType: string; symbol: string; priceBase?: number }) {
  const signer = useSuiSigner(lp);
  const address = signer.account?.address;
  const { mutateAsync: signPersonal } = useSignPersonalMessage();
  const toast = useToast();
  const sign = useCallback<SuiMessageSigner>(async (message) => {
    const who = captureSigner(signer);
    const r = await signPersonal({ message: new TextEncoder().encode(message), account: who.account, chain: signer.suiChain });
    who.check();
    return r.signature;
  }, [signer, signPersonal]);
  const o = useSuiOrders(address ? sign : null, chain, address, market, priceBase);
  const unit = suiOrderUnit(chain);
  const [kind, setKind] = useState<ConditionKind>("limit");
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amount, setAmount] = useState("");
  const [basis, setBasis] = useState<"price" | "mcap">("mcap");
  const [trig, setTrig] = useState("");
  const [tp, setTp] = useState("");
  const [sl, setSl] = useState("");
  const [trail, setTrail] = useState("10");
  const [move, setMove] = useState("-20");
  const [every, setEvery] = useState<number>(DCA_INTERVALS[2]);
  const [rounds, setRounds] = useState("5");
  const [expiry, setExpiry] = useState<number>(ORDER_EXPIRIES[2]);
  const [slip, setSlip] = useState(300);
  // TWAP: a DCA order with the twap schedule (any interval), a total split into slices, an optional per-slice limit
  const [twap, setTwap] = useState(false);
  const [slices, setSlices] = useState("10");
  const [twapMs, setTwapMs] = useState(3_600_000);
  const [twapLimit, setTwapLimit] = useState("");
  const [twapRandom, setTwapRandom] = useState(false);
  const [busy, setBusy] = useState("");
  const busyRef = useRef("");
  const [lastTicketMs, setLastTicketMs] = useState<number | null>(null);
  const sellOnly = KINDS.find((x) => x.k === kind)?.sellOnly;
  const effSide = sellOnly ? "sell" : side;
  const mk = suiKey(market);
  const mine = useMemo(() => o.open.filter((x) => suiKey(x.token) === mk), [o.open, mk]);
  const ready = useMemo(() => o.ready.filter((x) => suiKey(x.token) === mk), [o.ready, mk]);
  // when each ready order was first seen here: the start of the trigger -> ticket measurement
  const seenAt = useRef(new Map<string, number>());
  for (const x of ready) if (!seenAt.current.has(x.id)) seenAt.current.set(x.id, performance.now());

  // the watcher's own figure for this market (the number a trigger compares against), every 3 s
  const tq = usePoll<{ quotes?: Record<string, SuiQuote | null> }>(withBase(`/api/sui/conditions?chain=${chain}&quotes=${mk}`), { every: 3_000 });
  const srv = o.prices[mk] ?? tq.data?.quotes?.[mk] ?? null;
  const now = priceBase && priceBase > 0 && (unit === "SUI" || (srv?.nativeUsd ?? 0) > 0)
    ? { priceUsd: priceBase * (unit === "USD" ? srv!.nativeUsd : 1), mcapUsd: priceBase * (unit === "USD" ? srv!.nativeUsd : 1) * 1e9 }
    : srv;

  const [tokBal, setTokBal] = useState<bigint>(0n);
  const [balTick, setBalTick] = useState(0);
  useEffect(() => {
    if (!address) { setTokBal(0n); return; }
    let live = true;
    suiBalances(lp, address, coinType).then((b) => { if (live) setTokBal(b.token); }, () => {});
    return () => { live = false; };
  }, [lp, address, coinType, balTick]);

  async function place() {
    if (!address) return;
    setBusy("place");
    try {
      const n = (s: string) => Number(s.replace(/[^\d.-]/g, ""));
      if (twap) {
        const rounds = Math.round(n(slices));
        const plan = twapPlan(n(amount), rounds, twapMs);
        const lim = twapLimit ? n(twapLimit) : undefined;
        const err = validateTwap(plan.everyMs, rounds, twapRandom ? 20 : 0, lim);
        if (err) throw new Error(err);
        const dec = effSide === "buy" ? lp.nativeDecimals : lp.decimals;
        await placeSuiOrder(sign, chain, address, {
          token: mk, symbol, side: effSide, kind: "dca", amount: plan.slice.toFixed(Math.min(dec, 9)), slippageBps: slip,
          dca: { everyMs: plan.everyMs, rounds, twap: true, ...(lim ? { limitPrice: lim } : {}), ...(twapRandom ? { jitterPct: 20 } : {}) },
        });
        toast({ kind: "ok", text: `TWAP started · ${rounds} slices` });
        setAmount("");
        o.refresh();
        return;
      }
      await placeSuiOrder(sign, chain, address, {
        token: mk, symbol, side: effSide, kind, amount, slippageBps: slip, basis,
        ...(kind === "stop" || kind === "limit" ? { limitPrice: n(trig) } : {}),
        ...(kind === "bracket" ? { tpPrice: n(tp), slPrice: n(sl) } : {}),
        ...(kind === "trailing" ? { trail: n(trail) } : {}),
        ...(kind === "move" ? { movePct: n(move) } : {}),
        ...(kind === "dca" ? { dca: { everyMs: every, rounds: Math.round(n(rounds)) } } : { durationMs: expiry }),
      });
      toast({ kind: "ok", text: `${orderKindLabel({ side: effSide, kind })} placed: watched every 250 ms` });
      setAmount("");
      o.refresh();
    } catch (e) {
      const m = explainSuiError(e);
      toast({ kind: "err", text: rejected(m) ? "Cancelled - nothing was placed." : m });
    } finally {
      setBusy("");
    }
  }

  // One tap: a fresh on-chain quote, the trade built and dry-run, the wallet opens; then the order is closed
  // (or the next DCA round armed).
  async function execute(x: ConditionOrder) {
    if (!address || busyRef.current) return;
    busyRef.current = x.id;
    setBusy(x.id);
    try {
      // A TWAP slice past its per-slice price limit is skipped (recorded with the reason), never traded at a worse price.
      if (isSuiTwap(x)) {
        const d = sliceDecision(x, now?.priceUsd ?? 0);
        if (!d.run) {
          await twapSuiOrder(sign, chain, address, x.id, "skip", { round: x.dca!.done, reason: d.reason });
          o.refresh();
          toast({ kind: "info", text: `TWAP slice ${x.dca!.done + 1} skipped: ${d.reason}` });
          return;
        }
      }
      const who = captureSigner(signer);
      const ctx = await suiTradeContext(lp, market, coinType);
      who.check();
      const ref = { objectId: ctx.market.id, initialSharedVersion: ctx.market.initialSharedVersion };
      const sender = who.account.address;
      let tx, spend = 0n, base = 0, toks = 0;
      if (x.side === "buy") {
        const raw = parseSuiAmount(x.amount, lp.nativeDecimals);
        if (raw === null || raw <= 0n) throw new Error("This order's amount isn't a valid SUI amount.");
        const q = await quoteBuy(lp, ctx, raw, undefined, sender);
        const b = suiBuyBounds(q, x.slippageBps);
        const burn = q.graduates || ctx.market.burnPending > 0n ? ctx.currency : null;
        tx = buildBuyTx(lp, { coinType: ctx.market.coinType, sender, market: ref, payment: b.payment, minTokensOut: b.minTokensOut, maxSuiIn: b.maxSuiIn, burnRemainder: burn, appFeeBps: q.appFeeBps ?? 0 });
        spend = b.payment;
        base = Number(quotedSpend(q)) / 10 ** lp.nativeDecimals;
        toks = Number(q.tokensOut) / 10 ** lp.decimals;
      } else {
        const want = parseSuiAmount(x.amount, lp.decimals);
        if (want === null || want <= 0n) throw new Error(`This order's amount isn't a valid ${symbol} amount.`);
        // never more than the wallet holds now (a "Max" order placed earlier, part sold since)
        const held = (await suiBalances(lp, sender, coinType)).token;
        const amt = want > held ? held : want;
        if (amt <= 0n) throw new Error(`You hold no ${symbol} to sell.`);
        const q = await quoteSell(lp, ctx, amt);
        tx = await buildSellTx(lp, { coinType: ctx.market.coinType, sender, market: ref, amount: amt, minSuiOut: suiSellMin(q, x.slippageBps), appFeeBps: q.appFeeBps ?? 0 });
        base = Number(q.suiOut) / 10 ** lp.nativeDecimals;
        toks = Number(amt) / 10 ** lp.decimals;
      }
      who.check();
      const prepared = await prepareSuiTx(lp, tx, { sender, spend });
      const t0 = seenAt.current.get(x.id);
      if (t0 !== undefined) setLastTicketMs(Math.round(performance.now() - t0));
      let posted = "";
      const post = (digest: string) => {
        if (posted || !(toks > 0)) return;
        posted = digest;
        postOptimisticTrades(market, [{ time: Math.floor(Date.now() / 1000), side: x.side, priceBase: base / toks, baseAmount: base, tokenAmount: toks, trader: sender, txHash: digest, venue: "pool" }]);
      };
      let executed;
      try {
        executed = await signAndExecute(lp, signer, who, prepared, (done) => post(done.digest));
      } catch (e) {
        if (posted) dropOptimisticTx(market, posted);
        throw e;
      }
      post(executed.digest);
      // A TWAP slice is recorded by its digest (the server reads the tx before it counts); any other order closes.
      if (isSuiTwap(x)) await twapSuiOrder(sign, chain, sender, x.id, "fill", { hash: executed.digest }).catch(() => {});
      else await updateSuiOrder(sign, chain, sender, x.id, "consume").catch(() => {});
      seenAt.current.delete(x.id);
      o.refresh();
      kickTrades();
      toast({ kind: "ok", text: `${orderKindLabel(x)} executed` });
      await waitForGasCoin(lp, sender, executed).catch(() => undefined);
      setBalTick((t) => t + 1);
    } catch (e) {
      const m = explainSuiError(e);
      toast({ kind: "err", text: rejected(m) ? "Cancelled - the order stays armed." : m });
    } finally {
      busyRef.current = "";
      setBusy("");
    }
  }
  async function cancel(x: ConditionOrder) {
    if (!address) return;
    setBusy(x.id);
    try { await updateSuiOrder(sign, chain, address, x.id, "cancel"); o.refresh(); } catch (e) { toast({ kind: "err", text: explainSuiError(e) }); } finally { setBusy(""); }
  }

  // a push / link with ?execute=<id>: execute that order once it is listed
  const params = useSearchParams();
  const want = params?.get("execute") ?? "";
  const [didUrl, setDidUrl] = useState("");
  useEffect(() => {
    const x = mine.find((m) => m.id === want);
    if (!x || didUrl === want) return;
    setDidUrl(want);
    void execute(x);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mine, want]);

  const unitLabel = basis === "mcap" ? `market cap (${unit === "USD" ? "$" : native})` : `price (${unit === "USD" ? "$" : native})`;
  const fmtVal = (v: number, b: "price" | "mcap") => unit === "USD" ? (b === "mcap" ? fmtUsdCompact(v) : `$${fmtPrice(v)}`) : (b === "mcap" ? `${fmtCompact(v)} ${native}` : `${fmtPrice(v)} ${native}`);
  const nowLabel = now ? fmtVal(basis === "mcap" ? now.mcapUsd : now.priceUsd, basis) : "";
  return (
    <div className="rounded-2xl border border-white/[0.07] bg-white/[0.015] p-4">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="font-display text-base font-semibold">Advanced orders</h3>
        <span className="text-[10.5px] text-mut">watched every 250 ms{unit === "SUI" ? ` · in ${native} (testnet)` : ""}</span>
      </div>
      {ready.length > 0 && (
        <div className="mb-3 space-y-1.5" role="alert">
          {ready.map((x) => (
            <button key={x.id} type="button" disabled={!!busy || signer.wrongNetwork} onClick={() => execute(x)} className={clsx("w-full rounded-xl py-2.5 text-sm font-bold disabled:opacity-50", x.side === "buy" ? "bg-[#3ee08f] text-[#04210f]" : "bg-danger text-white")}>
              {busy === x.id ? "Confirm in your wallet…" : `${orderKindLabel(x)} hit: ${x.side === "buy" ? "buy" : "sell"} now${x.kind === "dca" && suiDcaDue(x) ? " (round due)" : ""}`}
            </button>
          ))}
        </div>
      )}
      <div className="mb-2 flex flex-wrap gap-1" role="tablist" aria-label="Order type">
        {KINDS.map((x) => (
          <button key={x.k} type="button" role="tab" aria-selected={!twap && kind === x.k} onClick={() => { setKind(x.k); setTwap(false); }} className={clsx("rounded-lg border px-2 py-1 text-[11px] font-semibold", !twap && kind === x.k ? "border-acc/60 text-acc" : "border-white/[0.08] text-mut hover:text-fg")}>{x.label}</button>
        ))}
        <button type="button" role="tab" aria-selected={twap} onClick={() => { setKind("dca"); setTwap(true); }} className={clsx("rounded-lg border px-2 py-1 text-[11px] font-semibold", twap ? "border-acc/60 text-acc" : "border-white/[0.08] text-mut hover:text-fg")}>TWAP</button>
      </div>
      {!sellOnly && (
        <div className="mb-2 grid grid-cols-2 gap-1 rounded-xl bg-black/20 p-1 text-xs font-bold">
          {(["buy", "sell"] as const).map((s) => (
            <button key={s} type="button" aria-pressed={side === s} onClick={() => { setSide(s); setAmount(""); }} className={clsx("rounded-lg py-1 capitalize", side === s ? (s === "buy" ? "bg-up/15 text-up" : "bg-down/15 text-down") : "text-mut")}>{s}</button>
          ))}
        </div>
      )}
      <label className="block text-[11px] text-mut">{twap ? (effSide === "buy" ? `Total ${native} to spend` : `Total $${symbol} to sell`) : effSide === "buy" ? `${native} to spend` : `$${symbol} to sell`}{!twap && kind === "dca" ? " (each round)" : ""}
        <input className="input mt-1 font-mono" inputMode="decimal" placeholder="0" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))} />
      </label>
      {effSide === "sell" && tokBal > 0n && (
        <div className="mt-1.5 flex gap-1">
          {[25n, 50n, 75n, 100n].map((pc) => (
            <button key={String(pc)} type="button" onClick={() => setAmount(plainSuiAmount((tokBal * pc) / 100n, lp.decimals))} className="flex-1 rounded-lg border border-white/[0.08] py-0.5 text-[11px] font-semibold text-mut hover:text-fg">{pc === 100n ? "Max" : `${pc}%`}</button>
          ))}
        </div>
      )}
      {kind !== "dca" && kind !== "trailing" && kind !== "move" && (
        <div className="mt-2 flex items-center justify-between text-[11px] text-mut">
          <span>Trigger on</span>
          <span className="flex gap-1">{(["mcap", "price"] as const).map((b) => <button key={b} type="button" aria-pressed={basis === b} onClick={() => setBasis(b)} className={clsx("rounded-md border px-2 py-0.5", basis === b ? "border-acc/60 text-acc" : "border-white/[0.08]")}>{b === "mcap" ? "Market cap" : "Price"}</button>)}</span>
        </div>
      )}
      {(kind === "stop" || kind === "limit") && (
        <label className="mt-2 block text-[11px] text-mut">{kind === "limit" ? (effSide === "buy" ? "Buy at or below" : "Sell at or above") : effSide === "buy" ? "Buy when it rises to" : "Sell when it falls to"} {unitLabel}{nowLabel ? ` · now ${nowLabel}` : ""}
          <input className="input mt-1 font-mono" inputMode="decimal" value={trig} onChange={(e) => setTrig(e.target.value)} />
        </label>
      )}
      {kind === "bracket" && (
        <div className="mt-2 grid grid-cols-2 gap-2 text-[11px] text-mut">
          <label>Take profit {unitLabel}<input className="input mt-1 font-mono" inputMode="decimal" value={tp} onChange={(e) => setTp(e.target.value)} /></label>
          <label>Stop loss {unitLabel}<input className="input mt-1 font-mono" inputMode="decimal" value={sl} onChange={(e) => setSl(e.target.value)} /></label>
          {nowLabel && <span className="col-span-2">Now {nowLabel}</span>}
        </div>
      )}
      {kind === "trailing" && <label className="mt-2 block text-[11px] text-mut">Sell when it falls this % from its peak<input className="input mt-1 font-mono" inputMode="decimal" value={trail} onChange={(e) => setTrail(e.target.value)} /></label>}
      {kind === "move" && <label className="mt-2 block text-[11px] text-mut">Fire on a move of (%; + up, − down)<input className="input mt-1 font-mono" value={move} onChange={(e) => setMove(e.target.value)} /></label>}
      {twap ? (
        <div className="mt-2 space-y-2 text-[11px] text-mut">
          <div className="grid grid-cols-2 gap-2">
            <label>Slices<input className="input mt-1 font-mono" inputMode="numeric" value={slices} onChange={(e) => setSlices(e.target.value.replace(/\D/g, ""))} /></label>
            <label>Over<select className="input mt-1" value={twapMs} onChange={(e) => setTwapMs(Number(e.target.value))}>{TWAP_DURATIONS.map((d) => <option key={d.ms} value={d.ms}>{d.label}</option>)}</select></label>
          </div>
          <label className="block">Skip a slice when the price is {effSide === "buy" ? "above" : "below"} (optional, {unit === "USD" ? "$" : native}){nowLabel && basis === "price" ? ` · now ${nowLabel}` : ""}
            <input className="input mt-1 font-mono" inputMode="decimal" value={twapLimit} onChange={(e) => setTwapLimit(e.target.value.replace(/[^\d.]/g, ""))} placeholder="none" />
          </label>
          <label className="flex items-center justify-between">Randomise timing ±20%<input type="checkbox" checked={twapRandom} onChange={(e) => setTwapRandom(e.target.checked)} /></label>
          {Number(amount) > 0 && Number(slices) >= 2 && (
            <p className="rounded-lg border border-white/[0.07] p-2">
              {twapPlan(Number(amount), Number(slices), twapMs).slice.toLocaleString("en-US", { maximumSignificantDigits: 6 })} {effSide === "buy" ? native : `$${symbol}`} every {Math.round(twapMs / Number(slices) / 60_000)} min{twapRandom ? " ±20%" : ""}. You&rsquo;ll sign each slice when it&rsquo;s due (an alert each time); it does not run by itself. A slice not signed within its window is skipped.
            </p>
          )}
        </div>
      ) : kind === "dca" ? (
        <div className="mt-2 grid grid-cols-2 gap-2 text-[11px] text-mut">
          <label>Every<select className="input mt-1" value={every} onChange={(e) => setEvery(Number(e.target.value))}>{DCA_INTERVALS.map((v) => <option key={v} value={v}>{DCA_INTERVAL_LABEL[v]}</option>)}</select></label>
          <label>Rounds<input className="input mt-1 font-mono" inputMode="numeric" value={rounds} onChange={(e) => setRounds(e.target.value.replace(/\D/g, ""))} /></label>
        </div>
      ) : (
        <label className="mt-2 flex items-center justify-between text-[11px] text-mut">Expires after
          <select className="input w-28 py-1" value={expiry} onChange={(e) => setExpiry(Number(e.target.value))}>{ORDER_EXPIRIES.map((v) => <option key={v} value={v}>{EXPIRY_LABEL[v]}</option>)}</select>
        </label>
      )}
      <label className="mt-2 flex items-center justify-between text-[11px] text-mut">Slippage
        <span className="flex gap-1">{[100, 300, 500, 1000].map((b) => <button key={b} type="button" aria-pressed={slip === b} onClick={() => setSlip(b)} className={clsx("rounded-md border px-1.5 py-0.5", slip === b ? "border-acc/60 text-acc" : "border-white/[0.08]")}>{b / 100}%</button>)}</span>
      </label>
      <div className="mt-3">
        {!address ? <SuiConnectList title="Connect a Sui wallet to place orders" /> : signer.wrongNetwork ? (
          <p className="rounded-lg border border-warn/40 bg-warn/10 p-2.5 text-[11px] text-warn">Switch your wallet to Sui {lp.network} to place and execute orders.</p>
        ) : (
          <button type="button" disabled={!!busy || !(Number(amount) > 0)} onClick={place} className="btn-primary w-full disabled:opacity-40">
            {busy === "place" ? (o.authed ? "Placing…" : "Sign in your wallet…") : twap ? `Start TWAP · ${slices || 0} slices` : `Place ${orderKindLabel({ side: effSide, kind }).toLowerCase()}`}
          </button>
        )}
        {address && !o.authed && <p className="mt-1 text-[10.5px] text-mut">One free signature (no gas) lets this tab manage your orders for 30 minutes. <button type="button" className="underline" onClick={() => void o.signIn().catch(() => {})}>Show my orders</button></p>}
      </div>
      {mine.length > 0 && (
        <ul className="mt-3 space-y-1 text-[11px]" aria-label="Open orders">
          {mine.map((x) => (
            <li key={x.id} className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.07] px-2 py-1">
              <span><span className={x.side === "buy" ? "text-up" : "text-down"}>{orderKindLabel(x)}</span> · {x.side === "buy" ? `${x.amount} ${native}` : `${formatSuiAmount(parseSuiAmount(x.amount, lp.decimals) ?? 0n, lp.decimals, 2)} $${symbol}`}
                {isSuiTwap(x) && x.dca ? (() => { const p = twapProgress(x); return ` · TWAP ${p.filled}/${x.dca.rounds} filled${p.skipped ? `, ${p.skipped} skipped` : ""}${x.dca.paused ? " · paused" : suiDcaDue(x) ? " · slice due" : ""}`; })()
                  : x.kind === "dca" && x.dca ? ` · ${x.dca.done}/${x.dca.rounds}${suiDcaDue(x) ? " · due" : ""}` : ""}
                {x.status === "triggered" || o.localFired[x.id] ? <span className="text-warn"> · fired</span> : ""}</span>
              <span className="flex gap-2">
                {isSuiTwap(x) && x.status === "armed" && address && (
                  <button type="button" disabled={!!busy} onClick={() => void twapSuiOrder(sign, chain, address, x.id, x.dca!.paused ? "resume" : "pause").then(() => o.refresh(), (e) => toast({ kind: "err", text: explainSuiError(e) }))} className="text-mut hover:text-fg">{x.dca!.paused ? "Resume" : "Pause"}</button>
                )}
                <button type="button" disabled={!!busy} onClick={() => cancel(x)} className="text-mut hover:text-danger">{busy === x.id ? "…" : "Cancel"}</button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {lastTicketMs !== null && <p className="mt-2 text-[10px] text-mut">Trigger to wallet ticket: {lastTicketMs} ms</p>}
    </div>
  );
}
