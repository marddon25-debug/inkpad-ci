"use client";
// Shared pieces for Uni mirrors on Arc (UniTSLA, UniUSDT …): the logo with its Uni mark, the source
// chain badge, the dividend/split multiplier chip, a searchable picker, the live board (price /
// reserve / supply / desk / multipliers) and amount formatting.
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { formatUnits } from "viem";
import { RemoteImgChain } from "@/components/TokenAvatar";
import { stockLogoUrls } from "@/lib/stockLogo";
import { ChainLogo } from "@/components/ChainLogo";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { MIRROR_CATEGORY_LABEL, MIRROR_SOURCE_CHAIN_KEY, MIRROR_SOURCE_LABEL, MIRROR_SOURCE_SHORT, type MirrorAsset, type MirrorCategory, type MirrorSource } from "@/lib/mirrors";
import type { MirrorBoard, MirrorRow } from "@/lib/server/mirrors";

/** The real asset's logo with a small "U" badge: the Uni mirror of it. */
export function MirrorLogo({ a, size = 28, badge = true, brand = true }: { a: Pick<MirrorAsset, "symbol" | "icon"> & { category?: MirrorCategory }; size?: number; badge?: boolean; brand?: boolean }) {
  const letters = a.symbol.replace(/\..*$/, "").slice(0, 4);
  const fallback = (
    <span
      className="grid shrink-0 place-items-center rounded-full bg-white/[0.06] font-bold text-white/80 ring-1 ring-white/10"
      style={{ width: size, height: size, fontSize: Math.max(8, size / (letters.length + 1.2)) }}
    >
      {letters}
    </span>
  );
  const srcs = stockLogoUrls(a.symbol, a.icon, a.category === "stock" || a.category === "etf", brand);
  const img = <RemoteImgChain srcs={srcs} alt={a.symbol} size={size} className="shrink-0 rounded-full" fallback={fallback} />;
  if (!badge) return img;
  // the UniPad app icon as the badge (owner 2026-11-01: "the unipad icon on the logos"), from the 180 px PNG so it
  // stays sharp at any size and pixel density
  const b = Math.max(12, Math.round(size * 0.44));
  return (
    <span className="relative inline-flex shrink-0" style={{ width: size, height: size }}>
      {img}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={withBase("/unipad-180.png")} alt="" aria-hidden width={b} height={b} decoding="async"
        className="absolute -bottom-0.5 -right-0.5 rounded-[28%] shadow-[0_1px_4px_rgba(0,0,0,0.5)] ring-[1.5px] ring-[#0b0b10]" style={{ width: b, height: b }} />
    </span>
  );
}

export function CategoryChip({ c }: { c: MirrorCategory }) {
  return (
    <span className={clsx("rounded px-1.5 py-px text-[10px] font-medium", c === "stable" ? "bg-emerald-500/10 text-emerald-300" : c === "crypto" ? "bg-sky-500/10 text-sky-300" : c === "etf" ? "bg-amber-500/10 text-amber-200" : "bg-white/[0.06] text-white/70")}>
      {MIRROR_CATEGORY_LABEL[c]}
    </span>
  );
}

export function SourceBadge({ s, short = false }: { s: MirrorSource; short?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1 text-[11px] text-mut" title={`Reserve held on ${MIRROR_SOURCE_LABEL[s]}`}>
      <ChainLogo chainKey={MIRROR_SOURCE_CHAIN_KEY[s]} size={12} />
      {short ? MIRROR_SOURCE_SHORT[s] : MIRROR_SOURCE_LABEL[s]}
    </span>
  );
}

/** The dividend/split multiplier and whether the mirror carries the real token's latest one. */
export function MultiplierChip({ row, testnet = false }: { row: MirrorRow | undefined; testnet?: boolean }) {
  const real = row?.multiplier ?? null;
  const mine = row?.mirrorMultiplier ?? null;
  if (real === null && mine === null) return null;
  if (real !== null && Math.abs(real - 1) < 1e-12 && (mine === null || Math.abs(mine - 1) < 1e-12)) return null;
  // Testnet mirrors lock test tokens with no multiplier of their own: show the real one, neutrally.
  if (testnet) {
    return <span className="rounded bg-white/[0.06] px-1.5 py-px font-mono text-[10px] text-white/70" title="The real token's dividend/split multiplier (testnet mirrors lock test tokens)">×{(real ?? 1).toFixed(4)}</span>;
  }
  const synced = real !== null && mine !== null && Math.abs(real - mine) / real < 1e-9;
  return (
    <span
      className={clsx("rounded px-1.5 py-px font-mono text-[10px]", synced ? "bg-emerald-500/10 text-emerald-300" : "bg-amber-500/10 text-amber-200")}
      title={synced ? "Dividends and splits: the mirror carries the real token's multiplier" : `Real token ×${real?.toFixed(6)} · mirror ×${mine?.toFixed(6)}: a multiplier sync is due (anyone can push it)`}
    >
      ×{(real ?? mine ?? 1).toFixed(4)} {synced ? "✓" : "sync due"}
    </span>
  );
}

/** The mirror's price as Arc itself carries it (MirrorOracle): what the desk, lending and launches read. */
export function OracleChip({ row }: { row: MirrorRow | undefined }) {
  if (!row || row.oraclePriceUsd === null) return null;
  const ok = row.oracleFresh === true;
  return (
    <span
      className={clsx("rounded px-1.5 py-px text-[10px] font-medium", ok ? "bg-sky-500/10 text-sky-300" : "bg-amber-500/10 text-amber-200")}
      title={ok ? `On-chain price ${fmtUsd(row.oraclePriceUsd)} per token, updated ${row.oracleAt ? new Date(row.oracleAt * 1000).toLocaleTimeString() : "-"}` : "The on-chain price is stale or paused: the desk won't trade on it"}
    >
      {ok ? "on-chain price" : "price paused"}
    </span>
  );
}

/** Live board for one chain, polled every 30 s. */
export function useMirrorBoard(chainId: number | null) {
  const q = usePoll<MirrorBoard>(chainId ? withBase(`/api/mirror/board?chainId=${chainId}`) : null, { every: 8_000 }); // live prices
  const byToken = useMemo(() => new Map<string, MirrorRow>((q.data?.rows ?? []).map((r) => [r.token.toLowerCase(), r])), [q.data]);
  return { board: q.data, byToken, loading: q.loading, error: q.error };
}

/** Raw units as tokens, e.g. "2.5". */
export function fmtUnits(raw: bigint | string | null | undefined, decimals: number, max = 6): string {
  if (raw == null) return "-";
  const n = Number(formatUnits(BigInt(raw), decimals));
  if (n === 0) return "0";
  if (n < 10 ** -max) return `<${10 ** -max}`;
  return n.toLocaleString("en-US", { maximumFractionDigits: n >= 1000 ? 2 : max });
}

/** A price that flashes green/red for a moment when it moves (the board refreshes every few seconds). */
export function LivePrice({ usd, className }: { usd: number | null | undefined; className?: string }) {
  const prev = useRef<number | null | undefined>(usd);
  const [dir, setDir] = useState<"up" | "down" | null>(null);
  useEffect(() => {
    const p = prev.current;
    prev.current = usd;
    if (p == null || usd == null || p === usd) return;
    setDir(usd > p ? "up" : "down");
    const t = setTimeout(() => setDir(null), 900);
    return () => clearTimeout(t);
  }, [usd]);
  return (
    <span className={clsx("rounded px-0.5 font-mono transition-colors duration-700", dir === "up" ? "bg-emerald-500/20 text-emerald-300" : dir === "down" ? "bg-rose-500/20 text-rose-300" : "text-white", className)}>
      {fmtUsd(usd)}
    </span>
  );
}

export function fmtUsd(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "-";
  if (n >= 1_000_000) return "$" + Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 }).format(n);
  if (n >= 1000) return "$" + n.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (n >= 1) return "$" + n.toFixed(2);
  return "$" + n.toPrecision(3);
}

/** Shares a holder sees at the issuer for `raw` units: raw x the multiplier. */
export function sharesNote(raw: bigint, decimals: number, multiplier: number | null | undefined): string | null {
  if (!multiplier || Math.abs(multiplier - 1) < 1e-9) return null;
  const shares = Number(formatUnits(raw, decimals)) * multiplier;
  return `= ${shares.toLocaleString("en-US", { maximumFractionDigits: 6 })} shares incl. dividends (×${multiplier.toFixed(6)})`;
}

/** A dropdown of mirrors with logos, a search box and category filters. */
export function MirrorPicker<T extends MirrorAsset & { token?: string }>(p: {
  items: T[];
  value: T | null;
  onChange: (v: T) => void;
  disabled?: boolean;
  priceOf?: (v: T) => number | null | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<MirrorCategory | "all">("all");
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", esc); };
  }, [open]);
  const cats = useMemo(() => [...new Set(p.items.map((i) => i.category))], [p.items]);
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return p.items.filter((i) => (cat === "all" || i.category === cat) && (!t || i.symbol.toLowerCase().includes(t) || i.mirrorSymbol.toLowerCase().includes(t) || i.name.toLowerCase().includes(t)));
  }, [p.items, q, cat]);

  return (
    <div ref={box} className="relative">
      <button type="button" disabled={p.disabled} onClick={() => setOpen((o) => !o)} aria-haspopup="listbox" aria-expanded={open}
        className="flex w-full items-center gap-2.5 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2 text-left transition hover:border-white/20 hover:bg-white/[0.05]">
        {p.value ? (
          <>
            <MirrorLogo a={p.value} size={30} />
            <span className="min-w-0">
              <span className="block text-[14px] font-semibold text-white">{p.value.mirrorSymbol}</span>
              <span className="block truncate text-[11px] text-mut">{p.value.name}</span>
            </span>
          </>
        ) : <span className="text-mut">Pick an asset</span>}
        <span className="ml-auto text-mut">▾</span>
      </button>
      {open && (
        <div className="glass absolute left-0 right-0 z-30 mt-1 max-h-[400px] overflow-hidden p-2 shadow-2xl" role="listbox">
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search UniTSLA, MSTR, USDT…" aria-label="Search assets" className="input mb-2 w-full !py-1.5 text-xs" />
          <div className="mb-2 flex flex-wrap gap-1">
            {(["all", ...cats] as const).map((c) => (
              <button key={c} type="button" onClick={() => setCat(c)} className={clsx("chip !py-0.5 text-[11px]", cat === c ? "chip-ok" : "chip-mut")}>
                {c === "all" ? "All" : MIRROR_CATEGORY_LABEL[c]}
              </button>
            ))}
          </div>
          <ul className="max-h-[290px] overflow-y-auto">
            {shown.map((i) => {
              const px = p.priceOf?.(i);
              return (
                <li key={i.symbol}>
                  <button type="button" role="option" aria-selected={p.value?.symbol === i.symbol}
                    onClick={() => { p.onChange(i); setOpen(false); setQ(""); }}
                    className={clsx("flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left hover:bg-white/[0.05]", p.value?.symbol === i.symbol && "bg-white/[0.06]")}>
                    <MirrorLogo a={i} size={26} />
                    <span className="min-w-0">
                      <span className="block text-[13px] font-semibold text-white">{i.mirrorSymbol}</span>
                      <span className="block truncate text-[11px] text-mut">{i.name}</span>
                    </span>
                    <span className="ml-auto flex flex-col items-end gap-0.5">
                      {px != null ? <span className="font-mono text-[12px] text-white/90">{fmtUsd(px)}</span> : <CategoryChip c={i.category} />}
                    </span>
                  </button>
                </li>
              );
            })}
            {!shown.length && <li className="px-2 py-3 text-[12px] text-mut">Nothing matches.</li>}
          </ul>
        </div>
      )}
    </div>
  );
}
