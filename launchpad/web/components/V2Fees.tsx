"use client";
import { useEffect, useState } from "react";
import clsx from "clsx";
import {
  v2FeeRates,
  v2LevySplit,
  v2TokenFees,
  type V2FeeRates,
  type V2LevySplit,
  type V2TokenFees,
} from "@/lib/client/exec";
import { Flame, Info, ShieldCheck } from "@/components/icons";
import { Skeleton } from "@/components/ui";

/**
 * THE WHOLE FEE PICTURE OF A V2 LAUNCH, in two views onto the same arithmetic.
 *
 *   <V2FeePreview>  - the create flow, driven by the form, BEFORE anything is signed.
 *   <V2FeePanel>    - a launched token, driven by `feeConfig()` / `taxSplitBps()` on chain.
 *
 * Why this exists at all: on v2 a taxed leg is split three ways (creator, platform, burn)
 * and there is a fourth lever that is not a tax at all (the buy-side quote skim). None of
 * those is visible from a single "3% tax" chip, every one of them is IMMUTABLE once the
 * launch lands, and two of them are things the PLATFORM takes - which is exactly the sort
 * of number a creator should read from us rather than discover in a block explorer.
 *
 * Two facts both views state out loud, because leaving either unsaid would be a lie of
 * omission a creator would repeat to their holders:
 *   • the platform takes 100% OF THE ANTI-SNIPE PREMIUM (currentTax - baseTax) on top of its
 *     flat per-leg fee, and that line is worth exactly zero once the premium has decayed;
 *   • the quote skim is AVOIDABLE. A buy sent straight to PancakeSwap/Uniswap pays none of
 *     it, because only something in the path can take a cut denominated in quote.
 */

const pct = (bps: number) => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;

/** One line of the split. `hint` carries the caveat that makes the number honest. */
function Row({ label, value, tone, hint, Icon }: {
  label: string;
  value: string;
  tone?: "acc" | "acc2" | "warn" | "mut";
  hint?: string;
  Icon?: (p: { size?: number }) => JSX.Element;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1">
      <span className="flex items-center gap-1.5 text-[11px] text-mut">
        {Icon && <Icon size={11} />}
        {label}
        {hint && <span className="text-mut/70">· {hint}</span>}
      </span>
      <span
        className={clsx(
          "shrink-0 font-mono text-[11px] font-semibold tabular-nums",
          tone === "acc" && "text-acc",
          tone === "acc2" && "text-acc2",
          tone === "warn" && "text-warn",
          (!tone || tone === "mut") && "text-fg",
        )}
      >
        {value}
      </span>
    </div>
  );
}

/** The three destinations of one taxed leg, at one tax rate. */
function SplitRows({ split, total, label }: { split: V2LevySplit; total: number; label: string }) {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <span className="label">{label}</span>
        <span className="font-mono text-sm font-bold text-acc tabular-nums">{pct(total)}</span>
      </div>
      <div className="mt-1 border-t border-white/[0.06] pt-1">
        <Row label="you" value={pct(split.toTreasuryBps)} tone="acc" />
        <Row
          label="platform"
          value={pct(split.toPlatformBps)}
          tone="mut"
          // Named rather than folded in silently: it is the one part of the platform's cut
          // that is not the flat per-leg fee, and it disappears on its own.
          hint={split.antiSnipeSliceBps > 0 ? `${pct(split.antiSnipeSliceBps)} of it is the anti-snipe slice` : undefined}
        />
        {split.toBurnBps > 0 && <Row label="burned" value={pct(split.toBurnBps)} tone="warn" Icon={Flame} />}
      </div>
    </div>
  );
}

/** The skim, stated with the caveat that defines it. Rendered wherever the skim is shown. */
export function SkimLine({ skimBps, quoteSymbol, dex }: { skimBps: number; quoteSymbol: string; dex?: string }) {
  if (!skimBps) return null;
  return (
    <p className="mt-2 flex items-start gap-1.5 text-[11px] leading-snug text-mut">
      <span className="mt-px shrink-0 text-acc2"><Info size={11} /></span>
      <span>
        <b className="font-mono text-acc2">{pct(skimBps)}</b> of every buy’s incoming {quoteSymbol} goes to holders. It is only
        taken on buys routed through our dividend router; a buy sent straight to {dex || "the DEX"} pays none of it.
      </span>
    </p>
  );
}

// ---------------------------------------------------------------------------
// Create flow: what this launch WOULD charge
// ---------------------------------------------------------------------------

export function V2FeePreview({
  chain,
  baseTaxBps,
  launchTaxBps,
  burnBps,
  quoteSkimBps,
  quoteSymbol,
  dex,
}: {
  chain: string;
  baseTaxBps: number;
  /** The elevated anti-snipe tax, or 0/<=base when it is off. */
  launchTaxBps: number;
  burnBps: number;
  quoteSkimBps: number;
  quoteSymbol: string;
  dex?: string;
}) {
  const [rates, setRates] = useState<V2FeeRates | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    setRates(null);
    setFailed(false);
    // Read off the launcher, never a constant in this file: the platform fee is immutable
    // per deployment and the anti-snipe slice is a `constant` in bytecode, so the launcher
    // is the only honest source for the numbers this panel is about to quote.
    v2FeeRates(chain)
      .then((r) => alive && setRates(r))
      .catch(() => alive && setFailed(true));
    return () => { alive = false; };
  }, [chain]);

  // Never block or mislead: with no live rates there is no honest split to draw, and the
  // control that owns each lever carries its own caveat anyway.
  if (failed) return null;
  if (!rates) return <Skeleton className="h-24 w-full rounded-xl" />;

  const elevated = launchTaxBps > baseTaxBps;
  const steady = v2LevySplit({ baseTaxBps, taxBps: baseTaxBps, platformFeeBps: rates.platformFeeBps, burnBps, antiSnipePlatformBps: rates.antiSnipePlatformBps });
  const atLaunch = elevated
    ? v2LevySplit({ baseTaxBps, taxBps: launchTaxBps, platformFeeBps: rates.platformFeeBps, burnBps, antiSnipePlatformBps: rates.antiSnipePlatformBps })
    : null;
  const steadyTotal = baseTaxBps + rates.platformFeeBps;
  const launchTotal = launchTaxBps + rates.platformFeeBps;

  if (steadyTotal === 0 && !elevated && !quoteSkimBps) {
    return (
      <div className="glass p-3 text-[11px] text-mut">
        Zero tax, zero burn, zero skim - a trade on this token costs the pool’s own fee and nothing else.
      </div>
    );
  }

  return (
    <div className="glass space-y-3 p-3">
      <div className="flex items-center gap-2">
        <span className="label">Fee picture</span>
        <span className="ml-auto text-[11px] text-mut">every buy and every sell</span>
      </div>

      {atLaunch && (
        <SplitRows split={atLaunch} total={launchTotal} label={`At launch · ${pct(launchTaxBps)} anti-snipe`} />
      )}
      <SplitRows split={steady} total={steadyTotal} label={atLaunch ? "Once it decays" : "Every taxed leg"} />

      {atLaunch && atLaunch.antiSnipeSliceBps > 0 && (
        <p className="flex items-start gap-1.5 text-[11px] leading-snug text-mut">
          <span className="mt-px shrink-0 text-warn"><ShieldCheck size={11} /></span>
          <span>
            The platform takes {pct(rates.antiSnipePlatformBps)} of the anti-snipe <b>premium</b> ({pct(launchTaxBps - baseTaxBps)} right
            now) on top of its {pct(rates.platformFeeBps)} per leg. It falls to zero with the premium.
          </span>
        </p>
      )}
      {burnBps > 0 && (
        <p className="text-[11px] leading-snug text-mut">
          The burn comes out of <b>your</b> levy, not on top of it. Burned supply goes to 0x…dEaD and earns no dividends.
        </p>
      )}
      <SkimLine skimBps={quoteSkimBps} quoteSymbol={quoteSymbol} dex={dex} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Token page: what it charges right now
// ---------------------------------------------------------------------------

/**
 * The live fee picture of a launched v2 token. Renders `fallback` (nothing, by default) for
 * anything that does not answer `feeConfig()` - a v3 or v4 launch token, or any other
 * address - so a page can drop it in unconditionally. Two reads, no wallet, no signature.
 *
 * `fallback` exists so a caller can make this an EITHER/OR rather than an extra panel: the
 * token page shows its "unavailable" box through here, so an address that turns out to be a
 * v2 launch shows its fees INSTEAD of an error rather than underneath one.
 */
export function V2FeePanel({ token, chain, quoteSymbol, dex, note, fallback = null }: {
  token: string;
  chain: string;
  quoteSymbol?: string;
  dex?: string;
  /** Rendered above the fees when the address IS a v2 launch token. */
  note?: React.ReactNode;
  /** Rendered instead, once we know the address is not one. */
  fallback?: React.ReactNode;
}) {
  const [f, setF] = useState<V2TokenFees | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    let alive = true;
    setF(null);
    setDone(false);
    v2TokenFees(chain, token)
      .then((r) => { if (alive) { setF(r); setDone(true); } })
      .catch(() => alive && setDone(true));
    return () => { alive = false; };
  }, [chain, token]);

  if (!done) return null; // silent while it resolves - most tokens are not v2
  if (!f) return <>{fallback}</>;

  const total = f.currentTaxBps + f.platformFeeBps;
  const premiumBps = Math.max(0, f.currentTaxBps - f.baseTaxBps);
  const noVault = f.quoteSkimBps > 0 && f.vault === "0x0000000000000000000000000000000000000000";

  return (
    <div className="glass space-y-3 p-4">
      <div className="flex items-center gap-2">
        <h3 className="font-display text-sm font-bold">Fees</h3>
        <span className="chip border-acc2/30 bg-acc2/10 text-acc2">v2 · charged by the token</span>
      </div>
      {note}

      <SplitRows split={f.split} total={total} label="A taxed leg, right now" />

      <div className="border-t border-white/[0.06] pt-1">
        <Row label="base tax" value={pct(f.baseTaxBps)} />
        {f.launchTaxBps > f.baseTaxBps && (
          <Row label="launch tax" value={pct(f.launchTaxBps)} tone="warn" hint={premiumBps > 0 ? "still decaying" : "decayed"} />
        )}
        <Row label="platform fee" value={pct(f.platformFeeBps)} hint="per leg" />
        {f.burnBps > 0 && <Row label="burn share" value={pct(f.burnBps)} tone="warn" hint="of the creator levy" Icon={Flame} />}
      </div>

      {f.launchTaxBps > f.baseTaxBps && (
        <p className="flex items-start gap-1.5 text-[11px] leading-snug text-mut">
          <span className="mt-px shrink-0 text-warn"><ShieldCheck size={11} /></span>
          <span>
            The platform also takes {pct(f.antiSnipePlatformBps)} of the anti-snipe <b>premium</b> (the tax above{" "}
            {pct(f.baseTaxBps)}), which is{" "}
            {premiumBps > 0 ? <b className="font-mono">{pct(f.split.antiSnipeSliceBps)}</b> : <b>zero</b>} of a trade right now
            {premiumBps > 0 ? " and falls with the premium" : " - the premium has decayed"}.
          </span>
        </p>
      )}

      <SkimLine skimBps={f.quoteSkimBps} quoteSymbol={quoteSymbol || "quote"} dex={dex} />
      {noVault && (
        // The launcher refuses this combination (SkimWithoutVault), so it should be
        // unreachable for anything it launched. Said anyway: a skim with no vault collects
        // nothing, and a holder reading a dividend rate deserves to know it cannot pay.
        <p className="text-[11px] leading-snug text-danger">
          This token records a skim but has no rewards vault, so nothing can receive it.
        </p>
      )}
    </div>
  );
}
