import { addrHues, DASH } from "@/lib/format";
import { type WithUnread } from "@/lib/unread";
import { readUsd } from "@/lib/usd";
import clsx from "clsx";
import Image from "next/image";
import { builtinMark } from "@/lib/tokenLogos";
import { RemoteImg } from "./TokenAvatar";
import { Bolt, Trending, Cap, Lock, Flame, Sparkles, Wrench, Cpu, Robot, Gamepad, Building, Coins, Server, Users, Layers, ExternalLink, Info } from "./icons";
import { getSector } from "@/lib/sectors";

type IconC = (p: { size?: number }) => JSX.Element;
const SECTOR_UI: Record<string, { Icon: IconC; cls: string }> = {
  meme: { Icon: Sparkles, cls: "border-pink/30 bg-pink/10 text-pink" },
  ai: { Icon: Cpu, cls: "border-cyan/30 bg-cyan/10 text-cyan" },
  "ai-agents": { Icon: Robot, cls: "border-acc2/30 bg-acc2/10 text-acc2" },
  games: { Icon: Gamepad, cls: "border-acc/30 bg-acc/10 text-acc" },
  rwa: { Icon: Building, cls: "border-warn/30 bg-warn/10 text-warn" },
  defi: { Icon: Coins, cls: "border-cyan/30 bg-cyan/10 text-cyan" },
  depin: { Icon: Server, cls: "border-acc/30 bg-acc/10 text-acc" },
  social: { Icon: Users, cls: "border-pink/30 bg-pink/10 text-pink" },
  infra: { Icon: Layers, cls: "border-acc2/30 bg-acc2/10 text-acc2" },
};

export function SectorBadge({ sector }: { sector: string }) {
  const ui = SECTOR_UI[sector] ?? SECTOR_UI.meme;
  const { Icon } = ui;
  return (
    <span className={`chip ${ui.cls}`}>
      <Icon size={11} /> {getSector(sector).label}
    </span>
  );
}

/**
 * For utility tokens: the headline "is the product actually live" + its link.
 *
 * THREE STATES, NOT TWO. This chip is the only thing on the card that makes a claim about
 * somebody ELSE'S product, and it used to make it off `utilityLive !== "live"` - so a probe
 * that timed out, hit a DNS failure, was refused by our own SSRF guard, or simply had not run
 * yet (every summary is born `"none"`) all rendered the red "Utility offline", with the
 * matching aria-label read out loud to a screen reader. A negative verdict on a third party,
 * published from our own egress failing.
 *
 * `lib/server/read.ts` (UtilityState) now only says `"down"` for an answer their server
 * actually sent, and everything it could not establish arrives here as `"none"`. That state
 * gets an uncommitted chip: it does not say the product is up, and it does not accuse it of
 * being down. The link is still one click away either way, which is what the reader can do
 * about it.
 */
export function UtilityStatus({ sector, utilityUrl, utilityLive, compact }: { sector: string; utilityUrl: string; utilityLive: "live" | "down" | "none"; compact?: boolean }) {
  if (!getSector(sector).utility) return null;
  if (!utilityUrl) return <span className="chip-mut">no link</span>;
  // never window.open() a non-http(s) URL (blocks javascript: executing in our origin)
  const safeUrl = /^https?:\/\//i.test(utilityUrl) ? utilityUrl : "";
  if (!safeUrl) return <span className="chip-mut">bad link</span>;
  const live = utilityLive === "live";
  const down = utilityLive === "down"; // never inferred from !live - see the note above
  const label = live ? "Utility live" : down ? "Utility offline" : "Utility unconfirmed";
  // a <span> (not <a>) so it's valid nested inside the card's <Link> anchor
  return (
    <span
      role="button"
      tabIndex={0}
      title={live || down ? utilityUrl : `${utilityUrl} - we could not reach it from here, which is not the same as it being down`}
      aria-label={`${label} - open product`}
      onClick={(e) => {
        e.stopPropagation();
        e.preventDefault();
        window.open(safeUrl, "_blank", "noopener,noreferrer");
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          window.open(safeUrl, "_blank", "noopener,noreferrer");
        }
      }}
      className={clsx(
        "chip cursor-pointer transition hover:brightness-125",
        live ? "border-up/40 bg-up/10 text-up" : down ? "border-down/40 bg-down/10 text-down" : "border-white/10 bg-white/[0.04] text-mut",
      )}
    >
      <span className={clsx("h-1.5 w-1.5 rounded-full", live ? "bg-up" : down ? "bg-down" : "bg-mut", live && "animate-pulseDot")} />
      {label}
      {!compact && <ExternalLink size={11} />}
    </span>
  );
}

export function Avatar({ address, symbol, size = 44, logo }: { address: string; symbol: string; size?: number; logo?: string | null }) {
  const [h1, h2] = addrHues(address || "0x00");
  // A canonical asset's own mark, drawn from a constant in this bundle. Checked AFTER the
  // creator logo so a launch always shows its own image, and keyed by ADDRESS so a token
  // merely calling itself USDC cannot borrow Circle's.
  const builtin = builtinMark(address, size);
  // The generated glyph: shown with no logo, and in place of any logo that fails to load.
  const glyph = builtin ?? (
    <div
      style={{
        width: size,
        height: size,
        background: `linear-gradient(135deg, hsl(${h1} 85% 58%), hsl(${h2} 80% 46%))`,
      }}
      className="relative flex shrink-0 items-center justify-center rounded-[12px] font-bold text-ink shadow-lg ring-1 ring-white/10"
    >
      {/* small marks (the trending bar's 18 px) get ONE readable letter, never 6 px text */}
      <span style={{ fontSize: Math.max(9, size * (size < 26 ? 0.5 : 0.34)) }} className="font-display drop-shadow">
        {(symbol || "?").slice(0, size < 26 ? 1 : 2).toUpperCase()}
      </span>
      <div className="pointer-events-none absolute inset-0 rounded-[12px] bg-gradient-to-t from-black/25 to-white/10" />
    </div>
  );
  const alt = symbol ? `${symbol} logo` : "token logo";
  // A creator-uploaded logo (a raster data-URI, already scheme/size-validated server-side).
  if (logo && /^data:image\/(png|jpe?g|gif|webp);base64,/.test(logo)) {
    return <Image src={logo} alt={alt} width={size} height={size} unoptimized style={{ width: size, height: size }} className="shrink-0 rounded-[12px] object-cover shadow-lg ring-1 ring-white/10" />;
  }
  // Any other logo (an indexer's, a token list's, IPFS, our /api/token-image): through lib/logoSrc
  // (allowlisted hosts same-origin, plain http refused), the glyph if it fails.
  if (logo) return <RemoteImg src={logo} alt={alt} size={size} fallback={glyph} className="shrink-0 rounded-[12px] bg-white/[0.04] object-cover shadow-lg ring-1 ring-white/10" />;
  return glyph;
}

export function ModeBadge({ mode, graduated }: { mode: "V3LP" | "CURVE" | "V2PAIR"; graduated?: boolean }) {
  if (mode === "V2PAIR")
    return (
      <span className="chip border-warn/30 bg-warn/10 text-warn">
        <Layers size={12} /> V2 pair
      </span>
    );
  if (mode === "V3LP")
    return (
      <span className="chip border-acc/30 bg-acc/10 text-acc">
        <Bolt size={12} /> V3-LP
      </span>
    );
  if (graduated)
    return (
      <span className="chip border-acc/30 bg-acc/10 text-acc">
        <Cap size={12} /> Graduated
      </span>
    );
  return (
    <span className="chip border-acc2/30 bg-acc2/10 text-acc2">
      <Trending size={12} /> Curve
    </span>
  );
}

export function LockedBadge() {
  return (
    <span className="chip-mut">
      <Lock size={11} /> LP locked
    </span>
  );
}

/** `pool` = a Sui/Aptos market's built-in pool: there is no LP token at all, and the pool has no
 *  withdrawal function, so "burned" (an EVM LP token sent to 0x0) would be the wrong fact. */
export function LpBadge({ lpMode, pool = false }: { lpMode: "lock" | "burn"; pool?: boolean }) {
  if (pool) {
    return (
      <span className="chip-mut" title="The pool has no withdrawal function: its liquidity can never be pulled.">
        <Lock size={11} /> Pool locked
      </span>
    );
  }
  return lpMode === "burn" ? (
    <span className="chip border-warn/30 bg-warn/10 text-warn">
      <Flame size={11} /> LP burned
    </span>
  ) : (
    <span className="chip-mut">
      <Lock size={11} /> LP locked
    </span>
  );
}

export function CategoryBadge({ category }: { category: "meme" | "utility" }) {
  return category === "utility" ? (
    <span className="chip border-cyan/30 bg-cyan/10 text-cyan">
      <Wrench size={11} /> Utility
    </span>
  ) : (
    <span className="chip border-pink/30 bg-pink/10 text-pink">
      <Sparkles size={11} /> Meme
    </span>
  );
}

/** `kind="fee"` for a Sui/Aptos market: its figure is a per-trade fee in SUI/APT, not a tax on the token. */
export function TaxBadge({ taxBps, kind = "tax" }: { taxBps: number; kind?: "tax" | "fee" }) {
  return <span className="chip border-acc2/30 bg-acc2/10 text-acc2">{(taxBps / 100).toFixed(taxBps % 100 === 0 ? 0 : 2)}% {kind}</span>;
}

/** Progress bar. The fill is a static gradient with a leading highlight: the old
 *  infinite shimmer ran one never-ending animation per bar, and a list page renders
 *  dozens of them. */
export function ProgressBar({ bps, className }: { bps: number; className?: string }) {
  const pct = Math.min(100, Math.max(0, bps / 100));
  return (
    <div className={clsx("relative h-2 w-full overflow-hidden rounded-full bg-white/[0.06]", className)} role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
      <div className="fill-in absolute inset-y-0 left-0 rounded-full bg-gradient-to-r from-acc2 to-acc transition-[width] duration-700" style={{ width: `${pct}%` }}>
        {pct > 2 && <span className="absolute inset-y-0 right-0 w-4 rounded-full bg-gradient-to-l from-white/45 to-transparent" />}
      </div>
    </div>
  );
}

/** One stacked bar for a set of shares that add up to 100% - reads faster than three
 *  separate number tiles, and the legend carries the labels. */
export function SplitBar({ parts, className, legend = true }: { parts: { label: string; pct: number; color: string }[]; className?: string; legend?: boolean }) {
  const total = parts.reduce((s, p) => s + Math.max(0, p.pct), 0) || 1;
  return (
    <div className={className}>
      <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-white/[0.06]">
        {parts.map((p) => (
          <span
            key={p.label}
            title={`${p.label} ${p.pct}%`}
            style={{
              width: `${(Math.max(0, p.pct) / total) * 100}%`,
              background: p.color,
            }}
            className="h-full first:rounded-l-full last:rounded-r-full"
          />
        ))}
      </div>
      {legend && (
        <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
          {parts.map((p) => (
            <span key={p.label} className="inline-flex items-center gap-1.5 text-[11px]">
              <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: p.color }} />
              <b className="num font-semibold text-fg">{p.pct}%</b>
              <span className="text-mut">{p.label}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** Segmented meter - a score as shape, not just a number (n filled of total).
 *  `fill` is a full utility class (Tailwind cannot see interpolated class names). */
export function Meter({ value, total, fill = "bg-acc", className }: { value: number; total: number; fill?: string; className?: string }) {
  return (
    <span className={clsx("inline-flex items-center gap-[3px]", className)} aria-hidden>
      {Array.from({ length: total }, (_, i) => (
        <span key={i} className={clsx("h-1.5 w-3 rounded-full", i < value ? fill : "bg-white/10")} />
      ))}
    </span>
  );
}

/* Trend lines live in components/Sparkline.tsx - not duplicated here. */

/** Inline "why does this matter" affordance: an info glyph with a native tooltip.
 *  Costs one character on screen instead of a paragraph. */
export function InfoTip({ text, className }: { text: string; className?: string }) {
  return (
    <span tabIndex={0} title={text} aria-label={text} className={clsx("cursor-help text-mut transition hover:text-fg", className)}>
      <Info size={11} />
    </span>
  );
}

/** "Beta" next to a page title, and the one line that says what beta means there. */
export function BetaTag({ className }: { className?: string }) {
  return <span className={clsx("inline-flex items-center rounded-full border border-warn/40 bg-warn/10 px-2 py-0.5 align-middle text-[11px] font-bold uppercase tracking-wide text-warn", className)}>Beta</span>;
}
export function BetaNote({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <p role="note" className={clsx("rounded-xl border border-warn/25 bg-warn/[0.06] px-3 py-2 text-[12px] leading-relaxed text-mut", className)}>
      <span className="font-semibold text-warn">Beta.</span> {children}
    </p>
  );
}

/** The "we don't know" mark: a dash with the reason on hover, never a 0 that reads as a
 *  measurement. */
export function Unknown({ why = "Not available yet", className }: { why?: string; className?: string }) {
  return (
    <span title={why} aria-label={why} className={clsx("cursor-help text-mut", className)}>
      {DASH}
    </span>
  );
}

export function Stat({ label, value, sub, className }: { label: string; value: React.ReactNode; sub?: React.ReactNode; className?: string }) {
  return (
    <div data-tilt="" className={clsx("glass tile3d rounded-xl px-3.5 py-2.5", className)}>
      <div className="truncate text-[12px] font-medium text-mut">{label}</div>
      {/* "…" is every caller's "not arrived yet": a shimmer bar of the figure's size reads as
          loading, where a lone ellipsis read as a value. */}
      <div className="mt-0.5 num truncate text-[15px] font-semibold tracking-[-0.02em] text-white">
        {value === "…" ? <span className="skeleton inline-block h-4 w-16 rounded align-middle" role="status" aria-label={`${label} loading`} /> : value}
      </div>
      {sub != null && <div className="hint mt-0.5">{sub}</div>}
    </div>
  );
}

/**
 * A HEADER STAT THAT IS A DOLLAR FIGURE, which is TWO reads, not one.
 *
 * `MarketStat` covers a figure with one source that can be absent. Every USD magnitude on the
 * token page is `<figure in quote units> * <the quote asset's USD price>`, so it can lose
 * either half, and the halves fail differently:
 *
 *   the payload has not arrived        -> "…"
 *   the FIGURE's source did not answer -> "-", the mark `MarketStat` and `HoldersPanel` both
 *                                         render, reason in the title
 *   the USD REFERENCE did not answer   -> the figure IN QUOTE UNITS ("45.058 WBNB"), which is
 *                                         what was actually read. This is the fallback
 *                                         `TokenCard` has always made, and the page not
 *                                         making it is how the same launch showed "Market cap
 *                                         $0" in the header and "Market cap 45.058 WBNB" on
 *                                         the card three inches away.
 *   both answered                      -> the dollar figure
 *
 * A DASH WOULD BE WRONG FOR THE THIRD CASE and that is the whole point of it being separate:
 * the pool balance, the trade sweep and the price all came back, and throwing them away
 * because the dollar conversion did not is a second way to publish less than we know.
 *
 * THE FOUR CASES ARE NO LONGER DECIDED HERE. They were, and nine other surfaces printed the
 * same product with a `$` in front of it and no branch at all - the board header, both cards,
 * /scan, /u, /chains, /portfolio and the OG PNG. `lib/usd.ts` owns the decision now and this
 * is one of its callers; the prose above is what it implements. See that file for why the
 * rate, when a caller has one, is what the third case tests rather than the product.
 *
 * Structurally typed rather than importing `MarketData`, so a client bundle pulls in no
 * server module and `contracts/script/prove-tax-row.mjs` can render it against a literal.
 */
export function UsdStat<T extends WithUnread & { quoteSymbol: string; quoteUsd: number }>({
  label,
  market,
  source,
  usd,
  base,
}: {
  label: string;
  market: T | null;
  /** The figure's OWN source, when it has one that can be absent. Market cap has none: it is
   *  read off the launch record, and a page rendering at all has that. */
  source?: string;
  usd: (m: T) => number;
  base: (m: T) => number;
}) {
  const r = readUsd({
    data: market,
    usd: market ? usd(market) : 0,
    base: market ? base(market) : 0,
    quoteSymbol: market?.quoteSymbol,
    rate: market?.quoteUsd,
    source,
  });
  if (r.state === "usd") return <Stat label={label} value={r.text} />;
  return (
    <Stat
      label={label}
      value={
        <span className={r.state === "unread" || r.state === "no-unit" ? "text-mut" : undefined} title={r.title || undefined}>
          {r.text}
        </span>
      }
    />
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={clsx("skeleton rounded-lg", className)} />;
}

/** A designed empty state: an icon, one line that says what is (not) here, one next step. */
export function EmptyState({ icon, title, hint, action, className }: { icon?: React.ReactNode; title: string; hint?: React.ReactNode; action?: React.ReactNode; className?: string }) {
  return (
    <div className={clsx("flex flex-col items-center px-6 py-10 text-center", className)}>
      {icon && (
        <div className="empty-medal theme-accent mb-3">
          <span className="relative">{icon}</span>
        </div>
      )}
      <div className="text-[15px] font-semibold text-white">{title}</div>
      {hint && <div className="mt-1 max-w-sm text-[13px] leading-relaxed text-mut">{hint}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/** A compact trust fact (LP locked, verified, fee): icon, short words, one tone. */
export function TrustChip({ icon, label, tone = "mut", title }: { icon?: React.ReactNode; label: React.ReactNode; tone?: "ok" | "warn" | "bad" | "mut" | "acc"; title?: string }) {
  const cls = {
    ok: "border-up/25 bg-up/[0.08] text-up",
    warn: "border-warn/30 bg-warn/[0.08] text-warn",
    bad: "border-danger/35 bg-danger/[0.08] text-danger",
    mut: "border-white/10 bg-white/[0.035] text-white/70",
    acc: "border-acc/30 bg-acc/[0.08] text-acc",
  }[tone];
  return (
    <span title={title} className={clsx("inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-semibold", cls)}>
      {icon}
      {label}
    </span>
  );
}
