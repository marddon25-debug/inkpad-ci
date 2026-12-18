"use client";
// Reserve-backed Uni stocks on Starknet (cairo/stock_desk UniStockDesk), laid out like Arc's Uni stocks
// (components/mirrors/MirrorTrade.tsx): Buy/Sell switch, "You pay" with the wallet balance and Max, "You receive",
// size chips, price + fee + spread rows, one big button. One click = one signature = one transaction (approve +
// buy, or approve + sell, in one multicall) filled from the reserve at the signed market price.
// The desk is funded little by little: every limit shown is what it holds NOW (/api/starknet/stock-desk?status=1),
// and a stock it hasn't stocked yet reads "not available yet", never an error. A trade is shown as done only once
// its receipt has landed.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { STOCK_DESK } from "@/lib/starknet/stockDeskConfig";
import { buyCalls, sellCalls, sideText, signedOf, type DeskStock, type Quote } from "@/lib/starknet/stockDesk";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { executeStarknet } from "@/lib/client/communityWallets";
import { decimalToRawExact, fmtUnits, rawToDecimal, waitStarknetTx } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { usePoll } from "@/lib/client/poll";
import { useToast } from "@/components/Toast";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { withBase } from "@/lib/basePath";
import { fmtUsd } from "@/lib/format";
import type { DeskStatus, DeskStockStatus } from "@/lib/server/starknet/stockDeskServer";

const REQUOTE_MS = 8_000;
const SLIPPAGE_BPS = 30; // DEFAULT_SLIPPAGE_BPS
const DASH = "-";
const toCall = (c: { contractAddress: string; entrypoint: string; calldata: string[] }) => ({ contract_address: c.contractAddress, entry_point: c.entrypoint, calldata: c.calldata });
const pct = (bps: number | null | undefined) => (bps == null ? DASH : `${(bps / 100).toFixed(2)}%`);

/** The desk's live status (inventory, price, what each side can fill now). */
export function useDeskStatus(bump = 0) {
  return usePoll<DeskStatus | null>(withBase(`/api/starknet/stock-desk?status=1&r=${bump}`), { every: 10_000 });
}
/** A wallet's USDC + desk stocks (raw strings keyed by lowercased token). */
export function useDeskBalances(owner: string | null | undefined, bump = 0) {
  return usePoll<Record<string, string | null>>(owner ? withBase(`/api/starknet/stock-desk?wallet=${owner}&r=${bump}`) : null, { every: 8_000 });
}

export function StockDeskPanel({ ack }: { ack: boolean }) {
  const [bump, setBump] = useState(0);
  const st = useDeskStatus(bump);
  const [pick, setPick] = useState<string | null>(null);
  if (!STOCK_DESK || !STOCK_DESK.stocks.length) return null;
  const rows = st.data?.stocks ?? null;
  const stock = STOCK_DESK.stocks.find((s) => s.token === pick) ?? null;
  const row = stock ? rows?.find((r) => r.token === stock.token) ?? null : null;
  return (
    <div className="space-y-3" data-testid="sn-stock-desk">
      <div>
        <p className="font-semibold">Uni stocks <span className="text-[11px] font-normal text-mut">· backed 1:1 on Arc</span></p>
        <p className="text-[11px] text-mut">Instant fills from the STARKPad reserve at the market price, one signature. Not an issuer token: each one is a Uni stock locked on Arc.</p>
      </div>
      <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3" data-testid="sn-stock-desk-list">
        {STOCK_DESK.stocks.map((s) => {
          const r = rows?.find((x) => x.token === s.token);
          const open = r && (r.buy === "open" || r.sell === "open");
          return (
            <li key={s.token}>
              <button type="button" onClick={() => setPick(s.token)}
                className={clsx("w-full rounded-xl border px-2.5 py-2 text-left transition", pick === s.token ? "border-emerald-400/40 bg-emerald-400/[0.06]" : "border-white/[0.07] hover:border-white/20")}>
                <span className="flex items-center justify-between gap-1">
                  <span className="text-sm font-semibold">{s.ticker}</span>
                  <span className="font-mono text-[11px] tabular-nums text-white/80">{fmtUsd(r?.priceUsd)}</span>
                </span>
                <span className="block truncate text-[10px] text-mut">{!rows ? "…" : open ? s.name : "Not available yet"}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {stock && <DeskTrade key={stock.token} stock={stock} row={row} status={st.data ?? null} ack={ack} onTraded={() => setBump((b) => b + 1)} />}
    </div>
  );
}

function Leg({ label, children, right }: { label: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="rounded-2xl border border-white/[0.07] bg-black/20 px-4 py-3.5 transition focus-within:border-white/25 focus-within:bg-black/30">
      <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-[0.12em] text-mut"><span>{label}</span>{right}</div>
      <div className="mt-2 flex items-center gap-2">{children}</div>
    </div>
  );
}
const Pill = ({ text }: { text: string }) => (
  <span className="shrink-0 rounded-full border border-white/10 bg-white/[0.06] px-3 py-1 text-[13px] font-semibold text-white">{text}</span>
);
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

function DeskTrade({ stock, row, status, ack, onTraded }: { stock: DeskStock; row: DeskStockStatus | null; status: DeskStatus | null; ack: boolean; onTraded: () => void }) {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [text, setText] = useState("");
  const [q, setQ] = useState<Quote | null>(null);
  const [step, setStep] = useState<"" | "sign" | "confirm">("");
  const [tick, setTick] = useState(0);
  const bal = useDeskBalances(address, tick).data ?? null;
  const seq = useRef(0);
  const dec = side === "buy" ? 6 : stock.decimals;
  const amount = useMemo(() => { const v = decimalToRawExact(text, dec); return v && v > 0n ? v : null; }, [text, dec]);
  const payBal = bal ? (side === "buy" ? bal[STOCK_DESK!.usdc.toLowerCase()] : bal[stock.token.toLowerCase()]) ?? null : null;
  const sideState = row ? (side === "buy" ? row.buy : row.sell) : null;
  const closed = sideState && sideState !== "open" ? sideText(sideState, side, stock.ticker) : "";
  // the most this side can take now: the desk's live cap, and the wallet's balance
  const deskMax = row ? BigInt(side === "buy" ? row.maxBuyUsdc : row.maxSellRaw) : null;
  const maxIn = deskMax !== null && payBal !== null ? (BigInt(payBal) < deskMax ? BigInt(payBal) : deskMax) : deskMax;

  const fetchQuote = useCallback(async (): Promise<Quote | null> => {
    if (!amount) { setQ(null); return null; }
    const n = ++seq.current;
    const r = await fetch(withBase(`/api/starknet/stock-desk?token=${stock.token}&side=${side}&amount=${amount}&slippage=${SLIPPAGE_BPS}`))
      .then((x) => x.json() as Promise<Quote>).catch(() => ({ ok: false, why: "No price right now." }) as Quote);
    if (n === seq.current) setQ(r);
    return r;
  }, [amount, side, stock.token]);

  useEffect(() => { setQ(null); }, [side]);
  useEffect(() => {
    if (closed) return;
    const t = setTimeout(() => void fetchQuote(), 150); // debounce typing
    const i = setInterval(() => { if (document.visibilityState === "visible") void fetchQuote(); }, REQUOTE_MS);
    return () => { clearTimeout(t); clearInterval(i); };
  }, [fetchQuote, closed]);

  const busy = step !== "";
  const out = q?.ok ? BigInt(q.out) : null;
  // shown the moment an amount is typed: the live price less the desk fee (the exact quote follows)
  const est = useMemo(() => {
    const px = row?.priceUsd, fee = row?.spreadBps;
    if (!amount || !(px && px > 0) || fee == null) return null;
    const k = 1 - fee / 10_000;
    if (side === "buy") return BigInt(Math.floor(((Number(amount) / 1e6) * k / px) * 1e6)) * 10n ** BigInt(Math.max(0, stock.decimals - 6));
    return BigInt(Math.floor((Number(amount) / 10 ** stock.decimals) * px * k * 1e6));
  }, [amount, row?.priceUsd, row?.spreadBps, side, stock.decimals]);
  const shown = out ?? est;
  const short = !!amount && payBal !== null && amount > BigInt(payBal);
  const outDec = side === "buy" ? stock.decimals : 6;
  const outSym = side === "buy" ? stock.ticker : "USDC";
  const inSym = side === "buy" ? "USDC" : stock.ticker;

  function setRaw(v: bigint) { setText(v > 0n ? rawToDecimal(v, dec) : ""); }

  async function go() {
    if (!conn || !STOCK_DESK || !amount) return;
    setStep("sign");
    try {
      // a fresh quote right before signing: its signed price is good for 25 s
      const fresh = await fetchQuote();
      if (!fresh?.ok) throw new Error(fresh?.why ?? "No price right now.");
      const sp = signedOf(fresh);
      const calls = side === "buy"
        ? buyCalls(STOCK_DESK.desk, STOCK_DESK.usdc, stock.token, amount, BigInt(fresh.minOut), sp)
        : sellCalls(STOCK_DESK.desk, stock.token, amount, BigInt(fresh.minOut), sp);
      const h = await executeStarknet(conn, calls.map(toCall));
      setStep("confirm");
      // "sent" is a status, never a fill: the toast says Bought/Sold only once the receipt has landed
      const r = await waitStarknetTx(h);
      if (r.state === "reverted") throw new Error(`Not filled, nothing changed hands${r.reason ? `: ${r.reason}` : ""}`);
      if (r.state === "timeout") { toast({ kind: "info", text: `Still confirming on Starknet (${h.slice(0, 10)}…). Your balance updates when it lands.` }); return; }
      toast({ kind: "ok", text: side === "buy" ? `Bought ${fmtUnits(fresh.out, stock.decimals)} ${stock.ticker} for ${fmtUnits(amount, 6, 2)} USDC.` : `Sold ${fmtUnits(amount, stock.decimals)} ${stock.ticker} for ${fmtUnits(fresh.out, 6, 2)} USDC.` });
      setText("");
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled - nothing was sent." : m });
    } finally {
      setStep("");
      setTick((t) => t + 1);
      onTraded();
    }
  }

  const fee = q?.ok ? q.spreadBps : row?.spreadBps ?? null;
  const price = q?.ok ? q.priceUsd : row?.priceUsd ?? null;
  const yourPrice = price != null && fee != null ? price * (side === "buy" ? 1 + fee / 10_000 : 1 - fee / 10_000) : null;

  return (
    <div className="glass space-y-0 rounded-3xl p-4 sm:p-5" data-testid="sn-stock-desk-trade">
      <div className="relative grid grid-cols-2 rounded-2xl border border-white/[0.06] bg-black/25 p-1" role="tablist" aria-label="Side">
        <span aria-hidden className={clsx("absolute inset-y-1 left-1 w-[calc(50%-4px)] rounded-xl transition-all duration-300 ease-out",
          side === "buy" ? "translate-x-0 bg-gradient-to-b from-emerald-400/25 to-emerald-500/10 ring-1 ring-emerald-400/30" : "translate-x-full bg-gradient-to-b from-rose-400/25 to-rose-500/10 ring-1 ring-rose-400/30")} />
        {(["buy", "sell"] as const).map((k) => (
          <button key={k} type="button" role="tab" aria-selected={side === k} disabled={busy} onClick={() => { setSide(k); setText(""); }}
            className={clsx("relative z-10 rounded-xl py-2 text-[13px] font-bold tracking-wide transition", side === k ? (k === "buy" ? "text-emerald-200" : "text-rose-200") : "text-mut hover:text-white")}>
            {k === "buy" ? "Buy" : "Sell"}
          </button>
        ))}
      </div>

      <div className="mt-3 space-y-1.5">
        <Leg label="You pay" right={address ? (
          <button type="button" disabled={busy || !maxIn} className="hover:text-white" onClick={() => maxIn && setRaw(maxIn)}>
            Balance {payBal === null ? DASH : fmtUnits(payBal, dec, side === "buy" ? 2 : 6)} · Max
          </button>
        ) : null}>
          <input value={text} onChange={(e) => setText(e.target.value)} inputMode="decimal" placeholder="0.0" disabled={busy} aria-label="Amount"
            className="min-h-11 min-w-0 flex-1 bg-transparent font-mono text-[26px] font-semibold tabular-nums text-white outline-none placeholder:text-white/20" />
          <Pill text={inSym} />
        </Leg>
        <div className="relative z-10 -my-4 flex justify-center">
          <button type="button" disabled={busy} aria-label="Switch buy and sell" onClick={() => { setSide((v) => (v === "buy" ? "sell" : "buy")); setText(""); }}
            className="grid h-9 w-9 place-items-center rounded-xl border border-white/10 bg-[#121218] text-white/70 shadow-lg transition hover:rotate-180 hover:border-white/25 hover:text-white">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M7 4v16M7 20l-3-3M7 20l3-3M17 20V4M17 4l-3 3M17 4l3 3" /></svg>
          </button>
        </div>
        <Leg label="You receive">
          <span className={clsx("min-w-0 flex-1 truncate font-mono text-[26px] font-semibold tabular-nums", out !== null ? "text-white" : shown !== null ? "text-white/60" : "text-white/25")}>
            {shown !== null ? `${out === null ? "≈ " : ""}${fmtUnits(shown, outDec, side === "buy" ? 6 : 2)}` : "0.0"}
          </span>
          <Pill text={outSym} />
        </Leg>
      </div>
      <div className="mt-2 grid grid-cols-4 gap-1.5">
        {(side === "buy" ? [10, 50, 100, 500] : [25, 50, 75, 100]).map((v) => {
          const raw = side === "buy" ? BigInt(v) * 1_000_000n : payBal !== null ? (BigInt(payBal) * BigInt(v)) / 100n : null;
          return (
            <button key={v} type="button" disabled={busy || raw === null || raw === 0n} onClick={() => raw !== null && setRaw(raw)}
              className={clsx("rounded-xl border py-2 font-mono text-[12px] font-semibold transition active:scale-95 disabled:opacity-40",
                side === "buy" && text === String(v) ? "border-emerald-400/40 bg-emerald-400/10 text-emerald-200" : "border-white/[0.07] bg-white/[0.025] text-white/75 hover:border-white/20 hover:text-white")}>
              {side === "buy" ? `$${v}` : v === 100 ? "Max" : `${v}%`}
            </button>
          );
        })}
      </div>

      <div className="mt-2 min-h-[18px] px-1 text-[11px]" data-testid="sn-stock-desk-quote">
        {closed ? <span className="text-mut">{closed}</span>
          : !amount ? <span className="text-mut">Desk can fill up to {deskMax === null ? DASH : side === "buy" ? `${fmtUnits(deskMax, 6, 2)} USDC` : `${fmtUnits(deskMax, stock.decimals)} ${stock.ticker}`} right now</span>
          : q && !q.ok ? (
            <span className="text-warn">
              {q.why}
              {q.maxIn && BigInt(q.maxIn) > 0n && <button type="button" className="ml-1 underline" onClick={() => setRaw(maxIn !== null && maxIn < BigInt(q.maxIn!) ? maxIn : BigInt(q.maxIn!))}>Use the max</button>}
            </span>
          )
          : !q ? <span className="text-mut">{est !== null ? "Exact quote loading…" : "Getting a live price…"}</span>
          : <Rows rows={[
              ["Market price", fmtUsd(price)],
              [side === "buy" ? "Your price (incl. fee)" : "Your price (after fee)", fmtUsd(yourPrice)],
              ["Fee", q.ok ? `${pct(fee)} (${fmtUnits(q.fee, 6, 2)} USDC)` : DASH],
              ["Minimum received", q.ok ? `${fmtUnits(q.minOut, outDec, side === "buy" ? 6 : 2)} ${outSym}` : DASH],
              ["Arrives", "~2 s"],
            ]} />}
      </div>
      {price != null && (
        <p className="px-1 text-[11px] text-mut">
          Fee {pct(fee)} · spread {pct(fee)} over the market price {fmtUsd(price)} · fills within {(SLIPPAGE_BPS / 100).toFixed(2)}% of this or nothing is sent
        </p>
      )}

      {!conn ? <div className="mt-4"><StarknetConnect /></div> : (
        <button type="button" onClick={() => void go()} data-testid="sn-stock-desk-go"
          disabled={busy || !ack || !amount || !q?.ok || short || !!closed || status?.paused === true}
          className={clsx("relative mt-4 flex w-full items-center justify-center gap-2 overflow-hidden rounded-2xl py-3.5 text-[15px] font-bold tracking-wide transition active:scale-[0.99] disabled:cursor-not-allowed",
            "disabled:bg-white/[0.05] disabled:text-white/35 disabled:shadow-none",
            side === "buy" ? "bg-gradient-to-b from-emerald-400 to-emerald-600 text-[#04160e] hover:brightness-110" : "bg-gradient-to-b from-rose-400 to-rose-600 text-white hover:brightness-110")}>
          {busy && <span aria-hidden className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" />}
          {step === "sign" ? "Confirm in your wallet…" : step === "confirm" ? "Confirming on Starknet…"
            : !ack ? "Confirm the notice below" : closed ? "Not available yet" : short ? "Not enough balance"
            : amount && !q ? "Getting quote…" : side === "buy" ? `Buy ${stock.ticker}` : `Sell ${stock.ticker}`}
        </button>
      )}
    </div>
  );
}
