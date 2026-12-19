"use client";
// The block beside the featured $STARKPAD card: ONE "Launches" list (owner 2026-12-08: STARKPad's and Qubyt's launches
// are not two separate blocks). Every row carries its source ("STARKPad" or "Qubyt"), so a Qubyt token is never read
// as a STARKPad launch. Rules: lib/starknet/featuredSide.ts launchPicks. It reads the board the page already polls:
// no request of its own, nothing here delays the first render (the file itself is loaded after the grid). Real data
// only: an empty pick says so, an unknown figure reads "-". No platform-wide totals.
// Live pass (owner 2026-12-10: "this section needs to be attractive, not sleepy"): the orders are tabs instead of a
// dropdown; rows are ranked, each with a depth bar behind it (its 24h volume against the list's largest; the curve's
// progress while on the curve), a caret on the 24h change, a lift on hover; a row whose numbers changed on the
// board's last read flashes green / red once (a still tint under reduced motion; lib/starknet/featuredLive.ts).
import { useMemo, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { fmtUsdCompact } from "@/lib/format";
import { fmtChange } from "@/lib/terminalSearch";
import type { BoardRow } from "@/lib/starknet/boardRows";
import { lookalikeOf } from "@/lib/starknet/lookalike";
import { launchPicks, LAUNCH_DEFAULT, LAUNCH_ROWS, LAUNCH_MODES, padFigure, type LaunchMode, type LaunchRow, type SideCurveIn } from "@/lib/starknet/featuredSide";
import { isStarkpadToken } from "@/lib/starknet/marketGrid";
import { fxClass, rowKey, volShares } from "@/lib/starknet/featuredLive";
import { FEATURED_TAG, STARKPAD_PIN, pinTrending } from "@/lib/starknet/featuredTokens";
import { TRENDING_HOW } from "@/lib/starknet/trendingScore";
import { EcosystemPill } from "./EcosystemPill";
import { TokenAvatar } from "@/components/TokenAvatar";
import { Skeleton } from "@/components/ui";
import { CaretDown, CaretUp, Star } from "@/components/icons";
import { useReducedMotion, useRowFlashes, type Tick } from "./featuredFx";
import s from "./featured.module.css";

const href = (token: string) => `/terminal/${token}?chain=starknet`;
/** the featured card's own height on tablets (the blocks sit in its row); on a phone they are as tall as their rows;
 *  from lg up the row is as tall as the TEK slot's film banner and this block stretches to it (its rows share the room) */
const SHELL = "flex min-w-0 flex-col rounded-2xl border border-white/[0.06] bg-white/[0.022] p-5 md:h-[392px] md:[@media(pointer:coarse)]:h-[404px] lg:h-auto lg:min-h-[392px] lg:[@media(pointer:coarse)]:h-auto lg:[@media(pointer:coarse)]:min-h-[404px]";
/** the tabs' short labels (the full ones stay in LAUNCH_MODES) */
const TAB_LABEL: Record<LaunchMode, string> = { trending: "Trending", new: "New", active: "Active", graduating: "Graduating", graduated: "Graduated" };
const SOURCE_LABEL: Record<LaunchRow["source"], string> = { starkpad: "STARKPad", qubyt: "Qubyt", other: "" };
/** $STARKPAD's pinned row reads "Official" (owner 2026-12-12: "make official on starkpad"); the other pins "Featured" */
const OFFICIAL_TAG = "Official";
const canon = (t: string) => { try { return "0x" + BigInt(t).toString(16); } catch { return String(t).toLowerCase(); } };
const isOfficialPin = (token: string) => canon(token) === canon(STARKPAD_PIN);
/** extra ranked rows from lg up, where the block is as tall as the TEK banner (owner 2026-12-12: "fill that zone") */
const LG_EXTRA_ROWS = 4;
const skipFlagged = (r: BoardRow) => !!lookalikeOf({ token: r.token, symbol: r.symbol, name: r.name, official: r.official });

/** The 24h change with a caret (colour is never the only cue); unknown reads "-". */
function Change({ v }: { v: number | null }) {
  const flat = v === null || Math.abs(v) < 0.05;
  const up = !flat && (v as number) > 0;
  return (
    <span dir="ltr" className={clsx("num inline-flex items-center gap-0.5 text-[11.5px] font-semibold leading-4", flat ? "text-mut" : up ? "text-up" : "text-down")}>
      {!flat && (up ? <CaretUp size={11} aria-hidden /> : <CaretDown size={11} aria-hidden />)}
      {fmtChange(v === null ? null : Math.round(v * 10) / 10)}
    </span>
  );
}

/** A promoted token pinned above the Trending order (lib/starknet/featuredTokens.ts): tagged "Featured", no rank
 *  number (the ranked rows below keep theirs), market cap, 24h volume and 24h change. Unknown reads "-". */
export interface PinnedIn { token: string; symbol: string; name: string; logo?: string; mcapUsd: number | null; volUsd: number | null; ch24h: number | null }
function PinnedRow({ p, onWarm }: { p: PinnedIn; onWarm?: (t: string) => void }) {
  return (
    <li className="lg:flex lg:max-h-[66px] lg:flex-1 lg:flex-col">
      <Link prefetch={false} href={href(p.token)} onMouseEnter={() => onWarm?.(p.token)} onTouchStart={() => onWarm?.(p.token)} aria-label={`${p.name || p.symbol} ($${p.symbol}), featured`}
        className="relative flex min-h-[44px] min-w-0 items-center gap-2.5 overflow-hidden rounded-xl bg-gradient-to-r from-[#EC796B]/[0.24] via-[#EC796B]/[0.10] to-[#EC796B]/[0.04] px-2 py-1 shadow-[0_0_16px_-6px_rgba(236,121,107,0.75)] ring-1 ring-inset ring-[#EC796B]/60 lg:flex-1 transition duration-150 hover:-translate-y-px hover:ring-[#EC796B] motion-reduce:hover:translate-y-0 max-md:[@media(pointer:coarse)]:min-h-[48px]" data-side-pinned>
        {/* the rank column stays empty: a promotion is never a rank */}
        {/* owner 2026-12-19 "really highlighted": a coral edge and a star where the rank would be (still no number) */}
        <span aria-hidden className="pointer-events-none absolute inset-y-0 left-0 w-[3px] bg-[#EC796B]" />
        <span className="grid w-4 shrink-0 place-items-center text-[#EC796B]" aria-hidden><Star size={13} /></span>
        <span className="relative shrink-0"><TokenAvatar src={p.logo} symbol={p.symbol} address={p.token} size={30} square /></span>
        <span className="relative min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5 overflow-hidden">
            <bdi dir="ltr" className="shrink-0 text-[13.5px] font-bold leading-5 text-fg">${p.symbol || "-"}</bdi>
            {isOfficialPin(p.token)
              ? <span className="shrink-0 rounded-full bg-[#EC796B] px-1.5 py-px text-[9px] font-bold uppercase text-[#1a1114]" title="STARKPad's own token" data-side-official>{OFFICIAL_TAG}</span>
              : <span className="shrink-0 rounded-full bg-[#EC796B] px-1.5 py-px text-[9px] font-bold uppercase text-[#1a1114]" title="Promoted on STARKPad" data-side-featured>{FEATURED_TAG}</span>}
            <EcosystemPill token={p.token} className="!text-[9px]" />
          </span>
          <span className="num block truncate text-[11.5px] leading-4 text-mut" title="Volume in the last 24 hours">Vol 24h {p.volUsd === null ? "-" : fmtUsdCompact(p.volUsd)}</span>
        </span>
        <span className="relative flex shrink-0 flex-col items-end">
          <span className="num text-[13px] font-semibold leading-5 text-fg" title="Market cap">{p.mcapUsd === null ? "-" : fmtUsdCompact(p.mcapUsd)}</span>
          <Change v={p.ch24h} />
        </span>
      </Link>
    </li>
  );
}

function Row({ r, rank, bar, fx, right, onWarm, lgOnly }: { r: LaunchRow; rank: number; /** shown from lg up only */ lgOnly?: boolean; /** the depth bar's width, 0-100; null = none */ bar: number | null; fx: string; right: React.ReactNode; onWarm?: (t: string) => void }) {
  const tag = SOURCE_LABEL[r.source];
  return (
    <li className={clsx("lg:flex lg:max-h-[66px] lg:flex-1 lg:flex-col", lgOnly && "hidden")}>
      {/* a tap target of at least 44 px everywhere; 48 on a touch phone, where the block grows with its rows (from md up
          the block has the featured card's fixed height: six 44 px rows under the 44 px touch tabs) */}
      <Link prefetch={false} href={href(r.token)} onMouseEnter={() => onWarm?.(r.token)} onTouchStart={() => onWarm?.(r.token)} aria-label={tag ? `${r.name || r.symbol} ($${r.symbol}), launched on ${tag}` : `${r.name || r.symbol} ($${r.symbol})`}
        className={clsx("relative flex min-h-[44px] min-w-0 items-center gap-2.5 overflow-hidden rounded-xl px-2 py-1 lg:flex-1 transition duration-150 hover:-translate-y-px hover:bg-white/[0.05] motion-reduce:hover:translate-y-0 max-md:[@media(pointer:coarse)]:min-h-[48px]", fx)} data-side-row>
        {bar !== null && <span aria-hidden className="pointer-events-none absolute inset-y-1 left-0 rounded-lg bg-gradient-to-r from-[#EC796B]/[0.13] to-[#EC796B]/[0.02]" style={{ width: `${Math.max(4, bar)}%` }} data-side-bar />}
        <span className={clsx("num relative w-4 shrink-0 text-center text-[11.5px] font-bold", rank <= 3 ? "text-[#F5A093]" : "text-mut")} aria-hidden data-side-rank>{rank}</span>
        <span className="relative shrink-0"><TokenAvatar src={r.logo} symbol={r.symbol} address={r.token} size={30} square /></span>
        <span className="relative min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <bdi dir="ltr" className="truncate text-[13px] font-semibold leading-5 text-fg">${r.symbol || "-"}</bdi>
            {tag && <span className={clsx("shrink-0 rounded-full px-1.5 py-px text-[9px] font-semibold uppercase", r.source === "starkpad" ? "bg-[#EC796B]/15 text-[#EC796B]" : "bg-white/[0.06] text-mut")} data-side-source={r.source}>{tag}</span>}
            <EcosystemPill token={r.token} className="!text-[9px]" />
          </span>
          <span className="block truncate text-[11.5px] leading-4 text-mut">{r.name || "-"}</span>
        </span>
        <span className="relative flex shrink-0 flex-col items-end">{right}</span>
      </Link>
    </li>
  );
}

export function FeaturedSide({ rows, curve, curveStrkUsd = 0, onWarm, pinned = [] }: { /** the board's rows; null = not read yet */ rows: readonly BoardRow[] | null; /** the curve board's launches; null = not read / not live */ curve: readonly SideCurveIn[] | null; curveStrkUsd?: number; onWarm?: (token: string) => void; /** promoted tokens pinned above the Trending order (no rank) */ pinned?: readonly PinnedIn[] }) {
  const [mode, setMode] = useState<LaunchMode>(LAUNCH_DEFAULT);
  const reduced = useReducedMotion();
  // $STARKPAD itself is the featured card beside this block: not repeated here
  // Trending: the pinned tokens are not repeated in the ranked rows, nor is any other row under a pinned token's ticker
  // (owner 2026-12-12: "no need to duplicate"; e.g. an old curve launch named STARKPERPS with no figures)
  const pinKeys = useMemo(() => new Set(mode === "trending" ? pinned.map((p) => canon(p.token)) : []), [pinned, mode]);
  const pinSyms = useMemo(() => new Set(mode === "trending" ? pinned.map((p) => (p.symbol || "").toUpperCase()).filter(Boolean) : []), [pinned, mode]);
  const list = useMemo(() => (rows ? launchPicks(rows, curve, mode, { n: LAUNCH_ROWS + LG_EXTRA_ROWS, curveStrkUsd, skip: skipFlagged, exclude: isStarkpadToken })
    .filter((r) => !pinKeys.has(canon(r.token)) && !pinSyms.has((r.symbol || "").toUpperCase())) : null), [rows, curve, mode, curveStrkUsd, pinKeys, pinSyms]);
  // depth bars: each row's 24h volume against the list's largest (the board's own figure; the picks don't carry it)
  const vols = useMemo(() => new Map((rows ?? []).map((r) => [rowKey(r.token), r.volUsd] as const)), [rows]);
  const shares = useMemo(() => volShares((list ?? []).map((r) => vols.get(rowKey(r.token)) ?? null)), [list, vols]);
  const flashes = useRowFlashes(list, mode);
  // Trending: the promoted rows pinned on top, unranked; the ranked rows keep their organic order and numbers (the
  // block's fixed height holds LAUNCH_ROWS rows, so the pins take the last ranked rows' room, never their rank)
  const pins = mode === "trending" && list ? pinTrending(list, pinned).pinned : [];
  const fx = (t: Tick | undefined) => (t ? s[fxClass(t.dir, t.n, reduced, "row")] ?? "" : "");
  return (
    <section aria-labelledby="mk-side-launches" className={SHELL} data-featured-side="launches">
      <header className="flex min-w-0 items-baseline gap-2">
        <h4 id="mk-side-launches" className="shrink-0 font-display text-[15px] font-semibold leading-tight text-fg">{mode === "trending" ? "Trending" : "Launches"}</h4>
        <span className="min-w-0 truncate text-[11.5px] leading-4 text-mut" title={mode === "trending" ? TRENDING_HOW : undefined}>{mode === "trending" ? "Most traded tokens right now" : "From STARKPad and Qubyt"}</span>
      </header>
      {/* the orders, one tap each (they were a dropdown); scrolls sideways on a narrow phone */}
      <div role="group" aria-label="Launches order" className="mt-3 flex shrink-0 gap-0.5 overflow-x-auto rounded-xl border border-white/[0.06] bg-black/20 p-0.5 [scrollbar-width:none] max-sm:[mask-image:linear-gradient(90deg,#000_82%,transparent)] [&::-webkit-scrollbar]:hidden" data-side-tabs>
        {LAUNCH_MODES.map((m) => (
          <button key={m.k} type="button" aria-pressed={mode === m.k} title={m.label} onClick={() => setMode(m.k)} data-side-tab={m.k}
            className={clsx("inline-flex min-h-[30px] flex-1 shrink-0 items-center justify-center whitespace-nowrap rounded-[10px] px-2 text-[11.5px] font-semibold transition-colors [@media(pointer:coarse)]:min-h-[44px]", mode === m.k ? "bg-white/[0.09] text-fg shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]" : "text-mut hover:bg-white/[0.04] hover:text-fg")}>
            {TAB_LABEL[m.k]}
          </button>
        ))}
      </div>
      {list === null ? (
        <div className="mt-2 space-y-2">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-10 rounded-xl" />)}</div>
      ) : !list.length && !pins.length ? (
        <p className="py-6 text-center text-[12.5px] text-mut" data-side-empty>{LAUNCH_MODES.find((m) => m.k === mode)!.empty}</p>
      ) : (
        <ul className="-mx-2 mt-2 min-h-0 flex-1 overflow-hidden lg:flex lg:flex-col">
          {pins.map((p) => <PinnedRow key={`pin-${p.token}`} p={p} onWarm={onWarm} />)}
          {list.slice(0, Math.max(0, LAUNCH_ROWS + LG_EXTRA_ROWS - pins.length)).map((r, n) => {
            const f = padFigure(r);
            return <Row key={r.token} r={r} rank={n + 1} onWarm={onWarm} lgOnly={n >= LAUNCH_ROWS - pins.length} fx={fx(flashes.get(rowKey(r.token)))}
              bar={f.kind === "curve" ? Math.max(0, Math.min(100, f.pct)) : shares[n] ?? null}
              right={f.kind === "curve" ? (<>
                <span className="num text-[13px] font-semibold leading-5 text-fg" title="Bonding-curve progress to graduation">{f.pct.toFixed(f.pct < 10 ? 1 : 0)}%</span>
                <span className="text-[11px] leading-4 text-mut">on curve</span>
              </>) : (<>
                <span className="num text-[13px] font-semibold leading-5 text-fg" title="Market cap">{f.usd === null ? "-" : fmtUsdCompact(f.usd)}</span>
                {mode === "graduated" ? <span className="text-[11px] leading-4 text-mut">graduated</span> : <Change v={r.ch24h} />}
              </>)} />;
          })}
        </ul>
      )}
    </section>
  );
}
