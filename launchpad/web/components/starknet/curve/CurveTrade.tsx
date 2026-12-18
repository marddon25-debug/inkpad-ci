"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { useToast } from "@/components/Toast";
import { walletError } from "@/lib/client/walletError";
import { isVirtualConnection, useStarknetWallet } from "@/lib/client/starknetWallet";
import { executeStarknet } from "@/lib/client/communityWallets";
import { fmtUnits, postJson, rawToDecimal, waitStarknetTx } from "@/lib/client/starknetTx";
import { rememberStarknetToken } from "@/lib/client/starknetHeld";
import { usePoll } from "@/lib/client/poll";
import { reportSnTrade } from "@/lib/client/starknetReferral";
import { kickTrades, postOptimisticTrades } from "@/lib/client/liveTrades";
import { landCurveTrade } from "./curveTradeLanding";
import { withBase } from "@/lib/basePath";
import { voyager } from "@/lib/starknet/constants";
import { CURVE } from "@/lib/starknet/curvePad";
import { quoteBuyExactIn, quoteSell, stateFromWire, type CurveQuoteWire } from "@/lib/starknet/curveQuote";
import { TradeSummary, type FeePart } from "@/components/TradeSummary";
import { StarknetConnect } from "../StarknetConnect";
import { fmtPct } from "@/lib/format";
import { buyIsOwnTx } from "@/lib/starknet/curveV4";
import { STRK_FLOOR } from "@/lib/client/gasReserve";
import { CurvePremiumNote, type PlanPremium } from "./PremiumFree";
import { MaxWalletNotice } from "./MaxWallet";
import { MAX_WALLET_REVERT_TEXT, maxWalletRevertText, maxWalletView, strkForRoom, type MaxWalletWire } from "@/lib/starknet/maxWallet";
import { useT } from "@/lib/i18n/client";

interface Plan {
  calls: { contract_address: string; entry_point: string; calldata: string[] }[];
  side: "buy" | "sell"; amountIn: string; out: string; minOut: string;
  fees?: { protocol: string; creator: string; premium: string }; priceImpactPct?: number; completes?: boolean;
  sim: { ok: boolean; simulated: boolean; revertReason?: string; feeStrk: number };
  /** curve pad v4 buys while the premium window runs (absent otherwise) */
  premium?: PlanPremium;
  /** curve pad v4 buys on a launch with an active max per wallet (lib/server/starknet/curve.ts CurveTradePlan.maxWallet) */
  maxWallet?: { cap: string; txCap?: string; held: string; room: string; roomStrk: string; pct: string; txPct?: string; perBuy?: boolean; over: boolean; tightening: boolean; changesAt: number | null };
}
const SLIPS = [100, 200, 500, 1000];
/** The pad's own slippage range (planCurveTrade refuses anything outside it). */
const clampSlip = (b: number) => Math.min(2_000, Math.max(10, Math.round(b)));
/** The typed amount in raw units, exactly as the server reads it (planCurveTrade's toRaw), or null. */
const toRawExact = (v: string, decimals: number): bigint | null => {
  if (!new RegExp(`^\\d{1,24}(\\.\\d{0,${decimals}})?$`).test(v)) return null;
  const [w, f = ""] = v.split(".");
  return BigInt(w) * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
};
type QuoteState = CurveQuoteWire & { chainNow: number; readAt: number; maxWallet?: MaxWalletWire | null };

/**
 * Buy or sell on the bonding curve, through the pad itself: the pad's own quote for this wallet
 * (anti-snipe premium included), a minimum the chain enforces (slippage), and a dry run before the
 * wallet opens. The buy that takes the last token graduates the token in the same transaction.
 */
export function CurveTrade({ token, symbol, onDone }: { token: string; symbol: string; onDone?: () => void }) {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const { t } = useT();
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amount, setAmount] = useState("");
  const [slip, setSlip] = useState(200);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [planKey, setPlanKey] = useState("");
  const [busy, setBusy] = useState<"" | "quote" | "sign" | "landing">("");
  const [err, setErr] = useState("");
  const bal = usePoll<{ holdings: { address: string; raw: string; decimals: number }[]; unknown?: string[] }>(address ? withBase(`/api/starknet/balances?owner=${address}&extra=${token}`) : null, { every: 15_000 });
  const holding = (t: string) => bal.data?.holdings.find((h) => BigInt(h.address) === BigInt(t));
  const strkBal = BigInt(holding(CURVE.quote)?.raw ?? "0");
  const tokBal = BigInt(holding(token)?.raw ?? "0");
  // a balance the server could not read in time is unknown ("-", no Max), never 0
  const unread = (t: string) => !!bal.data?.unknown?.some((u) => BigInt(u) === BigInt(t));
  const inUnknown = unread(side === "buy" ? CURVE.quote : token);
  // This launch's own curve fees (shared with the page's other curve panels: one read)
  const launchQ = usePoll<{ launch?: { protocolFeeBps: number; creatorFeeBps: number }; strkUsd?: number }>(withBase(`/api/starknet/curve?token=${token}`), { every: 15_000 });
  // The curve's state (1 s server cache) for a local quote on every keystroke: the pad's own formula
  // (lib/starknet/curveQuote.ts), no network per keystroke, no wallet needed. Display only: the plan
  // below (the pad's quote + a dry run) is what is signed, and its minimum is what the chain enforces.
  const stateQ = usePoll<QuoteState>(withBase(`/api/starknet/curve?state=${token}`), { every: 3_000 });
  const qs = useMemo(() => {
    const d = stateQ.data;
    if (!d) return null;
    // the chain's clock at the read, advanced by this browser's elapsed time (the premium is per second)
    return { s: stateFromWire(d), chainNow: d.chainNow, at: stateQ.updatedAt || Date.now() };
  }, [stateQ.data, stateQ.updatedAt]);
  // Curve pad v4 (only its launches carry a premium-free list in the state): a listed buyer pays no premium only in
  // its own transaction. A STARKPad account short of STRK for gas may go through the paymaster: quoted with the premium.
  const v4 = stateQ.data?.premiumExempt !== undefined;
  const rawBuy = side === "buy" ? toRawExact(amount, 18) : null;
  const ownTx = !v4 || buyIsOwnTx({ virtual: isVirtualConnection(conn), strkBalance: bal.data && !unread(CURVE.quote) ? strkBal : null, spend: rawBuy ?? 0n, reserve: STRK_FLOOR });
  const key = `${side}|${amount}|${slip}|${address}${ownTx ? "" : "|pm"}`;
  const localOut = useCallback((sd: "buy" | "sell", raw: bigint): bigint | null => {
    if (!qs || raw <= 0n || qs.s.complete) return null;
    try {
      if (sd === "sell") return quoteSell(qs.s, raw).net;
      const now = qs.chainNow + Math.max(0, Math.floor((Date.now() - qs.at) / 1000));
      return quoteBuyExactIn(qs.s, raw, now, address ?? undefined, ownTx).tokens;
    } catch { return null; }
  }, [qs, address, ownTx]);
  // v4 max per wallet (docs/STARKPAD_TIERED_MAX_WALLET.md): on-chain reads only. `mwRule`: the launch may carry one
  // (key present); unread rule or unread balance = the buy waits (never signed blind).
  const mwRule = side === "buy" && stateQ.data !== undefined && stateQ.data !== null && "maxWallet" in stateQ.data;
  const tokHeld = bal.data && !unread(token) ? tokBal : null;
  const mwChainNow = qs ? qs.chainNow + Math.max(0, Math.floor((Date.now() - qs.at) / 1000)) : undefined;
  const mwv = maxWalletView(mwRule ? stateQ.data?.maxWallet : undefined, tokHeld, launchQ.data?.strkUsd ?? 0, mwChainNow);
  const mwBlocked = mwRule && (!mwv.known || (mwv.active && mwv.held === null));
  // plan / local, per side, set on every plan (absorbs a state a block behind and the premium's clock)
  const calib = useRef<{ buy: number; sell: number }>({ buy: 1, sell: 1 });

  // Exact quote as the user types (debounced 150 ms; the local quote above shows meanwhile; a preset chip or the pointer reaching the Buy/Sell button
  // quotes at once): the pad's own numbers, dry-run. A plan older than 8 s is re-read on hover, so the
  // click signs a fresh quote without waiting for one.
  const planAt = useRef(0);
  const inflight = useRef("");
  const instant = useRef(false);
  // `silent`: a refresh behind a plan that is still valid (the button stays live meanwhile)
  const quote = useCallback(async (k: string, silent = false) => {
    if (inflight.current === k) return;
    inflight.current = k;
    if (!silent) setBusy((b) => b || "quote");
    try {
      const p = await postJson<Plan>("/api/starknet/curve", { action: "trade", taker: address, token, side, amount, slippageBps: slip, ...(ownTx ? {} : { ownTx: false }) });
      if (inflight.current !== k) return;
      setPlan(p);
      setPlanKey(k);
      const l = localOut(p.side, BigInt(p.amountIn));
      const r = l && l > 0n ? Number(p.out) / Number(l) : NaN;
      if (Number.isFinite(r) && r > 0.5 && r < 2) calib.current[p.side] = r;
      planAt.current = Date.now();
      // over the max per wallet: the notice under the quote says it (with Buy the maximum), not a failed check
      setErr(p.sim.ok || p.maxWallet?.over ? "" : `Check failed: ${p.sim.revertReason ?? "unknown"}`);
    } catch (e) {
      if (inflight.current === k) setErr((e as Error).message);
    } finally {
      if (inflight.current === k) { inflight.current = ""; setBusy((b) => (b === "quote" ? "" : b)); }
    }
  }, [address, token, side, amount, slip, localOut, ownTx]);
  useEffect(() => {
    setPlan(null);
    setErr("");
    inflight.current = "";
    if (!address || !(Number(amount) > 0)) return;
    const t = setTimeout(() => void quote(key), instant.current ? 0 : 150);
    instant.current = false;
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [side, amount, slip, address, token, ownTx]);
  const preRead = () => {
    if (!address || !(Number(amount) > 0) || busy) return;
    const valid = !!plan && planKey === key;
    if (!valid || Date.now() - planAt.current > 8_000) void quote(key, valid);
  };

  const [ackImpact, setAckImpact] = useState("");
  const highImpact = !!plan && (plan.priceImpactPct ?? 0) > 15;
  async function go() {
    if (!conn || !plan || planKey !== key || !plan.sim.ok) return;
    // a big price move needs a second, deliberate click
    if (highImpact && ackImpact !== key) { setAckImpact(key); return; }
    try {
      let toSign = plan;
      if (side === "buy" && mwRule) {
        // re-checked at confirm: a tier change, another buy or tokens SENT to this wallet since the quote must not reach
        // the wallet as a revert. The server plan reads the balance again on chain (balance_of) and the cap now; the
        // box's own balance is refreshed too, so "Buy the maximum" is re-sized from it (audit L3 / C4).
        setBusy("quote");
        void bal.refresh();
        const fresh = await postJson<Plan>("/api/starknet/curve", { action: "trade", taker: address, token, side, amount, slippageBps: slip, ...(ownTx ? {} : { ownTx: false }) });
        if (!fresh.sim.ok || fresh.maxWallet?.over) {
          setPlan(fresh);
          setPlanKey(key);
          planAt.current = Date.now();
          setErr(fresh.sim.revertReason ?? t(MAX_WALLET_REVERT_TEXT));
          setBusy("");
          return;
        }
        toSign = fresh;
      }
      setBusy("sign");
      const tx = await executeStarknet(conn, toSign.calls);
      setBusy("landing");
      // "Landing…" is a status only: the trade goes on the chart and the tape after its success receipt (owner
      // rule), at the pad's own quote; a timeout posts nothing and keeps watching (posted if it lands later).
      const strk = Number(side === "buy" ? plan.amountIn : plan.out) / 1e18, toks = Number(side === "buy" ? plan.out : plan.amountIn) / 1e6;
      const sd = side, who = address ?? "";
      const r = await landCurveTrade(tx, () => ({ time: Math.floor(Date.now() / 1000), side: sd, priceBase: toks > 0 ? strk / toks : 0, baseAmount: strk, tokenAmount: toks, trader: who, txHash: tx, venue: "pool" as const }), {
        wait: (h, ms) => waitStarknetTx(h, ms),
        post: (row) => postOptimisticTrades(token, [row]),
        kick: kickTrades,
        onLateLanding: () => {
          toast({ kind: "ok", text: `Landed: ${sd === "buy" ? "bought" : "sold"} $${symbol}` });
          void bal.refresh();
          void stateQ.refresh();
          onDone?.();
        },
      });
      if (r.state === "reverted") { const mt = maxWalletRevertText(r.reason); throw new Error(mt ? t(mt) : `Reverted${r.reason ? `: ${r.reason}` : ""}`); }
      if (r.state === "timeout") throw new Error(`Not landed yet (it shows here once it lands): ${voyager("tx", tx)}`);
      rememberStarknetToken(address, token);
      reportSnTrade(conn, address, tx);
      toast({ kind: "ok", text: plan.completes ? `Bought the last tokens: $${symbol} graduated to Ekubo` : side === "buy" ? `Bought $${symbol}` : `Sold $${symbol}` });
      setAmount("");
      setPlan(null);
      void bal.refresh();
      void stateQ.refresh();
      onDone?.();
    } catch (e) {
      const m0 = walletError(e);
      const mt = maxWalletRevertText(m0);
      const m = mt ? t(mt) : m0;
      const cancelled = /reject|denied|cancel|abort/i.test(m);
      toast({ kind: "err", text: cancelled ? "Cancelled - nothing was sent." : m });
      if (!cancelled) setErr(m);
    } finally {
      setBusy("");
    }
  }

  const inDec = side === "buy" ? 18 : 6, outDec = side === "buy" ? 6 : 18;
  const max = side === "buy" ? (strkBal > 2n * 10n ** 18n ? strkBal - 2n * 10n ** 18n : 0n) : tokBal;
  const outSym = side === "buy" ? `$${symbol}` : "STRK";
  const fmtOut = (raw: string | bigint) => fmtUnits(raw, outDec, outDec === 6 ? 2 : 4);
  // What "You receive" shows: the plan for exactly this input, else the calibrated local quote for
  // exactly this amount, else the last number shown for this same amount (never another amount's).
  const rawIn = toRawExact(amount, inDec);
  const amtKey = rawIn !== null && rawIn > 0n ? `${side}|${rawIn}` : "";
  const local = amtKey ? localOut(side, rawIn!) : null;
  const lastGood = useRef<{ k: string; v: bigint } | null>(null);
  let shownOut: bigint | null = null;
  if (plan && planKey === key) shownOut = BigInt(plan.out);
  else if (local !== null && local > 0n) {
    const c = calib.current[side];
    shownOut = c === 1 ? local : BigInt(Math.floor(Number(local) * c));
  } else if (amtKey && lastGood.current?.k === amtKey) shownOut = lastGood.current.v;
  if (amtKey && shownOut !== null) lastGood.current = { k: amtKey, v: shownOut };
  // over the cap: by the exact plan when it is for this amount, else by the local quote (before the plan answers)
  const planMw = plan && planKey === key ? plan.maxWallet : undefined;
  const mwOver = side === "buy" && mwv.active && (planMw ? planMw.over : mwv.room !== null && shownOut !== null && shownOut > mwv.room);
  const mwRoomStrk = !mwOver ? null : planMw && BigInt(planMw.roomStrk) > 0n ? BigInt(planMw.roomStrk)
    : qs && mwv.room !== null && rawIn ? strkForRoom((x) => quoteBuyExactIn(qs.s, x, mwChainNow ?? qs.chainNow, address ?? undefined, ownTx).tokens, mwv.room, rawIn) : null;
  // Quick amounts: fixed STRK sizes to buy, shares of the bag to sell, and Max (less 2 STRK for gas on a buy).
  const chips: { k: string; v: string }[] = side === "buy"
    ? [...["10", "50", "100"].map((v) => ({ k: `${v} STRK`, v })), ...(address && !inUnknown && max > 0n ? [{ k: "Max", v: rawToDecimal(max, inDec) }] : [])]
    : address && !inUnknown && tokBal > 0n ? [...[25n, 50n, 75n].map((pc) => ({ k: `${pc}%`, v: rawToDecimal((tokBal * pc) / 100n, inDec) })), { k: "Max", v: rawToDecimal(tokBal, inDec) }] : [];
  // The fees on this trade, from the pad's own quote: platform + creator (this launch's rates, the
  // quote's amounts) and any anti-snipe premium (its rate measured from the quote's amounts).
  const fees: FeePart[] | null = (() => {
    if (!plan) return null;
    const l = launchQ.data?.launch;
    if (!plan.fees) return [{ label: "Platform fee", bps: l?.protocolFeeBps ?? null }, { label: "Creator fee", bps: l?.creatorFeeBps ?? null }];
    const pf = BigInt(plan.fees.protocol), cf = BigInt(plan.fees.creator), pr = BigInt(plan.fees.premium);
    // what the fees are charged on: the curve cost of a buy, the gross STRK of a sell
    const base = side === "buy" ? BigInt(plan.amountIn) - pf - cf - pr : BigInt(plan.out) + pf + cf;
    const rate = (f: bigint) => (base > 0n ? Number((f * 10_000n + base / 2n) / base) : null);
    const amt = (f: bigint) => `${fmtUnits(f, 18, 4)} STRK`;
    return [
      { label: "Platform fee", bps: l?.protocolFeeBps ?? rate(pf), amount: amt(pf) },
      { label: "Creator fee", bps: l?.creatorFeeBps ?? rate(cf), amount: amt(cf) },
      ...(pr > 0n ? [{ label: "Anti-snipe premium", bps: rate(pr), amount: amt(pr) }] : []),
    ];
  })();
  return (
    <div className="rounded-2xl border border-white/[0.07] bg-white/[0.015] p-4">
      <div className="mb-3 grid grid-cols-2 gap-1 rounded-xl bg-black/20 p-1" role="tablist" aria-label="Buy or sell">
        {(["buy", "sell"] as const).map((s) => (
          <button key={s} type="button" role="tab" aria-selected={side === s} onClick={() => { setSide(s); setAmount(""); }}
            className={clsx("min-h-[40px] rounded-lg py-1.5 text-sm font-bold capitalize", side === s ? (s === "buy" ? "bg-[#3ee08f]/15 text-[#3ee08f]" : "bg-danger/15 text-danger") : "text-mut")}>{s}</button>
        ))}
      </div>
      <label className="block">
        <span className="flex justify-between text-[11px] text-mut"><span>{side === "buy" ? "You pay (STRK)" : `You sell ($${symbol})`}</span>
          {address && (bal.data && inUnknown
            ? <span>Balance -</span>
            : bal.data
            ? <button type="button" className="hover:text-fg" onClick={() => setAmount(rawToDecimal(max, inDec))}>Balance {fmtUnits(side === "buy" ? strkBal : tokBal, inDec, 2)}</button>
            : <span>{bal.error ? "Balance unavailable, retrying…" : "Reading balance…"}</span>)}</span>
        <input className="input mt-1 font-mono text-lg" inputMode="decimal" placeholder="0" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))} aria-label={side === "buy" ? "STRK to spend" : "Tokens to sell"} />
      </label>
      {chips.length > 0 && (
        <div className="mt-2 flex gap-1.5">
          {chips.map((c) => (
            <button key={c.k} type="button" onClick={() => { instant.current = true; setAmount(c.v); }} className={clsx("min-h-[34px] flex-1 rounded-lg border py-1 text-[11px] font-semibold transition", amount === c.v ? "border-[#EC796B]/60 text-[#EC796B]" : "border-white/[0.08] text-mut hover:border-white/20 hover:text-fg")}>{c.k}</button>
          ))}
        </div>
      )}
      <TradeSummary
        receive={shownOut !== null ? `${fmtOut(shownOut)} ${outSym}` : null}
        loading={busy === "quote" || (!!amtKey && stateQ.loading)}
        fees={fees}
        minReceived={plan && planKey === key ? `${fmtOut(plan.minOut)} ${outSym}` : null}
        details={plan ? [
          ...(plan.priceImpactPct !== undefined ? [{ label: "Price impact", value: fmtPct(plan.priceImpactPct), warn: plan.priceImpactPct > 10 }] : []),
          { label: "Network fee", value: plan.sim.simulated ? `≈ ${plan.sim.feeStrk.toFixed(4)} STRK` : "set by your wallet" },
        ] : []}
        slippage={{ bps: slip, onChange: (b) => setSlip(clampSlip(b)), presets: SLIPS }}
        via="bonding curve">
        {plan?.completes && <p className="text-[11px] text-[#3ee08f]">This buy graduates the token to Ekubo.</p>}
        {plan && planKey === key && plan.premium && <CurvePremiumNote premium={plan.premium} seenAt={planAt.current} />}
      </TradeSummary>
      {side === "buy" && mwRule && (
        <MaxWalletNotice wire={stateQ.data?.maxWallet} held={tokHeld} symbol={symbol} strkUsd={launchQ.data?.strkUsd ?? 0} chainNow={mwChainNow}
          over={mwOver} roomStrk={mwRoomStrk} onBuyMax={(x) => { instant.current = true; setAmount(rawToDecimal(x, 18)); }} />
      )}
      {err && <p role="alert" className="mt-2 text-xs text-danger">{err}</p>}
      <div className="mt-3">
        {!conn ? <StarknetConnect /> : (
          <button type="button" disabled={!plan || planKey !== key || !plan.sim.ok || !!busy || (side === "buy" && (mwBlocked || mwOver))} onClick={go} onPointerEnter={preRead} onFocus={preRead}
            className={clsx("w-full rounded-xl py-2.5 text-sm font-bold transition enabled:hover:brightness-110 disabled:opacity-40", side === "buy" ? "bg-[#3ee08f] text-[#04210f]" : "bg-danger text-white")}>
            {busy === "quote" ? "Quoting…" : busy === "sign" ? "Confirm in your wallet…" : busy === "landing" ? "Landing…" : highImpact && ackImpact !== key ? `Price impact ${fmtPct(plan?.priceImpactPct)}: click again to confirm` : side === "buy" ? `Buy $${symbol}` : `Sell $${symbol}`}
          </button>
        )}
      </div>
    </div>
  );
}
