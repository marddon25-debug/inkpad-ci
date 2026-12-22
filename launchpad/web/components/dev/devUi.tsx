"use client";
// Small pieces shared by the /dev launch panels (Sui and EVM).
import { useEffect, useState } from "react";
import { withBase } from "@/lib/basePath";
import { visibleInterval } from "@/lib/client/visibleInterval";

export const usd = (n: number) =>
  !Number.isFinite(n) ? "n/a"
    : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M`
      : n >= 1e3 ? `$${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}k`
        : `$${n.toFixed(n < 10 ? 2 : 0)}`;

export const num = (s: string) => (s.trim() === "" ? 0 : Number(s));

/** USD price of a native asset from /api/dev/price, refreshed every minute. Display only. */
export function useNativeUsd(symbol: string) {
  const [price, setPrice] = useState<{ usd: number; live: boolean } | null>(null);
  useEffect(() => {
    let off = false;
    setPrice(null);
    // no live price yet: asked again after 2, 4, 8, 16 s, then every minute like the rest (a launch waits for it)
    let wait = 2_000;
    let later: ReturnType<typeof setTimeout> | undefined;
    const again = () => { if (off || wait > 16_000) return; clearTimeout(later); later = setTimeout(read, wait); wait *= 2; };
    const read = (): Promise<void> => fetch(withBase(`/api/dev/price?symbol=${encodeURIComponent(symbol)}`), { cache: "no-store" })
      .then((r) => r.json()).then((j) => {
        if (off) return;
        if (j?.usd > 0 && j.live) wait = 2_000; else again();
        if (j?.usd > 0) setPrice({ usd: Number(j.usd), live: !!j.live });
        // An answer with no price is "unavailable", not "still loading" - say so on the page.
        else setPrice((p) => p ?? { usd: 0, live: false });
      })
      .catch(() => { if (!off) { setPrice((p) => p ?? { usd: 0, live: false }); again(); } });
    void read();
    const t = visibleInterval(read, 60_000);
    return () => { off = true; clearInterval(t); clearTimeout(later); };
  }, [symbol]);
  return price;
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block text-sm">
      <span className="text-mut">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-mut">{hint}</span>}
    </label>
  );
}

/** USD per unit ONLY when it is a live market price (never the fixed anchor prices.ts falls back
 *  to), else 0. Every dollar figure on the launch panels goes through this. */
export function liveUsd(price: { usd: number; live: boolean } | null): number {
  return price && price.live && price.usd > 0 ? price.usd : 0;
}

/** "Reading the SUI price…" while it loads, "USD price unavailable for SUI." once it answered
 *  without a live price. */
export function priceWaitText(price: { usd: number; live: boolean } | null, symbol: string): string {
  return price === null ? `Reading the ${symbol} price…` : `USD price unavailable for ${symbol} right now, so no dollar figures are shown.`;
}

/** An amount of a native coin, TYPED IN DOLLARS whenever the coin has a live USD price: the
 *  native figure (what the contract takes) is derived and shown as "≈ 1,412.5 SUI at $1.06".
 *  Without a live price it is typed in the coin itself, and says so. `nativeText` stays the
 *  source of truth, so presets and the launch read exactly what they did before. */
export function UsdNativeField({ label, symbol, nativeText, setNativeText, px, priceKnown, hint, invalid, decimals = 4 }: {
  label: string;
  symbol: string;
  nativeText: string;
  setNativeText: (v: string) => void;
  /** live USD per coin, 0 = none */
  px: number;
  /** false while the price is still being read */
  priceKnown: boolean;
  hint?: string;
  invalid?: boolean;
  decimals?: number;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const native = Number(nativeText);
  if (!(px > 0)) {
    return (
      <Field label={`${label} (${symbol})`} hint={hint}>
        <span className="amount-box mt-1.5">
          <input className="amount-input" inputMode="decimal" autoComplete="off" value={nativeText} onChange={(e) => setNativeText(e.target.value.replace(/[^\d.]/g, ""))} aria-invalid={invalid} />
          <span className="shrink-0 rounded-full border border-white/[0.09] bg-white/[0.05] px-2.5 py-1 font-mono text-[13px] font-semibold text-white">{symbol}</span>
        </span>
        <span className="mt-1 block text-xs text-warn">{priceKnown ? `USD price unavailable for ${symbol} right now, so this is entered in ${symbol}.` : `Reading the ${symbol} price…`}</span>
      </Field>
    );
  }
  const shownUsd = draft ?? (Number.isFinite(native) && native > 0 ? String(Math.round(native * px)) : "");
  return (
    <Field label={`${label} · USD`} hint={hint}>
      <span className="amount-box mt-1.5">
        <span aria-hidden className="font-mono text-[26px] font-medium leading-none text-mut">$</span>
        <input
          className="amount-input"
          autoComplete="off"
          inputMode="decimal"
          value={shownUsd}
          onChange={(e) => {
            const v = e.target.value.replace(/[^\d.]/g, "");
            setDraft(v);
            const n = Number(v);
            setNativeText(Number.isFinite(n) && n > 0 ? String(Number((n / px).toFixed(decimals))) : "");
          }}
          onBlur={() => setDraft(null)}
          aria-invalid={invalid}
          aria-label={`${label} in US dollars`}
        />
        <span className="shrink-0 rounded-full border border-white/[0.09] bg-white/[0.05] px-2.5 py-1 font-mono text-[13px] font-semibold text-white">USD</span>
      </span>
      <span className="mt-1 block text-xs text-fg/80">
        {Number.isFinite(native) && native > 0 ? `≈ ${native.toLocaleString("en-US", { maximumFractionDigits: decimals })} ${symbol} at $${px.toLocaleString("en-US", { maximumSignificantDigits: 5 })}` : ""}
      </span>
    </Field>
  );
}
