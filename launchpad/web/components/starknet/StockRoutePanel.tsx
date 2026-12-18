"use client";
// Uni stocks on Starknet, DIRECT (no reserve): laid out like StockDeskPanel / Arc's MirrorTrade (Buy/Sell switch,
// "You pay", "You receive", size chips, rows, one big button). One click = one Starknet signature; the real stock is
// bought (or sold) on Robinhood Chain through the Arc instant route and the result lands in the same Starknet wallet
// (lib/starknet/stockRoute.ts, /api/starknet/stock-route). Nothing is shown as bought or sold before it has landed:
// the order's stage is read from chain by the keeper tick the page polls.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { executeStarknet } from "@/lib/client/communityWallets";
import { decimalToRawExact, fmtUnits, rawToDecimal, waitStarknetTx } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { usePoll } from "@/lib/client/poll";
import { useToast } from "@/components/Toast";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { withBase } from "@/lib/basePath";
import { mirrorDeploymentFor } from "@/lib/mirrors";
import type { StockOrder, StockRouteQuote } from "@/lib/server/starknet/stockRoute";

const DASH = "-";
const MIN_BUY = 5; // ROUTE_BUY_MIN_USDC
const PREVIEW_USER = "0x000000000000000000000000000000000000dEaD"; // a preview quote is never signed
interface Mirror { copy: string; arcToken: string; symbol: string; decimals: number }
interface Pick { token: string; copy: string; ticker: string; name: string; decimals: number }

const STAGE: Record<string, string> = {
  paying: "Circle is moving your USDC to Arc (~40 s)",
  buying: "Buying the real stock on Robinhood Chain",
  delivering: "Sending your stock to Starknet",
  done: "Landed in your Starknet wallet",
  refunding: "Not filled: your USDC is on its way back",
  refunded: "Refunded to your Starknet wallet",
  sending: "Moving your stock to Arc",
  selling: "Selling the real stock on Robinhood Chain",
  "paying-out": "Sending your USDC to Starknet",
  returned: "Not sold: your stock was sent back",
};

/** The Uni stocks that have a Starknet copy (a checked Hyperlane route from Arc). */
function useRoutable(): Pick[] | null {
  const m = usePoll<{ mirrors: Mirror[] }>(withBase("/api/starknet/mirrors"), { every: 60_000 }).data;
  return useMemo(() => {
    if (!m) return null;
    const stocks = mirrorDeploymentFor(5042)?.stocks ?? [];
    return m.mirrors.flatMap((x) => {
      const s = stocks.find((t) => t.token.toLowerCase() === x.arcToken.toLowerCase());
      return s ? [{ token: s.token, copy: x.copy, ticker: s.mirrorSymbol, name: s.name, decimals: x.decimals }] : [];
    });
  }, [m]);
}

export function StockRoutePanel({ ack }: { ack: boolean }) {
  const live = usePoll<{ live: boolean }>(withBase("/api/starknet/stock-route?live=1"), { every: 60_000 }).data?.live ?? false;
  const list = useRoutable();
  const [pick, setPick] = useState<string | null>(null);
  if (!live || !list?.length) return null;
  const stock = list.find((s) => s.token === pick) ?? null;
  return (
    <div className="space-y-3" data-testid="sn-stock-route">
      <div>
        <p className="font-semibold">Uni stocks <span className="text-[11px] font-normal text-mut">· the real stock, bought on Robinhood Chain</span></p>
        <p className="text-[11px] text-mut">One signature. Each buy buys the real share on Robinhood Chain and locks it; the Uni stock lands in this wallet in about 2 minutes. Not an issuer token.</p>
      </div>
      <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3" data-testid="sn-stock-route-list">
        {list.map((s) => (
          <li key={s.token}>
            <button type="button" onClick={() => setPick(s.token)}
              className={clsx("w-full rounded-xl border px-2.5 py-2 text-left transition", pick === s.token ? "border-emerald-400/40 bg-emerald-400/[0.06]" : "border-white/[0.07] hover:border-white/20")}>
              <span className="block text-sm font-semibold">{s.ticker}</span>
              <span className="block truncate text-[10px] text-mut">{s.name}</span>
            </button>
          </li>
        ))}
      </ul>
      {stock && <RouteTrade key={stock.token} stock={stock} ack={ack} />}
      <Orders />
    </div>
  );
}

function Leg({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-2xl border border-white/[0.07] bg-black/20 px-4 py-3.5 transition focus-within:border-white/25 focus-within:bg-black/30">
      <div className="text-[10px] font-semibold uppercase tracking-[0.12em] text-mut">{label}</div>
      <div className="mt-2 flex items-center gap-2">{children}</div>
    </div>
  );
}
const Pill = ({ text }: { text: string }) => <span className="shrink-0 rounded-full border border-white/10 bg-white/[0.06] px-3 py-1 text-[13px] font-semibold text-white">{text}</span>;
function Rows({ rows }: { rows: [string, string][] }) {
  return (
    <span className="mt-1 block space-y-1 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
      {rows.map(([k, v]) => (
        <span key={k} className="flex items-center justify-between gap-3 text-[12px]"><span className="text-mut">{k}</span><span className="font-mono tabular-nums text-white/90">{v}</span></span>
      ))}
    </span>
  );
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(withBase(path), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? j.why ?? "No route right now.");
  return j as T;
}

function RouteTrade({ stock, ack }: { stock: Pick; ack: boolean }) {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [text, setText] = useState("");
  const [est, setEst] = useState<{ out: bigint; why?: string } | null>(null);
  const [step, setStep] = useState<"" | "quote" | "sign" | "confirm" | "track">("");
  const [stage, setStage] = useState("");
  const seq = useRef(0);
  const dec = side === "buy" ? 6 : stock.decimals;
  const amount = useMemo(() => { const v = decimalToRawExact(text, dec); return v && v > 0n ? v : null; }, [text, dec]);

  // a preview of what lands (the Arc route's own quote, never signed); the real quote is taken on the click
  const preview = useCallback(async () => {
    if (!amount) { setEst(null); return; }
    const n = ++seq.current;
    try {
      const j = side === "buy"
        ? await post<{ uniOut: string }>("/api/mirror/route-buy", { user: PREVIEW_USER, token: stock.token, usdcIn: amount.toString() }).then((x) => ({ out: BigInt(x.uniOut) }))
        : await post<{ usdcOut: string }>("/api/mirror/route-sell-quote", { token: stock.token, amount: amount.toString() }).then((x) => ({ out: BigInt(x.usdcOut) }));
      if (n === seq.current) setEst(j);
    } catch (e) {
      if (n === seq.current) setEst({ out: 0n, why: e instanceof Error ? e.message : "No route right now." });
    }
  }, [amount, side, stock.token]);
  useEffect(() => { setEst(null); }, [side]);
  useEffect(() => { const t = setTimeout(() => void preview(), 400); return () => clearTimeout(t); }, [preview]);

  const busy = step !== "";
  const small = side === "buy" && !!amount && amount < BigInt(MIN_BUY) * 1_000_000n;
  const outDec = side === "buy" ? stock.decimals : 6;
  const outSym = side === "buy" ? stock.ticker : "USDC";
  const inSym = side === "buy" ? "USDC" : stock.ticker;

  async function track(id: string) {
    setStep("track");
    for (let i = 0; i < 120; i++) {
      const o = await post<StockOrder>("/api/starknet/stock-route", { action: "tick", id }).catch(() => null);
      if (o) {
        setStage(o.stage);
        if (o.stage === "done") { toast({ kind: "ok", text: side === "buy" ? `${stock.ticker} is on its way into your wallet (Hyperlane, under a minute).` : "Sold: your USDC is on its way to Starknet." }); return; }
        if (o.stage === "refunded" || o.stage === "returned") { toast({ kind: "info", text: STAGE[o.stage] }); return; }
      }
      await new Promise((r) => setTimeout(r, 3_000));
    }
    toast({ kind: "info", text: "Still moving: the order keeps going without this page. It shows under Your orders." });
  }

  async function go() {
    if (!conn || !address || !amount) return;
    setStep("quote");
    try {
      const q = await post<StockRouteQuote>("/api/starknet/stock-route", side === "buy"
        ? { action: "buy", snUser: address, token: stock.token, usdcIn: amount.toString() }
        : { action: "sell", snUser: address, token: stock.token, amount: amount.toString() });
      setStep("sign");
      const h = await executeStarknet(conn, q.calls);
      setStep("confirm");
      const r = await waitStarknetTx(h);
      if (r.state === "reverted") throw new Error(`Nothing was sent${r.reason ? `: ${r.reason}` : ""}`);
      setText("");
      await track(q.id);
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled - nothing was sent." : m });
    } finally {
      setStep("");
    }
  }

  return (
    <div className="glass space-y-0 rounded-3xl p-4 sm:p-5" data-testid="sn-stock-route-trade">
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
        <Leg label="You pay">
          <input value={text} onChange={(e) => setText(e.target.value)} inputMode="decimal" placeholder="0.0" disabled={busy} aria-label="Amount"
            className="min-h-11 min-w-0 flex-1 bg-transparent font-mono text-[26px] font-semibold tabular-nums text-white outline-none placeholder:text-white/20" />
          <Pill text={inSym} />
        </Leg>
        <Leg label="You receive">
          <span className={clsx("min-w-0 flex-1 truncate font-mono text-[26px] font-semibold tabular-nums", est?.out ? "text-white/80" : "text-white/25")}>
            {est?.out ? `≈ ${fmtUnits(est.out, outDec, side === "buy" ? 6 : 2)}` : "0.0"}
          </span>
          <Pill text={outSym} />
        </Leg>
      </div>
      {side === "buy" && (
        <div className="mt-2 grid grid-cols-4 gap-1.5">
          {[10, 50, 100, 500].map((v) => (
            <button key={v} type="button" disabled={busy} onClick={() => setText(rawToDecimal(BigInt(v) * 1_000_000n, 6))}
              className="rounded-xl border border-white/[0.07] bg-white/[0.025] py-2 font-mono text-[12px] font-semibold text-white/75 transition hover:border-white/20 hover:text-white active:scale-95">${v}</button>
          ))}
        </div>
      )}
      <div className="mt-2 min-h-[18px] px-1 text-[11px]" data-testid="sn-stock-route-quote">
        {small ? <span className="text-warn">Buys start at ${MIN_BUY}.</span>
          : est?.why ? <span className="text-warn">{est.why}</span>
          : step === "track" ? <span className="text-mut">{STAGE[stage] ?? "Working…"}</span>
          : <Rows rows={[
              ["Route", side === "buy" ? "Starknet → Arc → Robinhood Chain → Starknet" : "Starknet → Arc → Robinhood Chain → Starknet"],
              ["Arrives", side === "buy" ? "~2 min" : "~1.5 min"],
              ["Network costs", side === "buy" ? "Circle + bridge, in the price" : "~10 STRK Hyperlane fee + Circle"],
              ["If it can't fill", side === "buy" ? "USDC back to this wallet" : "Stock back to this wallet"],
            ]} />}
      </div>
      {!conn ? <div className="mt-4"><StarknetConnect /></div> : (
        <button type="button" onClick={() => void go()} data-testid="sn-stock-route-go" disabled={busy || !ack || !amount || small || !!est?.why}
          className={clsx("relative mt-4 flex w-full items-center justify-center gap-2 overflow-hidden rounded-2xl py-3.5 text-[15px] font-bold tracking-wide transition active:scale-[0.99] disabled:cursor-not-allowed disabled:bg-white/[0.05] disabled:text-white/35",
            side === "buy" ? "bg-gradient-to-b from-emerald-400 to-emerald-600 text-[#04160e] hover:brightness-110" : "bg-gradient-to-b from-rose-400 to-rose-600 text-white hover:brightness-110")}>
          {busy && <span aria-hidden className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" />}
          {step === "quote" ? "Getting your route…" : step === "sign" ? "Confirm in your wallet…" : step === "confirm" ? "Confirming on Starknet…" : step === "track" ? (STAGE[stage] ?? "Working…")
            : !ack ? "Confirm the notice below" : side === "buy" ? `Buy ${stock.ticker}` : `Sell ${stock.ticker}`}
        </button>
      )}
    </div>
  );
}

function Orders() {
  const { address } = useStarknetWallet();
  const o = usePoll<{ orders: StockOrder[] }>(address ? withBase(`/api/starknet/stock-route?user=${address}`) : null, { every: 15_000 }).data?.orders ?? [];
  if (!o.length) return null;
  return (
    <div className="rounded-2xl border border-white/[0.07] p-3" data-testid="sn-stock-route-orders">
      <p className="mb-1 text-[11px] font-semibold uppercase tracking-[0.12em] text-mut">Your orders</p>
      <ul className="space-y-1 text-[12px]">
        {o.slice(0, 8).map((x) => (
          <li key={x.id} className="flex items-center justify-between gap-2">
            <span>{x.side === "buy" ? "Buy" : "Sell"} · {x.side === "buy" ? `${fmtUnits(x.amount, 6, 2)} USDC` : DASH}</span>
            <span className="text-mut">{STAGE[x.stage] ?? x.stage}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
