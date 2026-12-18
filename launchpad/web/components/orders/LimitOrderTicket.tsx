"use client";
// The LIVE limit-order ticket (KyberSwap Limit Order on Arc and other EVM chains Kyber serves).
// Non-custodial: the server builds and CHECKS the order (lib/server/live/kyber.ts), the user's own
// wallet signs it (eth_signTypedData_v4, no gas), and the server relays it to Kyber's book. Funds
// stay in the wallet until a fill. Mirrors the terminal's LiveLimitTicket UX in the launchpad's
// own design system. Rendered by the trade panel's "Limit" tab (ArcVenueTrade / TradePanel).
import { useEffect, useMemo, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { readContract } from "wagmi/actions";
import { erc20Abi, formatUnits } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { getChain } from "@/lib/chains";
import { numberToInput, toInputDecimal, fmtWei } from "@/lib/format";
import { limitReceive } from "@/lib/tradeFees";
import { loQuoteAssets } from "@/lib/live/kyberCheck";
import { useToast } from "@/components/Toast";
import { ConnectWallet } from "@/components/ConnectWallet";
import { Check, ExternalLink, Info } from "@/components/icons";
import {
  buildLimit,
  signLimit,
  cancelLiveLimit,
  refreshLiveLimits,
  useLiveLimits,
  limitErrorText,
  type EvmLimitBuild,
  type StepState,
} from "@/lib/client/limitOrders";
import { LIMIT_STATUS_LABEL, type LiveLimitView, type OrderSide } from "@/lib/live/orders";
import type { TicketPrefill } from "@/lib/ai/tradeIntent";

const EXPIRIES = [
  { label: "1h", ms: 3600e3 },
  { label: "24h", ms: 864e5 },
  { label: "7d", ms: 7 * 864e5 },
  { label: "30d", ms: 30 * 864e5 },
];
/** Seed a resting limit 5% away from the market (a limit AT the market just fills now). */
const seedPrice = (side: OrderSide, market: number) => toInputDecimal(market * (side === "buy" ? 0.95 : 1.05));
const Spinner = () => <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />;
const usd = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? "-" : n !== 0 && Math.abs(n) < 1 ? n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumSignificantDigits: 4 }) : n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 }));
const units = (n: number) => n.toLocaleString("en-US", { maximumSignificantDigits: 6 });
const pct = (n: number) => (n >= 0 ? "+" : "") + n.toFixed(n <= -100 || n >= 100 ? 0 : 1) + "%";

export function LimitOrderTicket({ chain, token, symbol, priceUsd, onDone, prefill }: { chain: string; token: string; symbol: string; priceUsd?: number; onDone?: () => void;
  /** A ticket typed in the AI trade chat: fills side / price / amount once; the user still reviews and signs. */
  prefill?: TicketPrefill | null }) {
  const cfg = getChain(chain);
  const quotes = useMemo(() => loQuoteAssets(cfg), [cfg]);
  const available = !!cfg.mainnet && quotes.length > 0;
  const { address, isConnected } = useAccount();
  const toast = useToast();

  const [side, setSide] = useState<OrderSide>("buy");
  const market = Number(priceUsd) > 0 ? Number(priceUsd) : 0;
  const [price, setPrice] = useState(market ? seedPrice("buy", market) : "");
  const [typed, setTyped] = useState(false);
  const [amount, setAmount] = useState(side === "buy" ? "25" : "");
  const [quoteKey, setQuoteKey] = useState(quotes[0]?.key || "USDC");
  const [exp, setExp] = useState(2); // 7 days default
  const [balance, setBalance] = useState<number | null>(null);

  const [build, setBuild] = useState<EvmLimitBuild | null>(null);
  const [phase, setPhase] = useState<"idle" | "building" | "review" | "signing" | "done">("idle");
  const [err, setErr] = useState("");
  const [steps, setSteps] = useState<StepState[]>([]);
  const [placed, setPlaced] = useState("");
  const ran = useRef(false);

  // Seed / re-seed the limit price from the market when it arrives and the user hasn't typed.
  useEffect(() => {
    if (market > 0 && (!price || !typed)) setPrice(seedPrice(side, market));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [market, side]);
  // The wallet's token balance (sell max). Read on chain; quiet on failure.
  useEffect(() => {
    setBalance(null);
    if (!address || !available) return;
    let dead = false;
    const t = token as `0x${string}`;
    Promise.all([
      readContract(wagmiConfig, { chainId: cfg.chainId, address: t, abi: erc20Abi, functionName: "balanceOf", args: [address] }),
      readContract(wagmiConfig, { chainId: cfg.chainId, address: t, abi: erc20Abi, functionName: "decimals" }).catch(() => 18),
    ])
      .then(([b, d]) => { if (!dead) setBalance(Number(formatUnits(b as bigint, Number(d)))); })
      .catch(() => { if (!dead) setBalance(null); });
    return () => { dead = true; };
  }, [address, token, cfg.chainId, available, phase]);

  const reset = () => { setPhase("idle"); setBuild(null); setErr(""); };
  // The chat's ticket: applied once per fill (its id), never while a signature is open.
  const [fillFrac, setFillFrac] = useState<number | null>(null);
  useEffect(() => {
    if (!prefill || prefill.mode !== "limit" || phase === "signing") return;
    setSide(prefill.side);
    if (prefill.limitPriceUsd && prefill.limitPriceUsd > 0) { setPrice(toInputDecimal(prefill.limitPriceUsd)); setTyped(true); }
    setAmount(prefill.amount ?? "");
    setFillFrac(prefill.side === "sell" && !prefill.amount && prefill.fraction != null ? prefill.fraction : null);
    if (prefill.side === "buy" && quotes.some((q) => q.key === "USDC")) setQuoteKey("USDC");
    reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill?.id]);
  useEffect(() => {
    if (fillFrac == null || balance == null) return;
    setAmount(numberToInput(balance * fillFrac));
    setFillFrac(null);
  }, [fillFrac, balance]);
  function chooseSide(next: OrderSide) {
    if (phase === "signing") return;
    setSide(next);
    setAmount(next === "buy" ? "25" : "");
    setTyped(false);
    reset();
  }
  const p = Number(price), n = Number(amount);
  const dist = market > 0 && p > 0 ? (p / market - 1) * 100 : null;
  const crosses = dist != null && (side === "buy" ? dist > 0.5 : dist < -0.5);
  const qSymOf = (k: string) => (k === "WRAPPED" ? cfg.baseSymbol || "WETH" : "USDC");
  const qSym = qSymOf(quoteKey);
  const valid = p > 0 && n > 0 && !!address && (side !== "sell" || balance == null || n <= balance * (1 + 1e-9));

  async function review() {
    if (!address || !valid || ran.current) return;
    ran.current = true;
    setPhase("building"); setErr(""); setBuild(null); setSteps([]);
    try {
      const b = await buildLimit({ maker: address, chain, side, token, amount: String(n), limitPriceUsd: p, quoteAsset: quoteKey, expiresAt: Date.now() + EXPIRIES[exp].ms });
      setBuild(b); setPhase("review");
    } catch (e) {
      setErr(limitErrorText(e)); setPhase("idle");
    } finally {
      ran.current = false;
    }
  }
  async function sign() {
    if (!build || !address || ran.current) return;
    ran.current = true;
    setPhase("signing"); setErr(""); setSteps(build.steps.map((s, index) => ({ index, label: s.description, status: "idle" })));
    try {
      const r = await signLimit(address, build, (s) => setSteps((v) => v.map((x) => (x.index === s.index ? s : x))));
      setPlaced(r.orderId); setPhase("done"); refreshLiveLimits();
      toast({ kind: "ok", text: `Limit ${side} placed · $${symbol}` });
      onDone?.();
    } catch (e) {
      setErr(limitErrorText(e)); setPhase("review");
    } finally {
      ran.current = false;
    }
  }

  if (!available) {
    return (
      <p className="flex items-center gap-1.5 rounded-xl border border-white/[0.06] bg-black/20 p-3 text-[12px] text-mut" role="status"><Info size={13} /> Limit orders aren&apos;t available on {cfg.label}.</p>
    );
  }

  const pay = build ? fmtWei(BigInt(build.makingAmount), build.tokenIn.decimals, build.tokenIn.symbol) : "";
  const get = build ? fmtWei(BigInt(build.takingAmount), build.tokenOut.decimals, build.tokenOut.symbol) : "";
  const reviewSteps = steps.length ? steps : (build?.steps || []).map((s, index) => ({ index, label: s.description, status: "idle" as const }));

  return (
    <div className="space-y-2.5" aria-label="Live limit order">
      <div className="relative flex rounded-xl border border-white/[0.06] bg-black/25 p-1" role="group" aria-label="Limit side">
        {(["buy", "sell"] as const).map((s) => (
          <button key={s} type="button" aria-pressed={side === s} disabled={phase === "signing"} onClick={() => chooseSide(s)} className={`min-h-[36px] flex-1 rounded-lg py-1.5 text-[14px] font-bold capitalize transition ${side === s ? (s === "buy" ? "bg-acc/15 text-acc" : "bg-danger/15 text-danger") : "text-mut"}`}>{s}</button>
        ))}
      </div>

      <label className="block">
        <span className="mb-1 flex items-center justify-between text-[12px] text-mut">
          <span>{side === "buy" ? "Buy at ≤" : "Sell at ≥"}</span>
          {market > 0 && <span className="num text-[11px]">now {usd(market)}{dist != null && ` · ${pct(dist)}`}</span>}
        </span>
        <div className="amount-box">
          <input className="amount-input" inputMode="decimal" type="number" min="0" step="any" aria-label="Limit price in USD" value={price} disabled={phase === "signing"} onChange={(e) => { setPrice(e.target.value); setTyped(true); reset(); }} />
          <span className="shrink-0 rounded-full border border-white/[0.09] bg-white/[0.05] px-2.5 py-1 font-mono text-[12px] font-semibold text-white">USD</span>
        </div>
      </label>
      {market > 0 && (
        <div className="grid grid-cols-5 gap-1.5" role="group" aria-label="Limit from market">
          {(side === "buy" ? [-25, -10, -5, 0, 5] : [-5, 0, 5, 10, 25]).map((d) => (
            <button key={d} type="button" className="btn-ghost btn-sm px-0 text-[12px]" aria-pressed={dist != null && Math.abs(dist - d) < 0.05} onClick={() => { setPrice(toInputDecimal(market * (1 + d / 100))); setTyped(true); reset(); }}>{d === 0 ? "Market" : (d > 0 ? "+" : "") + d + "%"}</button>
          ))}
        </div>
      )}
      {crosses && <p className="text-[12px] text-warn" role="status">Crosses the market, fills right away.</p>}

      <label className="block">
        <span className="mb-1 flex items-center justify-between text-[12px] text-mut">
          <span>Amount</span>
          {side === "sell" && <span className="num text-[11px]">{balance == null ? "-" : units(balance)} held</span>}
        </span>
        <div className="amount-box">
          <input className="amount-input" inputMode="decimal" type="number" min="0" step="any" aria-label="Limit order amount" value={amount} disabled={phase === "signing"} onChange={(e) => { setAmount(e.target.value); reset(); }} />
          <span className="shrink-0 rounded-full border border-white/[0.09] bg-white/[0.05] px-2.5 py-1 font-mono text-[12px] font-semibold text-white">{side === "buy" ? qSym : symbol}</span>
        </div>
      </label>
      {side === "buy" ? (
        <div className="grid grid-cols-4 gap-1.5">{[10, 25, 100, 250].map((v) => (
          <button key={v} type="button" className="btn-ghost btn-sm px-0 text-[12px]" aria-pressed={n === v} onClick={() => { setAmount(String(v)); reset(); }}>{v}</button>
        ))}</div>
      ) : (
        <div className="grid grid-cols-3 gap-1.5">{[0.25, 0.5, 1].map((f) => (
          <button key={f} type="button" className="btn-ghost btn-sm px-0 text-[12px] disabled:opacity-40" disabled={!balance} onClick={() => { setAmount(numberToInput((balance || 0) * f)); reset(); }}>{f === 1 ? "Max" : f * 100 + "%"}</button>
        ))}</div>
      )}

      <div className="flex items-center justify-between gap-2 text-[12px] text-mut">
        {quotes.length > 1 ? (
          <select className="input w-auto py-1 text-[12px]" aria-label="Quote asset" value={quoteKey} disabled={phase === "signing"} onChange={(e) => { setQuoteKey(e.target.value as typeof quoteKey); reset(); }}>{quotes.map((q) => <option key={q.key} value={q.key}>{qSymOf(q.key)}</option>)}</select>
        ) : <span>Expires</span>}
        <span className="flex gap-1" role="group" aria-label="Limit expiry">{EXPIRIES.map((x, i) => <button key={x.label} type="button" aria-pressed={exp === i} disabled={phase === "signing"} onClick={() => { setExp(i); reset(); }} className={`rounded-md px-2 py-0.5 font-semibold ${exp === i ? "bg-white/[0.08] text-white" : ""}`}>{x.label}</button>)}</span>
      </div>

      {/* Always on screen: what this order gets at the limit price (the exact minimum shows once it is built). */}
      {!(build && phase !== "idle") && (() => {
        const est = qSym === "USDC" ? limitReceive(side, n, p) : null;
        return (
          <div className="space-y-1 rounded-xl border border-white/[0.06] bg-black/20 px-3 py-2 text-[12px]" aria-live="polite" data-you-get={est == null ? "empty" : "amount"}>
            <div className="flex justify-between gap-2"><span className="text-mut">You get at your price</span><b className="num">{est == null ? (qSym === "USDC" ? "Enter a price and amount" : "Shown on review") : side === "buy" ? `≈ ${units(est)} ${symbol}` : `≈ ${units(est)} USDC`}</b></div>
            <div className="flex justify-between gap-2"><span className="text-mut">Min received</span><span className="num">{est == null ? "-" : "Exact on review, never below your price"}</span></div>
          </div>
        );
      })()}
      {build && phase !== "idle" && (
        <div className="space-y-1.5 rounded-xl border border-white/[0.06] bg-black/20 p-3 text-[12px]" aria-live="polite">
          <div className="flex justify-between"><span className="text-mut">{side === "buy" ? "Pay" : "Sell"}</span><b className="num">{pay}</b></div>
          <div className="flex justify-between"><span className="text-mut">Get ≥</span><b className="num">{get}</b></div>
          <div className="flex justify-between"><span className="text-mut">Kyber fee</span><b className="num">{(build.feeBps / 100).toFixed(2)}%</b></div>
          {(build.warnings || []).map((w) => <p key={w} className="text-warn">{w}</p>)}
          {(build.blocking || []).map((w) => <p key={w} className="text-danger">{w}</p>)}
          <ol className="mt-1 space-y-1">
            {reviewSteps.map((s) => (
              <li key={s.index} className="flex items-center gap-1.5">{s.status === "done" ? <Check size={13} className="text-acc" /> : s.status === "pending" ? <Spinner /> : s.status === "failed" ? <span className="text-danger">×</span> : <span className="text-mut">○</span>}<span>{s.index + 1}. {s.label}</span></li>
            ))}
            <li className="flex items-center gap-1.5">{phase === "done" ? <Check size={13} className="text-acc" /> : <span className="text-mut">○</span>}<span>{reviewSteps.length + 1}. Sign (no gas)</span></li>
          </ol>
        </div>
      )}

      {err && <p className="rounded-lg border border-danger/30 bg-danger/[0.07] px-2.5 py-2 text-[12px] text-danger" role="alert">{err}</p>}
      {phase === "done" && <p className="flex items-center gap-1.5 rounded-lg border border-acc/30 bg-acc/[0.07] px-2.5 py-2 text-[12px] text-acc" role="status"><Check size={14} /> Placed{placed ? ` #${placed.length > 14 ? placed.slice(0, 6) + "…" + placed.slice(-4) : placed}` : ""}</p>}

      {!isConnected ? (
        <ConnectWallet fullWidth />
      ) : phase === "review" || phase === "signing" ? (
        <button type="button" className={`btn-lg w-full ${side === "sell" ? "btn-danger" : "btn-primary"}`} disabled={phase === "signing" || !!build?.blocking?.length} onClick={() => void sign()}>{phase === "signing" ? <span className="flex items-center justify-center gap-2"><Spinner /> Confirm in wallet…</span> : `Sign limit ${side}`}</button>
      ) : (
        <button type="button" className={`btn-lg w-full ${side === "sell" ? "btn-danger" : "btn-primary"}`} disabled={!valid || phase === "building"} onClick={() => void review()}>{phase === "building" ? <span className="flex items-center justify-center gap-2"><Spinner /> Building…</span> : `Review limit ${side}`}</button>
      )}

      {address && <TokenLimitOrders maker={address} token={token} />}
    </div>
  );
}

/** This token's live Kyber limit orders for the connected wallet (open first, then recent closed). */
export function TokenLimitOrders({ maker, token }: { maker: string; token: string }) {
  const l = useLiveLimits(maker, 20000);
  const open = (l.data?.open || []).filter((o) => o.token.toLowerCase() === token.toLowerCase());
  const closed = (l.data?.history || []).filter((o) => o.token.toLowerCase() === token.toLowerCase()).slice(0, 5);
  if (!l.error && !open.length && !closed.length) return null;
  return (
    <div className="space-y-1.5" aria-label="Your live limit orders for this token">
      
      {l.error && <p className="text-[12px] text-danger">{l.error}</p>}
      <div className="space-y-2">
        {[...open, ...closed].map((o) => <LimitOrderRow key={o.id} o={o} maker={maker} />)}
      </div>
    </div>
  );
}

function LimitOrderRow({ o, maker }: { o: LiveLimitView; maker: string }) {
  const toast = useToast();
  const [busy, setBusy] = useState("");
  async function cancel(mode: "gasless" | "onchain") {
    setBusy(mode);
    try {
      const r = await cancelLiveLimit(o, maker, mode);
      refreshLiveLimits();
      toast({ kind: "ok", text: r.note });
    } catch (e) {
      toast({ kind: "err", text: limitErrorText(e) });
    } finally {
      setBusy("");
    }
  }
  return (
    <div className="rounded-lg border border-white/[0.05] bg-white/[0.02] p-2 text-[12px]">
      <div className="flex items-center justify-between">
        <span className={`font-semibold ${o.side === "buy" ? "text-acc" : "text-danger"}`}>{o.side === "buy" ? "Buy" : "Sell"} limit</span>
        <span className="text-mut">{LIMIT_STATUS_LABEL[o.status]}{o.filledPct > 0 && o.status !== "filled" ? ` · ${o.filledPct.toFixed(0)}%` : ""}</span>
      </div>
      <div className="mt-0.5 flex items-center justify-between">
        <span className="num text-mut">{units(o.tokenAmount)} {o.symbol} @ {o.limitPriceUsd != null ? usd(o.limitPriceUsd) : units(o.limitPrice || 0) + " " + o.quote.symbol}</span>
      </div>
      {o.open && o.expiresAt && o.expiresAt < 4e12 && <p className="mt-0.5 text-[11px] text-mut">Expires {new Date(o.expiresAt).toLocaleString("en-US")}</p>}
      {o.open && !!o.cancel.length && (
        <div className="mt-1.5 flex gap-1.5">
          {o.cancel.map((m) => (
            <button key={m} type="button" disabled={!!busy} className="btn-ghost btn-sm text-[11px]" title={m === "gasless" ? "Sign a cancel (no gas). Up to ~5 min if a fill was just signed." : "Send a cancel transaction (immediate, costs gas)."} onClick={() => void cancel(m)}>
              {busy === m ? <Spinner /> : null}{m === "gasless" ? "Cancel" : "Cancel now (gas)"}
            </button>
          ))}
        </div>
      )}
      {o.fills.length > 0 && !o.open && (
        <div className="mt-1 space-y-0.5 text-[11px] text-mut">
          {o.fills.slice(0, 3).map((f) => (
            <div key={f.txHash} className="flex items-center justify-between">
              <span className="num">{units(f.tokenAmount)} {o.symbol} · {usd(f.usd)}</span>
              {f.explorer && <a href={f.explorer} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-acc">{f.txHash.slice(0, 6)}…{f.txHash.slice(-4)}<ExternalLink size={10} /></a>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
