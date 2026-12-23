"use client";
// How a token looks on INK Launcher: its picture in a round coin (still, or turning), and the figures every list shows.
import clsx from "clsx";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { RemoteImg } from "@/components/TokenAvatar";
import type { TokenSummary } from "@/components/TokenCard";
import { fmtCompact, fmtUsdCompact } from "@/lib/format";
import { readUsd } from "@/lib/usd";
import { inkListed } from "@/lib/inkpad/hidden";
import { isPicture, pictureAt } from "@/lib/inkpad/market";
import { launchWatch, type LaunchWatch } from "@/lib/inkpad/justLaunched";
import { inkLentEdition, onInkLent, withInkLent } from "@/lib/inkpad/lent";
import { inkListRow } from "@/lib/inkpad/listRow";
import { INK_SPARE, ownNode } from "@/lib/inkpad/nodes";
import { askMany, firstNode } from "@/lib/inkpad/swap/ask";
import { inkApi, inkChain } from "./inkChain";

type BoardStat = { volume24hUsd: number | null; holders: number | null; createdAt: number | null; changePct: number | null };

const NO_WATCH: LaunchWatch<TokenSummary> = { on: () => () => {}, edition: () => 0, into: (rows) => rows };
let watch: LaunchWatch<TokenSummary> | null = null;
/** What was launched since the list was made (lib/inkpad/justLaunched.ts): one look at the chain for the whole page, however
 *  many of its parts show the list. */
function launches(): LaunchWatch<TokenSummary> {
  const c = inkChain()?.contracts;
  if (!c?.launchpad) return NO_WATCH;
  const first = firstNode();
  return (watch ??= launchWatch<TokenSummary>({
    pads: [c.launchpad, ...(c.legacyLaunchpads ?? [])],
    nodes: (ownNode(first) ? [first] : INK_SPARE.slice(0, 2)).map((u) => (questions) => askMany(u, questions)),
    token: async (a) => {
      const r = await fetch(inkApi.token(a), { cache: "no-store" }), t = r.ok ? ((await r.json()) as { token?: TokenSummary | null }).token : null;
      return t ? (inkListRow(t) as TokenSummary) : null;
    },
  }));
}

/** One feed for the price line, the carousel and the board: the same two reads, so one request each however many of
 *  them are on the page. The board's figures (24 h volume and change, holders, launch time) join the token list.
 *  `every`: with those that stand on no list (lib/inkpad/hidden.ts), for what somebody holds, has launched or asks for by address. */
export function useInkTokens(every = false): { tokens: TokenSummary[] | null; error: string } {
  const cfg = inkChain();
  const { data, error } = usePoll<{ tokens: TokenSummary[]; error?: string }>(cfg ? inkApi.tokens() : null, { every: 30_000, persist: true });
  const board = usePoll<{ stats: Record<string, BoardStat> }>(cfg ? withBase("/api/ink-board") : null, { every: 30_000, persist: true });
  // (and the figures a token's own page has just read go before the list's older ones)
  const lent = useSyncExternalStore(onInkLent, inkLentEdition, () => 0), born = launches(), news = useSyncExternalStore(born.on, born.edition, () => 0);
  const tokens = useMemo(() => {
    const all = data?.tokens ? born.into(data.tokens) : null, list = all && !every ? inkListed(all) : all, st = board.data?.stats;
    if (!list) return list;
    return withInkLent(!st ? list : list.map((t) => { const x = st[t.address.toLowerCase()]; return x ? ({ ...t, stats: { ...(t.stats ?? {}), ...x } as unknown as TokenSummary["stats"] } as TokenSummary) : t; }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `lent` says when the lent figures changed, `news` when something was launched
  }, [data?.tokens, board.data?.stats, lent, news, every]);
  return { tokens, error: error ?? "" };
}

/** A market cap in dollars when the USD reference was read, else in the unit it was read in (lib/usd.ts). */
export const capOf = (t: TokenSummary) => readUsd({ data: t, usd: t.mcapUsd, base: t.mcapBase, quoteSymbol: t.quoteSymbol });
/** The change over 24 h as the board's figures have it, null while they are not known. (Not from the card's line: that one
 *  goes through its last two dozen trades, however old they are.) */
export const changeOf = (t: TokenSummary) => { const c = (t.stats as { changePct?: number | null } | null | undefined)?.changePct; return typeof c === "number" ? c : null; };
export const volOf = (t: TokenSummary) => (t.stats && typeof t.stats.volume24hUsd === "number" ? fmtUsdCompact(t.stats.volume24hUsd) : "-");
export const holdersOf = (t: TokenSummary) => (t.stats && typeof t.stats.holders === "number" ? fmtCompact(t.stats.holders) : "-");

// a token with no picture wears Ink's own violets (top, bottom, letters), picked by its address so it always looks the same
const INKS = [["#8352f7", "#4a18c4", "#fff"], ["#cbb2ff", "#9d72ff", "#2a0a80"], ["#f1e9ff", "#b795ff", "#3a0fae"], ["#7a45f5", "#3a12a8", "#fff"]] as const;

/** A picture from DexScreener's own servers: loaded from there, in the size it is drawn at. */
function DexFace({ src, size, alt, glyph }: { src: string; size: number; alt: string; glyph: React.ReactElement }) {
  const [bad, setBad] = useState(""), [here, setHere] = useState(""), at = useRef<HTMLImageElement>(null);
  // (one that came or failed before the page was awake told nobody)
  useEffect(() => { const el = at.current; if (el?.complete && el.currentSrc) (el.naturalWidth === 0 ? setBad : setHere)(src); }, [src]);
  if (bad === src) return glyph;
  // (until the picture is here the token's letters stand in its place, never an empty circle)
  // eslint-disable-next-line @next/next/no-img-element
  const picture = <img ref={at} src={pictureAt(src, size)} srcSet={`${pictureAt(src, size)} 1x, ${pictureAt(src, size * 2)} 2x`} alt={alt} width={size} height={size} loading="lazy" decoding="async" referrerPolicy="no-referrer" draggable={false} onLoad={() => setHere(src)} onError={() => setBad(src)} style={{ width: size, height: size }} className={clsx("shrink-0 rounded-full object-cover", here === src ? "bg-[#2a0c80]" : "absolute inset-0 opacity-0")} />;
  return <span className="relative inline-grid shrink-0" style={{ width: size, height: size }}>{here === src ? null : <span aria-hidden className="contents">{glyph}</span>}{picture}</span>;
}

/** The token's picture as one face of a coin. */
export function InkFace({ address, symbol, logo, size, alt }: { address: string; symbol: string; logo?: string | null; size: number; alt?: string }) {
  const [a, b, ink] = INKS[(parseInt(address.slice(2, 8), 16) || 0) % INKS.length];
  const glyph = (
    <span className="grid shrink-0 place-items-center rounded-full font-extrabold" style={{ color: ink, width: size, height: size, fontSize: Math.max(9, Math.round(size * 0.34)), background: `linear-gradient(140deg, ${a}, ${b})` }}>
      {(symbol || "?").slice(0, size < 26 ? 1 : 2).toUpperCase()}
    </span>
  );
  if (!logo) return glyph;
  if (isPicture(logo)) return <DexFace src={logo} size={size} alt={alt ?? (symbol ? `${symbol} logo` : "token logo")} glyph={glyph} />;
  return <RemoteImg src={logo} alt={alt ?? (symbol ? `${symbol} logo` : "token logo")} size={size} sized fallback={glyph} className="shrink-0 rounded-full bg-[#2a0c80] object-cover" />;
}

/** The token as a coin with an edge. It turns on its own (`spin`) or when the card it is on is pointed at. */
export function InkSpin({ address, symbol, logo, size = 66, i = 0, spin = true, className }: { address: string; symbol: string; logo?: string | null; size?: number; i?: number; spin?: boolean; className?: string }) {
  const deep = Math.max(2, size * 0.066);
  return (
    <span className={clsx("lq-coin", !spin && "lq-coin-rest", className)} style={{ "--s": `${size}px`, "--i": i } as React.CSSProperties}>
      {/* back first, front last: a browser that paints the coin flat (Safari's engine without a graphics chip) then still shows its front */}
      <i className="b" aria-hidden style={{ transform: `rotateY(180deg) translateZ(${deep.toFixed(2)}px)` }}><InkFace address={address} symbol={symbol} logo={logo} size={size} alt="" /></i>
      {Array.from({ length: 7 }, (_, k) => <i key={k} style={{ transform: `translateZ(${((k - 3) * deep / 3.2).toFixed(2)}px)` }} />)}
      <i className="f" style={{ transform: `translateZ(${deep.toFixed(2)}px)` }}><InkFace address={address} symbol={symbol} logo={logo} size={size} /></i>
    </span>
  );
}

/** The card's price line, drawn in ink. With fewer than two recorded prices it is a flat rule, never an invented line. */
export function InkLine({ pts, i = 0, id, className }: { pts: readonly number[] | null | undefined; i?: number; id: string; className?: string }) {
  const W = 300, H = 92, p = (pts ?? []).filter((v) => Number.isFinite(v) && v > 0);
  if (p.length < 2) return <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden className={clsx("block w-full", className)} data-ink-spark="flat"><line x1="0" x2={W} y1={H / 2} y2={H / 2} stroke="rgb(255 255 255 / 0.28)" strokeWidth="1.4" strokeDasharray="3 6" vectorEffect="non-scaling-stroke" /></svg>;
  const lo = Math.min(...p), hi = Math.max(...p), y = (v: number) => (hi > lo ? H - 14 - ((v - lo) / (hi - lo)) * (H - 30) : H / 2), x = (k: number) => (k / (p.length - 1)) * (W - 12);
  const d = p.map((v, k) => `${k ? "L" : "M"}${x(k).toFixed(1)} ${y(v).toFixed(1)}`).join(" "), ex = x(p.length - 1), ey = y(p[p.length - 1]);
  return (
    <span className={clsx("relative block", className)} data-ink-spark="line" aria-hidden>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="absolute inset-0 h-full w-full">
        <defs><linearGradient id={`il-${id}`} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#b48cff" stopOpacity="0.55" /><stop offset="1" stopColor="#8f5bff" stopOpacity="0" /></linearGradient></defs>
        <path d={`${d} L${W} ${ey.toFixed(1)} L${W} ${H} L0 ${H}Z`} fill={`url(#il-${id})`} />
        <path className="lq-line" style={{ "--i": i } as React.CSSProperties} pathLength={1} d={d} fill="none" stroke="#e0d2ff" strokeWidth="2.6" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      </svg>
      <span className="lq-dot" style={{ left: `${(ex / W) * 100}%`, top: `${(ey / H) * 100}%` }} />
    </span>
  );
}
