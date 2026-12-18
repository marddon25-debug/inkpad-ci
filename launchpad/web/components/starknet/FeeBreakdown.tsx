"use client";
import { fmtUsd } from "@/lib/format";
import { rebrand, useBrand } from "./brand";
import { bridgeCostNote } from "@/lib/starknet/bridgeFeeShare";

export interface FeeLine { label: string; usd: number; kind: "fee" | "gas" | "swap" | "convert"; note?: string }

const KIND: Record<FeeLine["kind"], { tag: string; cls: string }> = {
  fee: { tag: "fee", cls: "bg-acc/15 text-acc" },
  swap: { tag: "swap", cls: "bg-white/[0.07] text-fg" },
  gas: { tag: "gas", cls: "bg-sky-400/10 text-sky-300" },
  convert: { tag: "you get", cls: "bg-acc/15 text-acc" },
};
const usd = (n: number) => (n > 0 && n < 0.01 ? "<$0.01" : fmtUsd(n));

/**
 * Every cost of a route, line by line: STARKPad's fee, each swap's price + pool fees and its
 * worst-case slippage, the network gas on each chain, the bridge's own fee (service + network),
 * and value that is converted rather than lost (gas top-ups arrive as STRK/ETH).
 */
export function FeeBreakdown({ lines, inputUsd, outputUsd, receiveText }: { lines: FeeLine[]; inputUsd: number; outputUsd: number; receiveText: string }) {
  // (before the early return: a hook after it ran on some renders only)
  const brand = useBrand();
  if (!lines.length) return null;
  const fromAmount = lines.filter((l) => l.kind === "fee" || l.kind === "swap");
  const gas = lines.filter((l) => l.kind === "gas");
  const conv = lines.filter((l) => l.kind === "convert");
  const total = [...fromAmount, ...gas].reduce((a, l) => a + l.usd, 0);
  const Row = ({ l }: { l: FeeLine }) => (
    <li className="flex items-start gap-2 py-1">
      <span className={`mt-0.5 shrink-0 rounded px-1.5 py-px text-[9px] font-semibold uppercase tracking-wide ${KIND[l.kind].cls}`}>{KIND[l.kind].tag}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-fg">{rebrand(l.label, brand)}</span>
        {l.note && <span className="block text-[10px] text-mut">{l.note}</span>}
      </span>
      <span className="num shrink-0 text-fg">{usd(l.usd)}</span>
    </li>
  );
  return (
    <details className="group rounded-xl border border-white/[0.07] bg-white/[0.015] px-3 py-2 text-[11px]">
      <summary className="flex cursor-pointer list-none items-center justify-between text-mut hover:text-fg">
        <span>Fee breakdown</span>
        <span className="num">total {usd(total)} <span className="inline-block transition group-open:rotate-180">▾</span></span>
      </summary>
      <div className="mt-2 space-y-2">
        {fromAmount.length > 0 && (
          <div>
            <p className="text-[10px] uppercase tracking-wide text-mut">Taken from the amount</p>
            <ul className="divide-y divide-white/[0.05]">{fromAmount.map((l) => <Row key={l.label} l={l} />)}</ul>
          </div>
        )}
        {gas.length > 0 && (
          <div>
            <p className="text-[10px] uppercase tracking-wide text-mut">Network gas, paid from your wallet on top</p>
            <ul className="divide-y divide-white/[0.05]">{gas.map((l) => <Row key={l.label} l={l} />)}</ul>
          </div>
        )}
        {conv.length > 0 && (
          <div>
            <p className="text-[10px] uppercase tracking-wide text-mut">Converted, not lost</p>
            <ul className="divide-y divide-white/[0.05]">{conv.map((l) => <Row key={l.label} l={l} />)}</ul>
          </div>
        )}
        <div className="flex justify-between border-t border-white/[0.07] pt-1.5 text-mut">
          <span>You send {inputUsd > 0 ? usd(inputUsd) : "-"}</span>
          <span>You receive {receiveText}{outputUsd > 0 ? ` ≈ ${usd(outputUsd)}` : ""}</span>
        </div>
      </div>
    </details>
  );
}

/** The one line under a bridge quote about its cost (lib/starknet/bridgeFeeShare.ts): a calm note when fixed fees are a
 *  large share of a small amount, a plain warning when a thin market's price impact is; nothing otherwise. */
export function CostNote({ inputUsd, lines, className = "" }: { inputUsd: number | null | undefined; lines: readonly FeeLine[] | null | undefined; className?: string }) {
  const n = bridgeCostNote(inputUsd, lines);
  if (!n) return null;
  return <p className={`text-[11px] ${n.kind === "impact" ? "text-warn" : "text-mut"} ${className}`} data-cost-note={n.kind}>{n.text}</p>;
}
