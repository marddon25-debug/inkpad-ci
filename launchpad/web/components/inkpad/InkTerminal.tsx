"use client";

// INK Launcher's trading terminal: every token on Ink in a list on the left, and the picked token's chart, trades and trade
// box beside it (the same parts as its own page: components/inkpad/InkTokenPage.tsx). Picking a token changes the view
// without leaving the page; the address is kept in ?t= so the view can be linked to.
//
// The list is read again every few seconds and its order moves with it. What is open does not: it changes when somebody
// presses another token, and never by itself.
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import clsx from "clsx";
import { Skeleton } from "@/components/ui";
import { CaretDown, Search } from "@/components/icons";
import { fmtUsd, fmtUsdCompact } from "@/lib/format";
import { inkListed } from "@/lib/inkpad/hidden";
import { heightsOf, queryOf, trapWords, type MarketSort } from "@/lib/inkpad/market";
import { ageOf, INK_TERMINAL_SORTS, inkTerminalPick, termRows, termSearch, termShown, termSort, type InkTermRow } from "@/lib/inkpad/terminal";
import { INKPAD } from "@/lib/inkpad/site";
import type { InkSeen } from "./InkAnyToken";
import { inkChain } from "./inkChain";
import { InkChange, InkSpark } from "./inkBits";
import { InkMark } from "./InkBrand";
import { InkFace, useInkTokens } from "./InkToken";
import { InkTokenPage } from "./InkTokenPage";
import { useInkBead } from "./useInkBead";
import { useInkMarket, useInkSearch, useInkTokenMarket } from "./useInkMarket";

/** Rows drawn at a time, and how long the page waits for the whole list before it opens the first token it has. */
const STEP = 60, WAIT_MS = 2_500;
const low = (a: string) => a.toLowerCase();

/** One token of the list. `twin`: another one here has the same ticker, so it says which one it is. */
const Row = memo(function Row({ r, on, isNew, twin, now, onPick }: { r: InkTermRow; on: boolean; isNew: boolean; twin: boolean; now: number; onPick: (address: string) => void }) {
  const a = low(r.address), pts = useMemo(() => heightsOf(r.line).map((h) => h + 0.02), [r.line]);
  return (
    <button type="button" onClick={() => onPick(a)} aria-current={on ? "true" : undefined} data-ink-term-row={a} data-fill title={`${r.name || r.symbol}${r.price === null ? "" : `, ${fmtUsd(r.price)}`}`}
      className={clsx("tap lq-own lq-own-slim flex w-full min-w-0 items-center gap-2.5 text-left", on && "lq-own-on")}>
      <InkFace address={r.address} symbol={r.symbol} logo={r.image} size={36} alt="" />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1 text-[13.5px] font-semibold leading-tight text-fg">
          <bdi dir="ltr" className="truncate">${r.symbol || "-"}</bdi>
          {r.own ? <><InkMark size={12} /><span className="sr-only">, launched here</span></> : null}
        </span>
        <span className="num mt-0.5 block truncate text-[11.5px] leading-4 text-mut">
          {r.back !== undefined ? <span className="text-warn" data-ink-trap title={trapWords(r.back).long}>{trapWords(r.back).short}</span>
            : isNew ? <><span className="sr-only">Age </span>{r.born && now > 0 ? `${ageOf(now - r.born)} old` : "-"}</> : <>Vol {r.volume === null ? "-" : fmtUsdCompact(r.volume)}</>}
          {twin ? <span className="ink-term-twin" title={r.address}> …{a.slice(-4)}</span> : null}
        </span>
      </span>
      {pts.length > 2 ? <InkSpark pts={pts} className="ink-term-line" /> : null}
      <span className="shrink-0 text-right">
        <span className="lq-num block text-[15px] leading-tight" title="Market cap"><span className="sr-only">Market cap </span>{r.cap === null ? "-" : fmtUsdCompact(r.cap)}</span>
        <span className="sr-only">, 24 hours </span><InkChange dash pct={r.change} title="Price change over 24 hours" className="!bg-transparent !px-0 !py-0 !text-[11px]" />
      </span>
    </button>
  );
});

/** `at` null: none of them is on. */
function Pick<T extends string>({ label, list, at, onPick }: { label: string; list: readonly { k: T; label: string }[]; at: T | null; onPick: (k: T) => void }) {
  const bead = useInkBead();
  return (
    <div ref={bead} className="lq-pick lq-pick-tabs !min-w-0" role="group" aria-label={label} style={{ "--n": list.length, "--at": list.findIndex((s) => s.k === at) } as React.CSSProperties}>
      {list.map((s) => <button key={s.k} type="button" aria-pressed={at === s.k} onClick={() => onPick(s.k)}>{s.label}</button>)}
    </div>
  );
}
const PLACES = [{ k: "all", label: "All of Ink" }, { k: "own", label: "Launched here" }] as const;

// On a wide screen the list stands beside the token. On a phone it is folded away above it, and its rows are made when it is
// opened, not while the page loads. (the server cannot know: its page has the wide one)
const WIDE = "(min-width: 1024px)";
const turned = (on: () => void) => { const m = window.matchMedia(WIDE); m.addEventListener("change", on); return () => m.removeEventListener("change", on); };
const beside = () => window.matchMedia(WIDE).matches;

export function InkTerminal() {
  const cfg = inkChain();
  const { tokens, error } = useInkTokens(true), market = useInkMarket();
  const [q, setQ] = useState(""), [sort, setSort] = useState<MarketSort>("volume"), [place, setPlace] = useState<"all" | "own">("all");
  const [listOpen, setListOpen] = useState(false), drawn = useSyncExternalStore(turned, beside, () => true) || listOpen; // phones: the list is folded away under the picked token
  const own = place === "own", text = queryOf(q), { more, busy, failed } = useInkSearch(own ? "" : q);
  // what a search finds stands in the order of how well it fits, until one of the three orders is pressed
  const [picked, setPicked] = useState<MarketSort | null>(null), by = text ? picked : sort;
  useEffect(() => { if (!text) setPicked(null); }, [text]);
  const [now, setNow] = useState(0);
  useEffect(() => { const on = () => setNow(Math.floor(Date.now() / 1000)); on(); const id = setInterval(on, 60_000); return () => clearInterval(id); }, []);

  const rows = useMemo(() => termRows(tokens, market.rows, market.eth), [tokens, market.rows, market.eth]);
  const list = useMemo(() => {
    if (!rows) return null;
    const some = inkListed(text ? termSearch(rows, more, text, own) : rows, text);
    return by ? termSort(some, by, own) : some;
  }, [rows, more, text, by, own]);

  // ---- what is open: the address asked for, else the first of the list once the list is whole
  const [open, setOpen] = useState(""), [waited, setWaited] = useState(false);
  useEffect(() => {
    const link = new URLSearchParams(window.location.search), t = inkTerminalPick(link.get("t")), look = (link.get("q") ?? "").trim().slice(0, 80);
    if (t) setOpen(t);
    if (look) { setQ(look); setListOpen(true); } // (a search that found nothing on the home page goes on here)
    const id = setTimeout(() => setWaited(true), WAIT_MS);
    return () => clearTimeout(id);
  }, []);
  const whole = (market.rows !== null || !!market.error) && (tokens !== null || !!error);
  useEffect(() => {
    const first = inkListed(rows ?? []);
    if (open || !first.length || !(whole || waited) || inkTerminalPick(new URLSearchParams(window.location.search).get("t"))) return;
    setOpen(low(termSort(first, "volume")[0].address));
  }, [open, rows, whole, waited]);

  const listed = useMemo(() => (open ? rows?.find((r) => low(r.address) === open) ?? null : null), [rows, open]);
  // (a token that stands in neither list: its line is made from what its own page reads)
  const { market: single } = useInkTokenMarket(open && rows && !listed ? open : null);
  const [seen, setSeen] = useState<InkSeen | null>(null);
  const openRow = useMemo<InkTermRow | null>(() => {
    const r = listed ?? (single && low(single.row.address) === open ? { ...single.row, own: false } : null);
    // (its page has just read its figures: the line beside it says the same)
    return r && seen?.address === open ? { ...r, price: seen.price, change: seen.change, cap: seen.cap ?? r.cap, volume: seen.volume ?? r.volume } : r;
  }, [listed, single, seen, open]);

  const page = useRef<HTMLDivElement>(null);
  const pick = useCallback((address: string) => {
    const a = low(address), u = new URL(window.location.href), top = page.current?.getBoundingClientRect().top ?? 0;
    setOpen(a);
    setListOpen(false);
    // (on a phone the list folds away above what was picked: the token's name is what to see next, not the middle of its page)
    if (top < 0 && !beside()) window.scrollBy({ top: top - 84, behavior: "instant" });
    u.searchParams.set("t", a);
    window.history.replaceState(null, "", u.toString());
  }, []);

  // ---- the list is drawn a stretch at a time
  const key = `${by}|${place}|${text}`, [many, setMany] = useState({ of: key, n: STEP }), n = many.of === key ? many.n : STEP;
  const box = useRef<HTMLDivElement>(null), end = useRef<HTMLSpanElement>(null);
  useEffect(() => { if (box.current) box.current.scrollTop = 0; }, [key]);
  const total = list?.length ?? 0;
  useEffect(() => {
    const el = end.current;
    if (!el || n >= total) return;
    const see = new IntersectionObserver((x) => { if (x.some((e) => e.isIntersecting)) setMany({ of: key, n: n + STEP }); }, { root: box.current, rootMargin: "400px" });
    see.observe(el);
    return () => see.disconnect();
  }, [key, n, total]);
  const shown = useMemo(() => termShown(drawn && list ? list : [], n, text ? "" : open, drawn ? openRow : null), [drawn, list, n, text, open, openRow]);
  const twins = useMemo(() => { const c = new Map<string, number>(); for (const r of list ?? []) { const s = low(r.symbol); c.set(s, (c.get(s) ?? 0) + 1); } return c; }, [list]);

  if (!cfg) return null;
  const line = (r: InkTermRow) => { const a = low(r.address), on = a === open; return <Row key={a} r={on && openRow ? openRow : r} on={on} isNew={by === "new"} twin={(twins.get(low(r.symbol)) ?? 0) > 1} now={now} onPick={pick} />; };
  const walk = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const all = [...(box.current?.querySelectorAll<HTMLElement>("[data-ink-term-row]") ?? [])], i = all.indexOf(document.activeElement as HTMLElement), to = all[i < 0 ? 0 : i + (e.key === "ArrowDown" ? 1 : -1)];
    if (to) { e.preventDefault(); to.focus(); }
  };
  const openTok = tokens?.find((t) => low(t.address) === open) ?? null;
  // (told apart only once the pad's own list has been read: until then the token's page finds out for itself)
  const elsewhere = tokens !== null && !!listed && !listed.own;

  return (
    <div className="grid gap-4 lg:grid-cols-[232px_minmax(0,1fr)] xl:grid-cols-[292px_minmax(0,1fr)] 2xl:grid-cols-[328px_minmax(0,1fr)]" data-ink-terminal={open || "none"} data-list={listOpen ? "open" : undefined} ref={page}>
      <aside className="ink-panel ink-term-side min-w-0 self-start p-3 lg:sticky lg:top-[84px]" aria-label="Tokens">
        <button type="button" className="flex min-h-[44px] w-full items-center gap-3 rounded-xl pl-2 text-left lg:hidden" aria-expanded={listOpen} onClick={() => setListOpen((v) => !v)} data-ink-term-toggle>
          <span className="min-w-0 flex-1 truncate text-[14px] font-semibold text-fg">{openRow ? `$${openRow.symbol}` : "Tokens"}</span>
          <span className="shrink-0 text-[12.5px] font-semibold text-acc">{listOpen ? "Hide list" : "All tokens"}</span>
          <span className="ink-fold-dot" aria-hidden><CaretDown size={17} /></span>
        </button>
        <div className={clsx("space-y-2.5 lg:block", listOpen ? "mt-3 block" : "hidden")} onKeyDown={walk}>
          <label className="relative block">
            <span className="sr-only">Search every token on {INKPAD.chainLabel}</span>
            <Search size={16} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-mut" />
            <input className="input ink-search w-full !pl-10 text-[13.5px]" placeholder="Token or address" autoComplete="off" autoCapitalize="none" spellCheck={false} enterKeyHint="go" value={q} onChange={(e) => setQ(e.target.value)} data-ink-term-search
              onKeyDown={(e) => { if (e.key !== "Enter") return; const to = /^0x[0-9a-f]{40}$/.test(text) ? text : list?.[0]?.address; if (text && to) { e.preventDefault(); pick(to); } }} />
          </label>
          <Pick label="Which tokens" list={PLACES} at={place} onPick={setPlace} />
          <Pick label="Sort tokens" list={INK_TERMINAL_SORTS} at={by} onPick={text ? setPicked : setSort} />
          <div ref={box} className="ink-term-list max-h-[52svh] space-y-1 overflow-y-auto lg:max-h-[calc(100svh-306px)]" data-ink-term-list>
            {shown.top ? <div className="ink-term-top">{line(shown.top)}</div> : null}
            {!drawn ? null : !list ? (
              error && market.error ? <p role="alert" className="px-2 py-4 text-[12.5px] text-mut">The tokens could not be read just now. Retrying.</p>
                : Array.from({ length: 8 }, (_, i) => <Skeleton key={i} className="h-[54px] !rounded-full" />)
            ) : shown.rows.length ? shown.rows.map(line)
              : text && failed ? null : text && busy ? Array.from({ length: 3 }, (_, i) => <Skeleton key={i} className="h-[54px] !rounded-full" />)
              : <p className="px-2 py-4 text-[12.5px] text-mut">{text ? "No token matches." : own && tokens === null ? "The tokens launched here could not be read just now. Retrying." : "No token has launched yet."}</p>}
            {text && failed ? <p role="status" className="px-2 py-4 text-[12.5px] text-mut">The search could not be read just now. Retrying.</p> : null}
            {list && !own && !market.rows && market.error ? <p role="status" className="px-2 py-4 text-[12.5px] text-mut">Only the tokens launched here could be read just now. Retrying.</p> : null}
            {n < total ? <span ref={end} className="block h-px" aria-hidden /> : null}
          </div>
        </div>
      </aside>
      <div className="min-w-0">
        {open ? <InkTokenPage key={open} address={open} known={openTok} elsewhere={elsewhere} row={openRow} onOpen={pick} onSeen={setSeen} embedded />
          : rows && rows.length === 0 && whole ? <div className="ink-panel p-8 text-center text-[14px] text-mut">No token has launched on {INKPAD.name} yet.</div>
          : <div className="space-y-4" aria-busy="true"><Skeleton className="h-[72px] w-full !rounded-[34px]" /><Skeleton className="h-[460px] w-full !rounded-[34px]" /></div>}
      </div>
    </div>
  );
}
