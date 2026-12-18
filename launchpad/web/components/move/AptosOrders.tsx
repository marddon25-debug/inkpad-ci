"use client";
// APTOS ORDERS on a token page: limit, stop, take-profit + stop-loss, trailing stop and % move, UniPad's order types
// (the shared pure rules in lib/live/conditionTypes.ts). Kept in THIS browser (localStorage, per wallet) and checked on
// every live read of the market: every 500 ms while one is armed. When one fires the page quotes fresh and opens the
// wallet at once: nothing is signed for you, and the tab must stay open for it to act.
// Prices here are in APT (testnets carry no USD): an order compares the same unit it was placed in.
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { useToast } from "@/components/Toast";
import { evaluateCondition, newCondition, validateCondition, LAUNCH_SUPPLY, type ConditionInput, type ConditionKind, type ConditionOrder } from "@/lib/live/conditionTypes";
import { ORDER_EXPIRIES } from "@/lib/live/orders";
import { fmtPrice } from "@/lib/format";

const KINDS: { k: ConditionKind; label: string; sellOnly?: boolean }[] = [
  { k: "limit", label: "Limit" }, { k: "stop", label: "Stop" }, { k: "bracket", label: "TP + SL", sellOnly: true },
  { k: "trailing", label: "Trailing", sellOnly: true }, { k: "move", label: "% move" },
];
const key = (maker: string) => `aptos-orders:v1:${maker.toLowerCase()}`;
// The shared validator checks EVM-shaped addresses; Aptos ids are checked here and stand-ins sent there.
const EVM_STANDIN = "0x0000000000000000000000000000000000000001";
const APTOS_ID = /^0x[0-9a-f]{1,64}$/i;

export function loadAptosOrders(maker: string): ConditionOrder[] {
  try { const v = JSON.parse(localStorage.getItem(key(maker)) ?? "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
}
function saveAptosOrders(maker: string, list: ConditionOrder[]) {
  try { localStorage.setItem(key(maker), JSON.stringify(list.slice(-100))); } catch { /* private window: this tab only */ }
}
/** Validate with Aptos ids (the shared rules otherwise). */
export function aptosOrderProblem(input: ConditionInput): string | null {
  if (!APTOS_ID.test(input.maker)) return "Connect a wallet first.";
  if (!APTOS_ID.test(input.token)) return "Not an Aptos token.";
  return validateCondition({ ...input, maker: EVM_STANDIN, token: EVM_STANDIN });
}

export function AptosOrders(p: {
  maker: string; chain: string; token: string; symbol: string; spot: number; decimals: number;
  setArmed: (b: boolean) => void;
  /** Quote fresh and send through the wallet; resolves when committed. `amount` is a decimal string. */
  execute: (side: "buy" | "sell", amount: string, slippageBps: number) => Promise<void>;
}) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<ConditionOrder[]>([]);
  const [side, setSide] = useState<"buy" | "sell">("sell");
  const [kind, setKind] = useState<ConditionKind>("stop");
  const [amount, setAmount] = useState("");
  const [price, setPrice] = useState("");
  const [tp, setTp] = useState("");
  const [trail, setTrail] = useState("10");
  const [move, setMove] = useState("-20");
  const running = useRef(new Set<string>());
  useEffect(() => { setList(loadAptosOrders(p.maker)); }, [p.maker]);
  const mine = useMemo(() => list.filter((o) => o.token === p.token.toLowerCase() && o.chain === p.chain), [list, p.token, p.chain]);
  const armedHere = mine.some((o) => o.status === "armed" || o.status === "triggered");
  useEffect(() => { p.setArmed(armedHere); return () => p.setArmed(false); }, [armedHere]); // eslint-disable-line react-hooks/exhaustive-deps

  const update = (id: string, patch: Partial<ConditionOrder>) => setList((l) => {
    const next = l.map((o) => (o.id === id ? { ...o, ...patch, updatedAt: Date.now() } : o));
    saveAptosOrders(p.maker, next);
    return next;
  });

  // Every live read: evaluate, fire, execute.
  useEffect(() => {
    if (!(p.spot > 0)) return;
    for (const o of mine) {
      if (o.status !== "armed") continue;
      const ev = evaluateCondition(o, p.spot, Date.now(), p.spot * LAUNCH_SUPPLY);
      if (ev.reason === "expired") { update(o.id, { status: "expired" }); continue; }
      if (ev.peak !== undefined) update(o.id, { peak: ev.peak, lastPriceUsd: p.spot });
      if (!ev.fire || running.current.has(o.id)) continue;
      running.current.add(o.id);
      update(o.id, { status: "triggered", triggeredAt: Date.now(), reason: ev.reason, lastPriceUsd: p.spot });
      try { if (Notification?.permission === "granted") new Notification(`${o.symbol} order triggered`, { body: `${ev.reason ?? ""} Confirm in your wallet.` }); } catch { /* no notifications */ }
      void p.execute(o.side, o.amount, o.slippageBps)
        .then(() => { update(o.id, { status: "done" }); toast({ kind: "ok", text: `${o.symbol} order filled` }); })
        .catch((e) => { update(o.id, { status: "armed", reason: String((e as Error)?.message ?? e).slice(0, 120) }); toast({ kind: "err", text: `Order not sent: ${String((e as Error)?.message ?? e).slice(0, 100)}` }); })
        .finally(() => running.current.delete(o.id));
    }
  }, [p.spot, mine]); // eslint-disable-line react-hooks/exhaustive-deps

  function place() {
    const input: ConditionInput = {
      maker: p.maker, chain: p.chain, token: p.token, symbol: p.symbol, side: KINDS.find((x) => x.k === kind)?.sellOnly ? "sell" : side, kind,
      amount, slippageBps: 300, durationMs: ORDER_EXPIRIES[1],
      ...(kind === "limit" || kind === "stop" ? { limitPrice: Number(price) } : {}),
      ...(kind === "bracket" ? { tpPrice: Number(tp), slPrice: Number(price) } : {}),
      ...(kind === "trailing" ? { trail: Number(trail) } : {}),
      ...(kind === "move" ? { movePct: Number(move) } : {}),
    };
    const bad = aptosOrderProblem(input);
    if (bad) { toast({ kind: "err", text: bad }); return; }
    const o = newCondition(input, Date.now(), p.spot, p.spot * LAUNCH_SUPPLY);
    const next = [...loadAptosOrders(p.maker), o];
    saveAptosOrders(p.maker, next);
    setList(next);
    setAmount("");
    try { if (typeof Notification !== "undefined" && Notification.permission === "default") void Notification.requestPermission(); } catch { /* fine */ }
  }

  const sellOnly = !!KINDS.find((x) => x.k === kind)?.sellOnly;
  return (
    <div className="mt-3 rounded-xl border border-white/[0.06] bg-black/20 p-2.5">
      <button type="button" onClick={() => setOpen((v) => !v)} className="flex w-full items-center justify-between text-[12px] font-bold">
        <span>Orders · stop-loss / take-profit / limit</span>
        <span className="text-[11px] font-normal text-mut">{mine.filter((o) => o.status === "armed").length} armed {open ? "▴" : "▾"}</span>
      </button>
      {open && (
        <div className="mt-2 space-y-2 text-[11px]">
          <p className="text-mut">Checked in this tab every 500 ms while armed (price now {p.spot > 0 ? `${fmtPrice(p.spot)} APT` : "…"}). When one fires, your wallet opens to confirm the trade; keep this tab open.</p>
          <div className="grid grid-cols-5 gap-1">
            {KINDS.map((x) => (
              <button key={x.k} type="button" onClick={() => setKind(x.k)} className={clsx("rounded-md border py-1", kind === x.k ? "border-acc text-acc" : "border-white/10 text-mut")}>{x.label}</button>
            ))}
          </div>
          {!sellOnly && (
            <div className="flex gap-1">
              {(["buy", "sell"] as const).map((s) => (
                <button key={s} type="button" onClick={() => setSide(s)} className={clsx("flex-1 rounded-md border py-1 capitalize", side === s ? (s === "buy" ? "border-up text-up" : "border-down text-down") : "border-white/10 text-mut")}>{s}</button>
              ))}
            </div>
          )}
          <input className="input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.trim())} placeholder={(sellOnly || side === "sell") ? `${p.symbol} to sell` : "APT to spend"} />
          {(kind === "limit" || kind === "stop" || kind === "bracket") && (
            <input className="input" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value.trim())} placeholder={kind === "bracket" ? "Stop-loss price (APT)" : "Trigger price (APT)"} />
          )}
          {kind === "bracket" && <input className="input" inputMode="decimal" value={tp} onChange={(e) => setTp(e.target.value.trim())} placeholder="Take-profit price (APT)" />}
          {kind === "trailing" && <input className="input" inputMode="decimal" value={trail} onChange={(e) => setTrail(e.target.value.trim())} placeholder="Trail %" />}
          {kind === "move" && <input className="input" inputMode="decimal" value={move} onChange={(e) => setMove(e.target.value.trim())} placeholder="Move % (e.g. -20 or 50)" />}
          <button type="button" onClick={place} className="btn-ghost w-full py-1.5 text-[12px]">Place order</button>
          {mine.length > 0 && (
            <ul className="space-y-1">
              {mine.slice().reverse().slice(0, 10).map((o) => (
                <li key={o.id} className="flex items-center justify-between gap-2 rounded-md border border-white/[0.06] px-2 py-1">
                  <span className="truncate">{o.side} {o.amount} · {o.kind}{o.limitPrice ? ` @ ${fmtPrice(o.limitPrice)}` : ""}{o.tpPrice ? ` TP ${fmtPrice(o.tpPrice)}` : ""}{o.slPrice ? ` SL ${fmtPrice(o.slPrice)}` : ""}{o.trail ? ` ${o.trail}%` : ""}{o.movePct ? ` ${o.movePct}%` : ""}</span>
                  <span className={clsx(o.status === "armed" ? "text-acc" : o.status === "done" ? "text-up" : "text-mut")}>{o.status}</span>
                  {(o.status === "armed" || o.status === "triggered") && <button type="button" onClick={() => update(o.id, { status: "cancelled" })} className="text-down hover:underline">Cancel</button>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
