"use client";
// AUTO ORDERS on the multi-chain bundle desk (Elysium first): Arc's BundleAutoOrders - stop-loss, take-profit and limit
// orders on the bundle wallets, triggered by price, market cap or a % move from when the order was set - over any
// chain's adapter. Like Arc's they run IN THIS TAB (the wallet keys never leave the browser): price is read every 3 s
// from the site's market read, a triggered order runs the desk's own trade (each wallet its own transaction) and is
// marked done. Orders are kept per chain + token in this browser, and the tab warns before closing while one is armed.
import { explainTradeError } from "@/lib/client/tradeErrors";
import { useCallback, useEffect, useRef, useState } from "react";
import { withBase } from "@/lib/basePath";
import { useToast } from "@/components/Toast";

const SUPPLY = 1_000_000_000; // every launcher token: fixed 1B supply
const POLL_MS = 3_000;
type Kind = "price_below" | "price_above" | "mcap_below" | "mcap_above" | "drop_pct" | "rise_pct";
type Order = {
  id: string; side: "buy" | "sell"; kind: Kind; value: number; ref: number;
  pct: number; target: "all" | "selected"; selected: string[];
  status: "armed" | "running" | "done" | "failed"; note?: string; createdAt: number;
};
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

export function AdapterAutoOrders(p: {
  chain: string; token: string; symbol: string; selected: Set<string>;
  /** Runs the desk's trade: `pct` of each target wallet's balance (quote for a buy, tokens for a sell). */
  run: (side: "buy" | "sell", pct: number, wallets: string[] | null) => Promise<{ landed: number; failed: number }>;
}) {
  const toast = useToast();
  const key = `bundle:auto:${p.chain}:${p.token.toLowerCase()}`;
  const [orders, setOrders] = useState<Order[]>([]);
  const [price, setPrice] = useState(0);
  const [side, setSide] = useState<"buy" | "sell">("sell");
  const [kind, setKind] = useState<Kind>("drop_pct");
  const [value, setValue] = useState("");
  const [pct, setPct] = useState(100);
  const [target, setTarget] = useState<"all" | "selected">("all");
  const busy = useRef(false);
  const live = useRef<Order[]>([]);

  useEffect(() => { try { const v = JSON.parse(localStorage.getItem(key) ?? "[]"); setOrders(Array.isArray(v) ? v : []); } catch { setOrders([]); } }, [key]);
  const save = useCallback((next: Order[]) => { live.current = next; setOrders(next); try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* private window */ } }, [key]);
  useEffect(() => { live.current = orders; }, [orders]);

  // warn before the tab closes while an order is armed (it only fires while this tab is open)
  const armed = orders.some((o) => o.status === "armed" || o.status === "running");
  useEffect(() => {
    if (!armed) return;
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [armed]);

  useEffect(() => {
    let dead = false;
    const tick = async () => {
      const d = await fetch(withBase(`/api/token/${p.token}/market?chain=${p.chain}`), { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      const px = Number(d?.market?.priceUsd) || 0;
      if (dead || !(px > 0)) return;
      setPrice(px);
      if (busy.current) return;
      const due = live.current.find((o) => o.status === "armed" && hit(o, px));
      if (!due) return;
      busy.current = true;
      save(live.current.map((o) => (o.id === due.id ? { ...o, status: "running" } : o)));
      try {
        const r = await p.run(due.side, due.pct, due.target === "selected" ? due.selected : null);
        save(live.current.map((o) => (o.id === due.id ? { ...o, status: r.failed && !r.landed ? "failed" : "done", note: `${r.landed} landed${r.failed ? ` · ${r.failed} failed` : ""} at ${fmtPrice(px)}` } : o)));
        toast({ kind: r.failed ? "err" : "ok", text: `Auto order: ${describe(due)} - ${r.landed} landed` });
      } catch (e: any) {
        save(live.current.map((o) => (o.id === due.id ? { ...o, status: "failed", note: explainTradeError(e).slice(0, 120) } : o)));
      } finally { busy.current = false; }
    };
    void tick();
    const id = setInterval(() => void tick(), POLL_MS);
    return () => { dead = true; clearInterval(id); };
  }, [p.token, p.chain, p.run, save, toast]);

  const add = () => {
    const v = Number(value);
    if (!(v > 0)) { toast({ kind: "err", text: "Enter the trigger value." }); return; }
    if (target === "selected" && !p.selected.size) { toast({ kind: "err", text: "Select wallets first, or target all." }); return; }
    const o: Order = { id: `${Date.now()}`, side, kind, value: v, ref: price, pct, target, selected: [...p.selected], status: "armed", createdAt: Date.now() };
    save([o, ...orders]);
    setValue("");
  };
  const unit = KINDS.find((x) => x.k === kind)!.unit;

  return (
    <div className="space-y-2 rounded-lg border border-white/[0.06] p-3 text-[12px]">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold">Auto orders</span>
        <span className="text-mut">stop-loss · take-profit · limit</span>
        <span className="ml-auto font-mono text-mut">{price > 0 ? `${fmtPrice(price)} · ${fmtCap(price * SUPPLY)}` : "reading price…"}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select value={side} onChange={(e) => setSide(e.target.value as "buy" | "sell")} aria-label="Order side" className="rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-fg">
          <option value="sell">Sell</option><option value="buy">Buy</option>
        </select>
        <input value={pct} onChange={(e) => setPct(Math.max(1, Math.min(100, +e.target.value.replace(/[^0-9]/g, "") || 1)))} inputMode="numeric" aria-label="Percent" className="w-14 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" />
        <span className="text-mut">% when</span>
        <select value={kind} onChange={(e) => setKind(e.target.value as Kind)} aria-label="Trigger" className="rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-fg">
          {KINDS.map((k) => <option key={k.k} value={k.k}>{k.label}</option>)}
        </select>
        <input value={value} onChange={(e) => setValue(e.target.value.replace(/[^0-9.]/g, ""))} inputMode="decimal" placeholder={unit} aria-label="Trigger value" className="w-24 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" />
        <select value={target} onChange={(e) => setTarget(e.target.value as "all" | "selected")} aria-label="Wallets" className="rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-fg">
          <option value="all">all wallets</option><option value="selected">selected ({p.selected.size})</option>
        </select>
        <button onClick={add} className="ml-auto rounded-lg border border-acc/40 bg-acc/15 px-3 py-1 font-semibold text-acc">Arm</button>
      </div>
      {orders.length > 0 && (
        <ul className="space-y-1">
          {orders.map((o) => (
            <li key={o.id} className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
              <span className={o.status === "armed" ? "text-acc" : o.status === "done" ? "text-up" : o.status === "failed" ? "text-down" : "text-mut"}>{o.status}</span>
              <span className="text-fg">{describe(o)}</span>
              {o.note && <span className="text-mut">· {o.note}</span>}
              <button onClick={() => save(orders.filter((x) => x.id !== o.id))} className="ml-auto text-mut hover:text-fg" aria-label="Remove order">remove</button>
            </li>
          ))}
        </ul>
      )}
      <p className="text-[10px] text-mut">Orders fire from this tab (your bundle keys never leave the browser), so keep it open while one is armed; the tab warns before it closes.</p>
    </div>
  );
}
