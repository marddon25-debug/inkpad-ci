"use client";
// AUTO ORDERS for the bundle: stop-loss, take-profit and limit orders on the bundle wallets, triggered by the
// token's price, its market cap, or a % move from when the order was set. They run IN THIS TAB: the wallet
// keys never leave the browser, so the tab has to stay open for an order to fire (the panel says so, and
// warns before the tab closes while one is armed). Price is read every 3 s; a triggered order runs through
// the same leg engine as the trade desk (simulated, floored at the worst fill) and is then marked done.
import { explainTradeError } from "@/lib/client/tradeErrors";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Address, Hex } from "viem";
import type { LegState } from "@/lib/client/arcWalletBundle";
import { ARC_ENGINE, type BundleEngine } from "@/lib/client/bundle/engine";
import type { DeskRun } from "@/components/bundle/BundleTradeDesk";
import { useToast } from "@/components/Toast";
import { Close } from "@/components/icons";

const SUPPLY = 1_000_000_000; // every launcher token: fixed 1B supply
const POLL_MS = 3_000;
type Kind = "price_below" | "price_above" | "mcap_below" | "mcap_above" | "drop_pct" | "rise_pct";
type Order = {
  id: string; side: "buy" | "sell"; kind: Kind; value: number; ref: number; // ref = price when set (for % moves)
  pct: number; target: "all" | "selected"; selected: string[];
  status: "armed" | "running" | "done" | "failed"; note?: string; createdAt: number;
};
type Pos = { address: Address; secret: Hex; usdc: bigint; tokens: bigint };

const KINDS: { k: Kind; label: string; unit: string }[] = [
  { k: "drop_pct", label: "Price drops by", unit: "%" },
  { k: "rise_pct", label: "Price rises by", unit: "%" },
  { k: "price_below", label: "Price at or below", unit: "$" },
  { k: "price_above", label: "Price at or above", unit: "$" },
  { k: "mcap_below", label: "Market cap at or below", unit: "$" },
  { k: "mcap_above", label: "Market cap at or above", unit: "$" },
];
const fmtPrice = (n: number) => (n === 0 ? "$0" : n < 0.0001 ? `$${n.toPrecision(3)}` : `$${n.toLocaleString("en-US", { maximumFractionDigits: 6 })}`);
const fmtCap = (n: number) => (n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${n.toFixed(0)}`);
const describe = (o: Order) => {
  const k = KINDS.find((x) => x.k === o.kind)!;
  const v = o.kind.startsWith("mcap") ? fmtCap(o.value) : o.kind.endsWith("pct") ? `${o.value}%` : fmtPrice(o.value);
  return `${o.side === "sell" ? "Sell" : "Buy"} ${o.pct}% when ${k.label.toLowerCase()} ${v}`;
};
const hit = (o: Order, price: number) => {
  const cap = price * SUPPLY;
  switch (o.kind) {
    case "price_below": return price <= o.value;
    case "price_above": return price >= o.value;
    case "mcap_below": return cap <= o.value;
    case "mcap_above": return cap >= o.value;
    case "drop_pct": return o.ref > 0 && price <= o.ref * (1 - o.value / 100);
    case "rise_pct": return o.ref > 0 && price >= o.ref * (1 + o.value / 100);
  }
};

export function BundleAutoOrders(p: {
  token: Address; symbol: string; positions: Pos[]; selected: Set<string>; feeBps: number;
  busy: boolean; onLegs: (s: LegState[]) => void; refresh: () => Promise<void>;
  /** The run's legs, before it starts (the results panel retries the failed ones). */
  onRun?: (r: DeskRun) => void;
  oneTx?: boolean;
  referrer?: Address | null;
  /** The chain's engine (Arc by default): reads, trades and the price. */
  engine?: BundleEngine;
}) {
  const toast = useToast();
  const E = p.engine ?? ARC_ENGINE;
  const { ownGasReserve: OWN_BUY_GAS_RESERVE, readPositions: readBundlePositions, runLegsBulk } = E;
  const key = `bundle:auto:${p.token.toLowerCase()}`;
  const [orders, setOrders] = useState<Order[]>([]);
  const [price, setPrice] = useState(0);
  const [side, setSide] = useState<"sell" | "buy">("sell");
  const [kind, setKind] = useState<Kind>("drop_pct");
  const [value, setValue] = useState("20");
  const [pct, setPct] = useState(100);
  // Which wallets the order trades: every wallet, the ticked rows, or one wallet.
  const [who, setWho] = useState<string>("auto");
  const ordersRef = useRef(orders);
  ordersRef.current = orders;
  const posRef = useRef(p.positions);
  posRef.current = p.positions;

  // Orders persist in this browser (they can only run here anyway).
  useEffect(() => { try { setOrders(JSON.parse(localStorage.getItem(key) || "[]")); } catch { setOrders([]); } }, [key]);
  const save = useCallback((next: Order[] | ((o: Order[]) => Order[])) => {
    setOrders((cur) => {
      const v = typeof next === "function" ? next(cur) : next;
      try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* private window */ }
      return v;
    });
  }, [key]);

  const fire = useCallback(async (o: Order, now: number) => {
    save((list) => list.map((x) => (x.id === o.id ? { ...x, status: "running" } : x)));
    let pool = posRef.current.filter((w) => o.target === "all" || o.selected.includes(w.address.toLowerCase()));
    // size from balances read NOW (the table's can be seconds old): a wallet that just bought is in the order
    const fresh = await readBundlePositions(p.token, pool.map((w) => w.address)).catch(() => null);
    if (fresh) pool = pool.map((w, i) => (fresh[i]?.ok ? { ...w, usdc: fresh[i].usdc, tokens: fresh[i].tokens } : w));
    const legs = pool.map((w) => ({
      address: w.address, secret: w.secret,
      amount: o.side === "sell" ? (w.tokens * BigInt(o.pct)) / 100n : w.usdc > OWN_BUY_GAS_RESERVE ? ((w.usdc - OWN_BUY_GAS_RESERVE) * BigInt(o.pct)) / 100n : 0n,
    })).filter((l) => l.amount > 0n);
    try {
      if (!legs.length) throw new Error(o.side === "sell" ? "no wallet holds tokens" : `no wallet has spendable ${E.quote}`);
      p.onRun?.({ side: o.side, legs: legs.map((l) => ({ ...l, held: pool.find((w) => w.address === l.address)?.tokens ?? 0n })) });
      const r = await runLegsBulk({ token: p.token, side: o.side, legs, feeBps: p.feeBps, oneTx: p.oneTx, referrer: p.referrer, onLeg: p.onLegs });
      save((list) => list.map((x) => (x.id === o.id ? { ...x, status: r.ok ? "done" : "failed", note: `${r.ok}/${legs.length} wallets at ${fmtPrice(now)}` } : x)));
      toast({ kind: r.ok ? "ok" : "err", text: `${describe(o)} · ${r.ok}/${legs.length} filled` });
      await p.refresh();
    } catch (e) {
      save((list) => list.map((x) => (x.id === o.id ? { ...x, status: "failed", note: explainTradeError(e).slice(0, 80) || "failed" } : x)));
    }
  }, [p, save, toast, OWN_BUY_GAS_RESERVE, readBundlePositions, runLegsBulk]);

  // Price watcher: every 3 s while any order is armed (and once on load for the reference price).
  const armed = orders.filter((o) => o.status === "armed").length;
  useEffect(() => {
    let dead = false;
    const tick = async () => {
      try {
        const px = await E.priceUsd(p.token);
        if (dead || !px) return;
        setPrice(px);
        if (p.busy) return; // another bundle action is running; check again next tick
        const due = ordersRef.current.find((o) => o.status === "armed" && hit(o, px));
        if (due) await fire(due, px);
      } catch { /* a missed tick: the next one reads again */ }
    };
    void tick();
    if (!armed) return () => { dead = true; };
    const id = setInterval(() => void tick(), POLL_MS);
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => { dead = true; clearInterval(id); window.removeEventListener("beforeunload", warn); };
  }, [armed, p.token, p.busy, fire, E]);

  const add = () => {
    const v = Number(value);
    if (!(v > 0)) { toast({ kind: "err", text: "Enter a trigger value above 0." }); return; }
    if (kind.endsWith("pct") && v >= 100 && kind === "drop_pct") { toast({ kind: "err", text: "A drop must be under 100%." }); return; }
    if (!price && kind.endsWith("pct")) { toast({ kind: "err", text: "Waiting for the current price…" }); return; }
    const o: Order = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, side, kind, value: v, ref: price, pct,
      ...(who === "all" ? { target: "all" as const, selected: [] }
        : who === "auto" ? (p.selected.size ? { target: "selected" as const, selected: [...p.selected] } : { target: "all" as const, selected: [] })
        : { target: "selected" as const, selected: [who] }),
      status: "armed", createdAt: Date.now(),
    };
    if (hit(o, price)) { toast({ kind: "err", text: "That trigger is already met at today's price - use the trade desk to trade now." }); return; }
    save((list) => [o, ...list]);
    toast({ kind: "ok", text: `Armed: ${describe(o)}` });
  };

  const k = KINDS.find((x) => x.k === kind)!;
  const field = "w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-2 text-[13px] text-fg outline-none focus:border-acc/50";
  return (
    <div className="glass space-y-3 p-4">
      <div className="flex items-center justify-between">
        <span className="font-display text-sm font-bold">Auto orders</span>
        <span className="font-mono text-[11px] text-mut">{price ? `${fmtPrice(price)} · cap ${fmtCap(price * SUPPLY)}` : "reading price…"}</span>
      </div>
      <div className="grid grid-cols-2 rounded-lg border border-white/10 p-0.5 text-[12px]">
        {(["sell", "buy"] as const).map((s) => (
          <button key={s} onClick={() => setSide(s)} className={`rounded-md py-1.5 font-semibold capitalize ${side === s ? (s === "sell" ? "bg-down/20 text-down" : "bg-up/20 text-up") : "text-mut"}`}>{s === "sell" ? "Stop-loss / take-profit" : "Limit buy"}</button>
        ))}
      </div>
      <div className="grid grid-cols-[1fr_96px] gap-2">
        <select value={kind} onChange={(e) => setKind(e.target.value as Kind)} className={field}>
          {KINDS.map((x) => <option key={x.k} value={x.k}>{x.label}</option>)}
        </select>
        <label className="relative">
          <input value={value} onChange={(e) => setValue(e.target.value)} inputMode="decimal" className={`${field} pr-6 text-right font-mono`} aria-label="Trigger value" />
          <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] text-mut">{k.unit}</span>
        </label>
      </div>
      <label className="flex items-center gap-2 text-[12px]">
        <span className="w-14 shrink-0 text-mut">Wallets</span>
        <select value={who} onChange={(e) => setWho(e.target.value)} className={`${field} !py-1.5 font-mono text-[12px]`}>
          <option value="auto">{p.selected.size ? `Selected · ${p.selected.size}` : `All · ${p.positions.length}`}</option>
          <option value="all">All wallets · {p.positions.length}</option>
          {p.positions.map((w) => <option key={w.address} value={w.address.toLowerCase()}>{w.address.slice(0, 6)}…{w.address.slice(-4)}{w.tokens > 0n ? "" : " (no tokens)"}</option>)}
        </select>
      </label>
      <div className="flex items-center gap-2 text-[12px]">
        <span className="text-mut">{side === "sell" ? "Sell" : "Spend"}</span>
        {[25, 50, 100].map((n) => <button key={n} onClick={() => setPct(n)} className={`rounded-md px-2 py-1 font-mono text-[11px] ${pct === n ? "bg-white/[0.12] text-fg" : "text-mut hover:text-fg"}`}>{n}%</button>)}
        <input type="range" min={1} max={100} value={pct} onChange={(e) => setPct(+e.target.value)} className="h-1 min-w-0 flex-1 accent-[#ff4fa3]" aria-label="Portion" />
        <span className="w-9 text-right font-mono text-fg">{pct}%</span>
      </div>
      <button onClick={add} className={`w-full rounded-xl py-2 text-[13px] font-semibold ${side === "sell" ? "bg-down/80 text-white hover:bg-down" : "bg-up/80 text-black hover:bg-up"}`}>
        Arm · {who === "auto" ? (p.selected.size ? `${p.selected.size} ticked wallet${p.selected.size === 1 ? "" : "s"}` : `all ${p.positions.length} wallets`) : who === "all" ? `all ${p.positions.length} wallets` : `${who.slice(0, 6)}…${who.slice(-4)}`}
      </button>
      <p className="text-[10px] leading-snug text-mut">Runs in this tab: the wallet keys never leave your browser, so keep it open for orders to fire. Checked every 3 s.</p>

      {orders.length > 0 && (
        <div className="space-y-1.5">
          {orders.map((o) => (
            <div key={o.id} className="flex items-center gap-2 rounded-lg border border-white/[0.06] bg-black/20 px-2.5 py-1.5 text-[11px]">
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${o.status === "armed" ? "animate-pulse bg-acc" : o.status === "done" ? "bg-up" : o.status === "failed" ? "bg-down" : "bg-warn"}`} />
              <span className="min-w-0 flex-1 truncate text-fg" title={o.note}>{describe(o)}<span className="text-mut"> · {o.target === "all" ? "all" : `${o.selected.length} wallets`}{o.note ? ` · ${o.note}` : ""}</span></span>
              <span className="shrink-0 text-mut">{o.status}</span>
              {o.status !== "running" && <button onClick={() => save((l) => l.filter((x) => x.id !== o.id))} aria-label="Remove order" className="text-mut hover:text-fg"><Close size={11} /></button>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
