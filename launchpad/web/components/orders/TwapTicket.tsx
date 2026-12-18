"use client";
// TWAP ticket (owner 2026-11-11: "make a TWAP alongside swap"): a total bought or sold in N equal slices over a duration,
// each slice a normal market swap with its own minimum received. It is the DCA condition generalised (lib/live/twap.ts),
// so the same watcher, store and alerts carry it. Two ways it runs, said plainly before Start:
//   Instant (tab open): the in-tab trading wallet signs every slice by itself (lib/client/instant.ts).
//   Otherwise: each slice alerts and takes one tap to sign; it never runs by itself.
// A slice shows as filled only after the server has read its success receipt (fillSlice).
import { useEffect, useMemo, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { getChain } from "@/lib/chains";
import { useToast } from "@/components/Toast";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useAppFeeBps } from "@/lib/client/appFeeLive";
import { autoSlippage } from "@/lib/autoSlippage";
import { validateCondition, type ConditionOrder } from "@/lib/live/conditionTypes";
import { TWAP_LATE_MS, TWAP_MAX_SLICES, TWAP_MIN_SLICES, twapPlan, twapProgress, validateTwap } from "@/lib/live/twap";
import {
  cancelCondition, conditionErrorText, dcaRoundDue, pauseTwap, placeCondition, refreshConditions, requestExecute, useConditions, useWatchedQuoteState,
} from "@/lib/client/conditions";
import { InstantBar } from "@/components/orders/Instant";
import { INSTANT_TWAP_CHAINS, INSTANT_TWAP_SOON, INSTANT_TWAP_SOON_REASON } from "@/lib/client/instant";
import { TwapOnchainList, TwapOnchainStart, useTwapOnchainRoute } from "@/components/orders/TwapOnchain";
import { TWAP_EXEC_CHAIN, twapExecutorAddress } from "@/lib/twapExecutor";
import { Bolt, Lock } from "@/components/icons";

const DURATIONS: { ms: number; label: string }[] = [
  { ms: 10 * 60_000, label: "10m" }, { ms: 30 * 60_000, label: "30m" }, { ms: 3_600_000, label: "1h" },
  { ms: 4 * 3_600_000, label: "4h" }, { ms: 86_400_000, label: "1d" }, { ms: 7 * 86_400_000, label: "7d" },
];
const JITTER = 20;
const num = (s: string) => Number(s);
const fmtN = (n: number, d = 6) => (Number.isFinite(n) ? n.toLocaleString("en-US", { maximumSignificantDigits: d }) : "-");
const usd = (n: number | null) => (n == null || !(n > 0) ? "-" : "$" + n.toLocaleString("en-US", { maximumSignificantDigits: 5 }));
const dur = (ms: number) => (ms >= 86_400_000 ? `${fmtN(ms / 86_400_000, 3)} d` : ms >= 3_600_000 ? `${fmtN(ms / 3_600_000, 3)} h` : ms >= 60_000 ? `${fmtN(ms / 60_000, 3)} min` : `${Math.round(ms / 1000)} s`);
const isTwapOrder = (o: ConditionOrder) => o.kind === "dca" && !!o.dca && Array.isArray(o.dca.fills);

/** Why TWAP can't run on a chain yet (null = it can). Shown in the tab instead of a broken ticket. */
export function twapUnavailable(chain: string): string | null {
  let cfg: ReturnType<typeof getChain>;
  try { cfg = getChain(chain); } catch { return "TWAP isn't available on this network yet."; }
  if (!cfg.mainnet) return "TWAP runs on live networks only.";
  if (cfg.kind === "move" || chain === "solana" || chain === "ton" || chain === "starknet") return `TWAP on ${cfg.label} is coming: its order store and slice signing are being built.`;
  return null;
}

export function TwapTicket({ chain, token, symbol, initialSide = "buy" }: { chain: string; token: string; symbol: string; initialSide?: "buy" | "sell" }) {
  const cfg = getChain(chain);
  const { address: wallet, isConnected } = useAccount();
  const toast = useToast();
  const fee = useAppFeeBps();
  const [instantMaker, setInstantMaker] = useState<string | null>(null);
  const maker = instantMaker ?? wallet;
  const [side, setSide] = useState<"buy" | "sell">(initialSide);
  const [total, setTotal] = useState("");
  const [slices, setSlices] = useState(10);
  const [durationMs, setDurationMs] = useState(3_600_000);
  const [limit, setLimit] = useState("");
  const [random, setRandom] = useState(false);
  const [placing, setPlacing] = useState(false);
  // Tab-closed mode (lib/twapExecutor.ts): offered on Arc once the owner has deployed the executor; dark until then.
  const closedOffered = chain === TWAP_EXEC_CHAIN && !!twapExecutorAddress();
  const [closedTab, setClosedTab] = useState(false);
  const closed = closedOffered && closedTab;
  const closedRoute = useTwapOnchainRoute(token, closed);
  const [closedTick, setClosedTick] = useState(0);
  const { q, answered } = useWatchedQuoteState(chain, token, 3000);
  const price = q?.priceUsd ?? 0;

  // Auto slippage (lib/autoSlippage.ts) from how much the watched price moved between samples: slices are small, so
  // their own impact is minor; the floor keeps a sandwich's take as small as a slice can safely land with.
  const samples = useRef<number[]>([]);
  useEffect(() => { if (price > 0) { samples.current.push(price); if (samples.current.length > 10) samples.current.shift(); } }, [price]);
  const vol = useMemo(() => {
    const s = samples.current;
    let m = 0;
    for (let i = 1; i < s.length; i++) m = Math.max(m, Math.abs(s[i] - s[i - 1]) / s[i - 1] * 10_000);
    return Math.round(m);
  }, [price]); // eslint-disable-line react-hooks/exhaustive-deps
  const slip = autoSlippage({ impactBps: 0, volatilityBps: vol });

  const unit = side === "buy" ? cfg.nativeSymbol || "USDC" : symbol;
  const plan = twapPlan(num(total) || 0, slices, durationMs);
  const jitterPct = random ? JITTER : 0;
  // A price limit needs a live price to check each slice against: with none (a token the watcher doesn't price on this
  // chain), every slice would be skipped, so the limit is off and the ticket says why.
  const noLivePrice = answered && !(price > 0);
  const limitN = limit && !noLivePrice ? num(limit) : undefined;
  const input = {
    maker: maker || "0x0000000000000000000000000000000000000000", chain, token, symbol, side, kind: "dca" as const,
    amount: String(plan.slice || 0), slippageBps: slip.bps,
    dca: { everyMs: plan.everyMs, rounds: slices, twap: true, ...(limitN ? { limitPrice: limitN } : {}), ...(jitterPct ? { jitterPct } : {}) },
  };
  const err = num(total) > 0 ? validateTwap(plan.everyMs, slices, jitterPct, limitN) ?? (maker ? validateCondition(input) : null) : null;
  const canStart = !!maker && !placing && num(total) > 0 && !err;
  const instant = !!instantMaker;
  const endAt = Date.now() + durationMs;
  const feeSlice = plan.slice * (fee.bps / 10_000);

  async function start() {
    if (!canStart || !maker) return;
    setPlacing(true);
    try {
      await placeCondition(input);
      refreshConditions();
      setTotal("");
      toast({ kind: "ok", text: `TWAP started · ${slices} slices of ${fmtN(plan.slice)} ${unit}` });
    } catch (e) {
      toast({ kind: "err", text: conditionErrorText(e) });
    } finally { setPlacing(false); }
  }

  const off = twapUnavailable(chain);
  if (off) return <p className="rounded-xl border border-white/[0.06] bg-black/20 p-3 text-[12px] text-mut" role="status">{off}</p>;

  return (
    <div className="space-y-2.5" aria-label="TWAP order">
      <div className="flex rounded-xl border border-white/[0.06] bg-black/25 p-1" role="group" aria-label="Side">
        {(["buy", "sell"] as const).map((s) => (
          <button key={s} type="button" aria-pressed={side === s} onClick={() => { setSide(s); setTotal(""); }}
            className={`min-h-[30px] flex-1 rounded-lg text-[13px] font-bold capitalize transition ${side === s ? (s === "buy" ? "bg-acc/15 text-acc" : "bg-danger/15 text-danger") : "text-mut"}`}>{s}</button>
        ))}
      </div>
      <label className="block">
        <span className="mb-1 flex justify-between text-[12px] text-mut"><span>Total to {side}</span>{price > 0 && <span className="num text-[11px]">now {usd(price)}</span>}</span>
        <div className="amount-box"><input className="amount-input" inputMode="decimal" aria-label="Total amount" value={total} onChange={(e) => /^\d*\.?\d*$/.test(e.target.value) && setTotal(e.target.value)} placeholder="0" /><span className="shrink-0 rounded-full border border-white/[0.09] bg-white/[0.05] px-2.5 py-1 font-mono text-[12px] font-semibold text-white">{unit}</span></div>
      </label>
      <div className="grid grid-cols-2 gap-2">
        <label className="block text-[12px] text-mut">Slices
          <input className="amount-input mt-1 w-full rounded-lg border border-white/[0.08] bg-black/30 px-2 py-1.5 text-[13px] text-white" type="number" min={TWAP_MIN_SLICES} max={TWAP_MAX_SLICES} aria-label="Number of slices"
            value={slices} onChange={(e) => setSlices(Math.max(TWAP_MIN_SLICES, Math.min(TWAP_MAX_SLICES, Math.round(num(e.target.value) || TWAP_MIN_SLICES))))} />
        </label>
        <div className="text-[12px] text-mut">Over
          <div className="mt-1 grid grid-cols-3 gap-1" role="group" aria-label="Duration">
            {DURATIONS.map((d) => <button key={d.ms} type="button" aria-pressed={durationMs === d.ms} onClick={() => setDurationMs(d.ms)} className={`rounded-md py-1 text-[12px] font-semibold ${durationMs === d.ms ? "bg-white/[0.08] text-white" : ""}`}>{d.label}</button>)}
          </div>
        </div>
      </div>
      <label className="block">
        <span className="mb-1 flex justify-between text-[12px] text-mut"><span>Price limit per slice (optional)</span><span className="text-[11px]">{side === "buy" ? "skip a slice above" : "skip a slice below"}</span></span>
        <div className="amount-box"><input className="amount-input" inputMode="decimal" aria-label="Per-slice price limit" disabled={noLivePrice} value={noLivePrice ? "" : limit} onChange={(e) => /^\d*\.?\d*$/.test(e.target.value) && setLimit(e.target.value)} placeholder={price > 0 ? usd(side === "buy" ? price * 1.05 : price * 0.95).slice(1) : "none"} /><span className="shrink-0 rounded-full border border-white/[0.09] bg-white/[0.05] px-2.5 py-1 font-mono text-[12px] font-semibold text-white">USD</span></div>
        {noLivePrice && <span className="mt-1 block text-[11px] text-mut">No live price for this token here, so a per-slice price limit can't be checked. Slices run at market with Auto slippage.</span>}
      </label>
      {closedOffered && (
        <label className="flex items-center justify-between rounded-xl border border-acc/30 bg-black/20 px-2.5 py-2 text-[12px] text-white">
          <span className="inline-flex items-center gap-1"><Lock size={13} className="text-acc" aria-hidden />Runs with this tab closed <span className="text-[11px] text-mut">(one signature, on-chain limits)</span></span>
          <input type="checkbox" className="h-4 w-4 accent-[rgb(var(--acc-rgb))]" checked={closedTab} onChange={(e) => setClosedTab(e.target.checked)} aria-label="Run with the tab closed" />
        </label>
      )}
      {!closed && <label className="flex items-center justify-between text-[12px] text-mut">
        <span>Randomise timing ±{JITTER}% <span className="text-[11px]">(harder for bots to time)</span></span>
        <input type="checkbox" className="h-4 w-4 accent-[rgb(var(--acc-rgb))]" checked={random} onChange={(e) => setRandom(e.target.checked)} aria-label="Randomise slice timing" />
      </label>}

      {closed && !isConnected && <ConnectWallet fullWidth />}
      {closed && isConnected && <TwapOnchainStart route={closedRoute} token={token} symbol={symbol} side={side} total={total} slices={slices} durationMs={durationMs} limit={noLivePrice ? "" : limit} price={price}
        onPlaced={() => { setTotal(""); setClosedTick((n) => n + 1); }} />}
      {!closed && num(total) > 0 && (
        <div className="space-y-1 rounded-xl border border-white/[0.06] bg-black/20 p-3 text-[12px]" aria-label="TWAP preview">
          {[
            ["Each slice", `${fmtN(plan.slice)} ${unit}`],
            ["Every", `${dur(plan.everyMs)}${random ? ` ±${JITTER}%` : ""}`],
            ["Ends", `about ${new Date(endAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`],
            ["Slippage", `${slip.label} per slice`],
            ["App fee", `${fee.label} · ${fmtN(feeSlice)} ${unit} per slice, ${fmtN(feeSlice * slices)} total, plus network gas each slice`],
          ].map(([k, v]) => <div key={k} className="flex justify-between gap-2"><span className="text-mut">{k}</span><b className="num text-right">{v}</b></div>)}
          <p className="pt-1 text-[11px] text-mut">
            {limitN ? `A slice is skipped (not retried at a worse price) when the price is ${side === "buy" ? "above" : "below"} $${fmtN(limitN)}. ` : ""}
            A slice that fails is retried once, then skipped with the reason. Slices are public swaps: Auto slippage and your price limit are the protection against front-running.
          </p>
        </div>
      )}

      {!closed && INSTANT_TWAP_CHAINS.has(chain) && wallet && <InstantBar chain={chain} token={token} symbol={symbol} onMaker={setInstantMaker} blurb="runs every slice by itself, no signing" />}
      {!closed && <><p className={`rounded-xl border p-2.5 text-[12px] ${instant ? "border-acc/40 text-white" : "border-warn/40 text-warn"}`} role="note">
        {instant
          ? `Runs by itself while this tab is open. A slice due while the tab is closed waits up to ${dur(TWAP_LATE_MS(plan.everyMs || 60_000))}, then is skipped, so slices never pile up.`
          : `You'll be asked to sign each of the ${slices} slices (an alert when each is due). It does not run by itself.${INSTANT_TWAP_CHAINS.has(chain) && wallet ? " Where this token supports Instant (the switch above), it can run on its own while this tab is open." : INSTANT_TWAP_SOON.has(chain) ? ` TWAP on ${cfg.label} is alert-and-sign only: Instant (running by itself) isn't available here yet (${INSTANT_TWAP_SOON_REASON}).` : ""}`}
      </p>

      {num(total) > 0 && err && <p className="text-[12px] text-warn" role="alert">{err}</p>}
      {!answered && <p className="text-[12px] text-mut" role="status">Reading the live price…</p>}
      {!isConnected ? <ConnectWallet fullWidth /> : (
        <button type="button" className={`btn-lg w-full ${side === "sell" ? "btn-danger" : "btn-primary"}`} disabled={!canStart} onClick={() => void start()}>
          {placing ? "Starting…" : `Start TWAP · ${slices} slices over ${DURATIONS.find((d) => d.ms === durationMs)?.label ?? dur(durationMs)}`}
        </button>
      )}</>}

      {closedOffered && wallet && <TwapOnchainList maker={wallet} token={token} symbol={symbol} refreshKey={closedTick} />}
      {wallet && <TwapList maker={wallet} chain={chain} token={token} instant={false} />}
      {instantMaker && <TwapList maker={instantMaker} chain={chain} token={token} instant />}
    </div>
  );
}

/** This token's TWAPs for `maker`: progress, pause / resume / cancel, each landed slice with its tx. */
export function TwapList({ maker, chain, token, instant }: { maker: string; chain: string; token: string; instant: boolean }) {
  const l = useConditions(maker, 10_000);
  const toast = useToast();
  const cfg = getChain(chain);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const i = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(i); }, []);
  const mine = [...(l.data?.open ?? []), ...(l.data?.history ?? []).slice(0, 5)].filter((o) => isTwapOrder(o) && o.chain === chain && o.token.toLowerCase() === token.toLowerCase());
  if (!mine.length) return null;
  const act = (p: Promise<unknown>) => p.then(refreshConditions).catch((e) => toast({ kind: "err", text: conditionErrorText(e) }));
  return (
    <div className="space-y-2" aria-label={instant ? "Instant TWAPs" : "Your TWAPs"}>
      {mine.map((o) => {
        const d = o.dca!;
        const p = twapProgress(o);
        const live = o.status === "armed";
        const due = dcaRoundDue(o, now);
        return (
          <div key={o.id} className="rounded-xl border border-white/[0.07] bg-black/20 p-3 text-[12px]">
            <div className="flex items-center justify-between gap-2">
              <b className="inline-flex items-center gap-1 text-white">{instant ? <Bolt size={13} className="text-acc" aria-hidden /> : null}TWAP {o.side} · {p.filled}/{d.rounds} filled{p.skipped ? ` · ${p.skipped} skipped` : ""}</b>
              <span className="text-mut">{!live ? o.status : d.paused ? "Paused" : due ? "Slice due" : `next in ${dur(Math.max(0, d.nextAt - now))}`}</span>
            </div>
            <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/[0.06]"><div className="h-full bg-acc" style={{ width: `${(100 * (p.filled + p.skipped)) / d.rounds}%` }} /></div>
            <div className="mt-1.5 flex justify-between text-mut">
              <span>avg {usd(p.avgPrice)} vs start {usd(p.startPrice)}{p.vsStartPct != null ? ` (${p.vsStartPct >= 0 ? "+" : ""}${p.vsStartPct.toFixed(2)}%)` : ""}</span>
              <span>{fmtN(p.tokens)} ${o.symbol}</span>
            </div>
            {live && (
              <div className="mt-2 flex gap-1.5">
                {!instant && due && <button type="button" className="btn-primary btn-sm text-[11px]" onClick={() => requestExecute(o)}>Sign slice {d.done + 1}</button>}
                <button type="button" className="btn-ghost btn-sm text-[11px]" onClick={() => void act(pauseTwap(maker, chain, o.id, !d.paused))}>{d.paused ? "Resume" : "Pause"}</button>
                <button type="button" className="btn-ghost btn-sm text-[11px]" onClick={() => void act(cancelCondition(maker, chain, o.id)).then(() => { if (instant) toast({ kind: "info", text: "TWAP cancelled. What's left stays in your trading wallet: use \"Withdraw all to my wallet\" above." }); })}>Cancel</button>
              </div>
            )}
            {!!d.fills?.length && (
              <ul className="mt-2 space-y-0.5 text-[11px]">
                {d.fills.slice(-10).reverse().map((f) => (
                  <li key={f.hash} className="flex justify-between gap-2"><span className="text-mut">#{f.round + 1} · {fmtN(Number(f.tokens))} ${o.symbol} at {usd(f.priceUsd)}</span>
                    {cfg.explorer ? <a className="text-acc hover:underline" href={`${cfg.explorer}/tx/${f.hash}`} target="_blank" rel="noreferrer">tx</a> : <span className="num">{f.hash.slice(0, 10)}…</span>}</li>
                ))}
              </ul>
            )}
            {!!d.skips?.length && <p className="mt-1 text-[11px] text-mut">Last skip: #{d.skips[d.skips.length - 1].round + 1} {d.skips[d.skips.length - 1].reason}</p>}
          </div>
        );
      })}
    </div>
  );
}
