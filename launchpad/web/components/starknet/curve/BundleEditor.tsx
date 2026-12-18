"use client";
import { Close } from "@/components/icons";
import { useMemo, useState } from "react";
import clsx from "clsx";
import { snAddress } from "@/lib/starknet/encode";
import { MAX_BUNDLE_WALLETS, TOTAL_SUPPLY, afterBuy, buyExactInBreakdown, type CurveState, type Fees } from "@/lib/starknet/curvePad";
import { shortAddr } from "@/lib/format";

export interface BundleEntry { to: string; strk: string }
type Mode = "even" | "random" | "custom";

/** Exact sequential projection of a bundle on a curve (each buy meets the curve the last left). */
export function projectBundle(state: CurveState, fees: Fees, entries: BundleEntry[]) {
  let c = state;
  let total = 0n;
  const rows = entries.map((e) => {
    const raw = toRaw(e.strk);
    if (raw <= 0n || c.realTokenReserves <= 0n) return { ...e, tokens: 0n, pct: 0 };
    const b = buyExactInBreakdown(c, raw, fees);
    if (b.tokens >= c.realTokenReserves) return { ...e, tokens: c.realTokenReserves, pct: Number((c.realTokenReserves * 1_000_000n) / TOTAL_SUPPLY) / 10_000, completes: true };
    c = afterBuy(c, b);
    total += b.tokens;
    return { ...e, tokens: b.tokens, pct: Number((b.tokens * 1_000_000n) / TOTAL_SUPPLY) / 10_000 };
  });
  return { rows, totalTokens: total, totalPct: Number((total * 1_000_000n) / TOTAL_SUPPLY) / 10_000, after: c };
}

export const toRaw = (s: string): bigint => {
  const m = /^(\d*)(?:\.(\d{0,18})\d*)?$/.exec(String(s ?? "").trim());
  if (!m || (!m[1] && !m[2])) return 0n;
  return BigInt(m[1] || "0") * 10n ** 18n + BigInt((m[2] ?? "").padEnd(18, "0") || "0");
};
const fmt = (n: number) => (n >= 100 ? n.toFixed(1) : n >= 1 ? n.toFixed(2) : n.toFixed(4)).replace(/\.?0+$/, "");

/**
 * Up to 200 bundle wallets: paste or import addresses (CSV / "address, amount" lines), then an even
 * split of a total, a random range per wallet, or each line's own amount. With a curve, a live,
 * exact projection of each wallet's tokens and % of the supply.
 */
export function BundleEditor({ value, onChange, projection }: { value: BundleEntry[]; onChange: (v: BundleEntry[]) => void; projection?: { state: CurveState; fees: Fees } | null }) {
  const [text, setText] = useState("");
  const [mode, setMode] = useState<Mode>("even");
  const [total, setTotal] = useState("1000");
  const [range, setRange] = useState({ min: "5", max: "25" });
  const [open, setOpen] = useState(false);
  const parsed = useMemo(() => text.split(/\r?\n/).map((l) => l.split(/[\s,;\t]+/).filter(Boolean)).filter((x) => x.length).map(([to, amt]) => ({ to: to.trim(), amt: (amt ?? "").replace(/[^\d.]/g, "") })), [text]);
  const bad = parsed.filter((p) => !snAddress(p.to));
  const apply = () => {
    const rows = parsed.filter((p) => snAddress(p.to)).slice(0, MAX_BUNDLE_WALLETS);
    if (!rows.length) return;
    let out: BundleEntry[];
    if (mode === "even") {
      const each = Number(total) / rows.length;
      out = rows.map((r) => ({ to: r.to, strk: fmt(each) }));
    } else if (mode === "random") {
      const lo = Number(range.min), hi = Math.max(lo, Number(range.max));
      out = rows.map((r) => ({ to: r.to, strk: fmt(lo + Math.random() * (hi - lo)) }));
    } else out = rows.map((r) => ({ to: r.to, strk: r.amt || "0" }));
    onChange(out);
    setText("");
  };
  const proj = useMemo(() => (projection ? projectBundle(projection.state, projection.fees, value) : null), [projection, value]);
  const spend = value.reduce((a, e) => a + Number(e.strk || 0), 0);
  return (
    <div className="space-y-2">
      <textarea className="input min-h-[70px] resize-y font-mono text-[11px]" aria-label="Bundle wallets" value={text} onChange={(e) => setText(e.target.value)}
        placeholder={"Paste up to 200 wallets, one per line (CSV works):\n0x0123…abcd\n0x0456…ef01, 25   ← per-wallet STRK (custom mode)"} />
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]" role="radiogroup" aria-label="Amounts">
        {(["even", "random", "custom"] as const).map((m) => (
          <button key={m} type="button" role="radio" aria-checked={mode === m} onClick={() => setMode(m)} className={clsx("rounded-md border px-2 py-1", mode === m ? "border-[#EC796B]/60 text-[#EC796B]" : "border-white/[0.08] text-mut")}>
            {m === "even" ? "Even split" : m === "random" ? "Random range" : "Custom (per line)"}
          </button>
        ))}
        {mode === "even" && <label className="flex items-center gap-1 text-mut">total <input className="input w-20 py-1 text-right font-mono text-xs" inputMode="decimal" value={total} onChange={(e) => setTotal(e.target.value.replace(/[^\d.]/g, ""))} aria-label="Total STRK" /> STRK</label>}
        {mode === "random" && <label className="flex items-center gap-1 text-mut"><input className="input w-14 py-1 text-right font-mono text-xs" inputMode="decimal" value={range.min} onChange={(e) => setRange((r) => ({ ...r, min: e.target.value.replace(/[^\d.]/g, "") }))} aria-label="Min STRK" />-<input className="input w-14 py-1 text-right font-mono text-xs" inputMode="decimal" value={range.max} onChange={(e) => setRange((r) => ({ ...r, max: e.target.value.replace(/[^\d.]/g, "") }))} aria-label="Max STRK" /> STRK each</label>}
        <button type="button" className="ml-auto rounded-md bg-[#EC796B]/15 px-2.5 py-1 font-semibold text-[#EC796B] disabled:opacity-40" disabled={!parsed.length || parsed.length === bad.length} onClick={apply}>
          Set {Math.min(MAX_BUNDLE_WALLETS, parsed.length - bad.length)} wallets
        </button>
      </div>
      {bad.length > 0 && <p className="text-[11px] text-warn">{bad.length} line{bad.length > 1 ? "s aren't" : " isn't"} a Starknet address (e.g. {bad[0].to.slice(0, 16)}).</p>}
      {parsed.length > MAX_BUNDLE_WALLETS && <p className="text-[11px] text-warn">Only the first {MAX_BUNDLE_WALLETS} are used.</p>}
      {value.length > 0 && (
        <div className="rounded-lg border border-white/[0.07] p-2 text-[11px]">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span><b className="num">{value.length}</b> wallets · <b className="num">{fmt(spend)}</b> STRK{proj && <> · <b className="num">{fmt(proj.totalPct)}%</b> of supply</>}</span>
            <span className="flex gap-2"><button type="button" className="text-mut hover:text-fg" onClick={() => setOpen((o) => !o)}>{open ? "Hide" : "Show"} wallets</button><button type="button" className="text-mut hover:text-danger" onClick={() => onChange([])}>Clear</button></span>
          </div>
          {open && (
            <ul className="mt-1.5 max-h-56 space-y-0.5 overflow-y-auto pr-1">
              {(proj?.rows ?? value.map((v) => ({ ...v, tokens: 0n, pct: 0 }))).map((r, i) => (
                <li key={i} className="flex items-center gap-2">
                  <span className="num w-7 text-mut">{i + 1}</span>
                  <span className="num min-w-0 flex-1 truncate">{shortAddr(r.to)}</span>
                  <input className="input w-20 py-0.5 text-right font-mono text-[11px]" inputMode="decimal" value={r.strk} aria-label={`Wallet ${i + 1} STRK`} onChange={(e) => onChange(value.map((x, k) => (k === i ? { ...x, strk: e.target.value.replace(/[^\d.]/g, "") } : x)))} />
                  {proj && <span className="num w-16 text-right text-mut">{fmt(r.pct)}%</span>}
                  <button type="button" className="text-mut hover:text-danger" aria-label={`Remove wallet ${i + 1}`} onClick={() => onChange(value.filter((_, k) => k !== i))}><Close size={14} /></button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
