"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import clsx from "clsx";
import { CaretDown } from "@/components/icons";
import { WalletButton } from "@/components/wallet/WalletButton";
import { withBase } from "@/lib/basePath";
import { artOf } from "@/lib/inkpad/art";
import { INKPAD, INKPAD_LINKS, inkActiveTab } from "@/lib/inkpad/site";
import type { SolidName } from "@/lib/inkpad/motion/solid";
import { InkMark, InkName } from "./InkBrand";
import { InkIcon } from "./InkStage";
import { useInkRows } from "./useInkRows";

/** INK Launcher's own header: its mark and name, its tabs, the wallet. Nothing of any other site's navigation: these
 *  pages live outside the shared site layout. Phones: the name and the wallet on one row at the top, and every tab in a
 *  bar at the bottom of the screen, where the thumb is. Wider screens: one row, everything in it. */
const PRIMARY = ["/ink", "/ink/terminal", "/ink/launch", "/ink/bridge", "/ink/portfolio"];

type Item = { href: string; label: string };

/** The bottom bar's own solid icons, each in a few layers that move on their own when its tab is touched. All of them are one
 *  small picture (public/ink-icons/bar.*, drawn by design/bar.ts): the name, the first of its cells there, how many. */
const BAR: Record<string, readonly [string, number, number]> = {
  "/ink": ["compass", 0, 2], "/ink/terminal": ["candles", 2, 3], "/ink/launch": ["rocket", 5, 2], "/ink/bundle": ["stack", 7, 3],
  "/ink/bridge": ["bridge", 10, 2], "/ink/portfolio": ["wallet", 12, 3], more: ["dots", 15, 4],
};
const BAR_ART = { "--bar-avif": `url("${withBase(artOf("/ink-icons/bar.avif"))}")`, "--bar-webp": `url("${withBase(artOf("/ink-icons/bar.webp"))}")` };
/** `hit` = how often its tab was touched: its layers start over each time. The box itself always stays: a browser sends no
 *  click when what was pressed is gone by the time it is let go (the layers let the finger through, inkpad.css). */
function BarIcon({ k, hit }: { k: string; hit: number }) {
  const [name, from, n] = BAR[k] ?? BAR.more;
  return <span className="ink-bi" data-i={name} data-play={hit ? "" : undefined} aria-hidden>{Array.from({ length: n }, (_, i) => <i key={`${hit}.${i}`} style={{ "--c": from + i } as React.CSSProperties} />)}</span>;
}

/** The solid icon beside each entry of the More menu. */
const MORE_ICON: Record<string, SolidName> = { "/ink/tools": "blocks", "/ink/airdrop": "plane", "/ink/referrals": "links", "/ink/docs": "page" };

/** "More" and its menu: closes on a tap outside, on Escape and when the page changes (with the keyboard: useInkRows). */
function useMenu(path: string | null) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { setOpen(false); }, [path]);
  useInkRows(ref, open, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("pointerdown", away); document.removeEventListener("keydown", esc); };
  }, [open]);
  return { open, setOpen, ref };
}

/** The bead of ink behind the tabs: it rests under the open page's tab and runs to the one the pointer is on. Until it has
 *  been measured the open tab keeps its own background (inkpad.css), and the bead is laid straight into its first place:
 *  it slides only from there on, so the open tab's violet letters never stand on the dark bar. */
function useBead(active: string) {
  const bar = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = bar.current;
    if (!el) return;
    const to = (a: Element | null | undefined) => {
      const b = el.getBoundingClientRect(), r = a?.getBoundingClientRect();
      el.style.setProperty("--bx", `${r ? r.left - b.left : 0}px`);
      el.style.setProperty("--bw", `${r ? r.width : 0}px`);
    };
    let frame = 0;
    const rest = () => { to(el.querySelector('[data-tab="on"]')); if (!el.dataset.bead && !frame) frame = requestAnimationFrame(() => { el.dataset.bead = "on"; }); };
    const over = (e: Event) => { const a = (e.target as Element).closest("[data-tab]"); if (a) to(a); };
    const ro = new ResizeObserver(rest); // (called at the start too, once the page has been laid out, and when the face arrives and the words change width)
    ro.observe(el);
    for (const a of el.querySelectorAll("[data-tab]")) ro.observe(a);
    el.addEventListener("pointerover", over);
    el.addEventListener("pointerleave", rest);
    return () => { cancelAnimationFrame(frame); ro.disconnect(); el.removeEventListener("pointerover", over); el.removeEventListener("pointerleave", rest); };
  }, [active]);
  return bar;
}

/** Tabs that open without a wait: their pages (ready files, all of them) are fetched one by one once this page has nothing
 *  left to do, unless the reader saves data or is on a slow line. (Any link is also fetched as it is touched: InkTouch.) */
function useAhead(tabs: readonly string[], path: string | null) {
  const router = useRouter(), list = tabs.filter((h) => h !== path).join();
  const todo = useRef(list);
  todo.current = list;
  useEffect(() => {
    const net = (navigator as { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    if (net?.saveData || /2g|3g/.test(net?.effectiveType ?? "")) return;
    let id = 0, left: string[] | null = null;
    const step = () => { left ??= todo.current.split(","); const href = left.shift(); if (!href) return; try { router.prefetch(href); } catch { /* the tap fetches it */ } id = window.setTimeout(step, 700); };
    const start = () => { id = window.setTimeout(step, 4000); };
    if (document.readyState === "complete") start(); else window.addEventListener("load", start, { once: true });
    return () => { window.clearTimeout(id); window.removeEventListener("load", start); };
  }, [router]);
}

/** The tab under the finger is the lit one from the moment it is touched, while its page is still on the way; sliding off it
 *  gives the light back. `hit` counts the touches, so that an icon plays again each time. */
function useTouch(path: string | null, active: string) {
  const [want, setWant] = useState<string | null>(null);
  const [hit, setHit] = useState({ k: "", n: 0 });
  const wait = useRef(0);
  const until = (ms: number) => { window.clearTimeout(wait.current); if (ms) wait.current = window.setTimeout(() => setWant(null), ms); };
  useEffect(() => { setWant((w) => (w === active ? null : w)); }, [path, active]);
  useEffect(() => () => window.clearTimeout(wait.current), []);
  return {
    want, hit,
    down: (k: string) => {
      until(0);
      setHit((h) => ({ k, n: h.n + 1 }));
      if (navigator.userActivation?.hasBeenActive) navigator.vibrate?.(8); // (Android; before a page's first tap the browser refuses it)
      if (k !== "more") setWant(k);
    },
    up: () => until(250), // (a finger lifted somewhere else opens nothing)
    off: () => { until(0); setWant(null); },
    go: (k: string) => { until(0); if (k === active) { setWant(null); return; } setWant(k); until(6000); }, // (nor does a page that never comes stay lit)
  };
}

function MoreMenu({ items, active, close, className }: { items: Item[]; active: string; close: () => void; className: string }) {
  return (
    <div role="menu" className={clsx("ink-menu absolute z-50 min-w-[232px] rounded-[36px] p-2", className)} data-ink-more-menu>
      {items.map((l) => (
        <Link key={l.href} role="menuitem" href={l.href} prefetch={false} onClick={close} aria-current={active === l.href ? "page" : undefined}
          className={clsx("ink-menu-row flex min-h-[56px] items-center gap-3 rounded-full py-1 pl-2 pr-6 text-[15px] font-bold text-fg", active === l.href ? "bg-white/[0.18]" : "hover:bg-white/[0.12]")}>
          <InkIcon name={MORE_ICON[l.href] ?? "blocks"} size={44} />{l.label}
        </Link>
      ))}
    </div>
  );
}

export function InkNav() {
  const path = usePathname();
  const tab = inkActiveTab(path);
  const onBundle = /^\/ink\/bundle(\/|$)/.test(String(path ?? "").split(/[?#]/)[0]);
  const active = onBundle ? "/ink/bundle" : tab ?? "";
  // the trading tabs in the bar, the Bundler beside them, the rest under More
  const byHref = new Map(INKPAD_LINKS.map((l) => [l.href, l]));
  const main = [...PRIMARY.slice(0, 3).map((h) => byHref.get(h)), { href: "/ink/bundle", label: "Bundler" }, ...PRIMARY.slice(3).map((h) => byHref.get(h))]
    .filter((l): l is Item => !!l);
  const airdropOn = /^0x[0-9a-fA-F]{40}$/.test(String(process.env.NEXT_PUBLIC_INK_AIRDROP ?? "").trim());
  const more: Item[] = [
    ...INKPAD_LINKS.filter((l) => !PRIMARY.includes(l.href) && l.href !== "/ink/docs"),
    ...(airdropOn ? [{ href: "/ink/airdrop", label: "Multisender" }] : []),
    ...INKPAD_LINKS.filter((l) => l.href === "/ink/docs"),
  ];
  const moreActive = !onBundle && !main.some((l) => l.href === active) || /^\/ink\/airdrop(\/|$)/.test(String(path ?? ""));
  const top = useMenu(path);
  const bottom = useMenu(path);
  const bead = useBead(moreActive ? "more" : active);
  const tabCls = (on: boolean) => clsx("ink-toptab relative inline-flex min-h-[40px] shrink-0 items-center rounded-full transition-colors [@media(pointer:coarse)]:min-h-[44px]", on ? "text-fg" : "text-mut hover:text-fg");
  const barCls = (on: boolean) => clsx("ink-tab relative flex min-w-0 flex-1 flex-col items-center justify-center text-[10px] font-semibold leading-none", on && "ink-tab-on");
  // phones: Launch in the very middle, three pages either side
  const bar = [...main.filter((l) => l.href !== "/ink/launch")];
  const go = main.find((l) => l.href === "/ink/launch");
  if (go) bar.splice(Math.ceil((main.length + (more.length ? 1 : 0)) / 2) - 1, 0, go);
  useAhead([...PRIMARY.slice(1), "/ink", "/ink/bundle", ...more.map((l) => l.href)], path);
  const touch = useTouch(path, moreActive ? "more" : active);
  // the lit tab: the open menu, else the one just touched, else the page's own
  const lit = bottom.open ? "more" : touch.want ?? (moreActive ? "more" : active);
  const barAt = lit === "more" ? bar.length : Math.max(0, bar.findIndex((l) => l.href === lit));
  return (
    <div className="contents" data-ink-nav>
      <header className="ink-header">
        <div className="flex h-[58px] items-center gap-2 pl-3 pr-2 sm:gap-3">
          <Link href={INKPAD.home} prefetch={false} aria-label={`${INKPAD.name} home`} className="ink-home-link flex min-w-0 shrink-0 items-center gap-2.5 rounded-full">
            <InkMark size={34} />
            <span className="md:hidden lg:inline"><InkName /></span>
          </Link>
          <nav ref={bead} aria-label={INKPAD.name} className="ink-toptabs relative hidden min-w-0 flex-1 items-center text-[14px] font-semibold md:flex lg:ml-4">
            {main.map((l) => (
              <Link key={l.href} href={l.href} prefetch={false} aria-current={active === l.href ? "page" : undefined} data-tab={active === l.href && !moreActive ? "on" : ""} className={tabCls(active === l.href)}>
                {l.label}
              </Link>
            ))}
            {more.length > 0 && (
              <div ref={top.ref} className="relative shrink-0" data-ink-more>
                <button type="button" aria-haspopup="menu" aria-expanded={top.open} onClick={() => top.setOpen((v) => !v)} data-tab={moreActive ? "on" : ""} className={clsx(tabCls(moreActive || top.open), "gap-1")}>
                  More <CaretDown aria-hidden size={14} className={clsx("transition-transform duration-300", top.open && "rotate-180")} />
                </button>
                {top.open && <MoreMenu items={more} active={active} close={() => top.setOpen(false)} className="left-0 top-[calc(100%+12px)]" />}
              </div>
            )}
          </nav>
          <div className="ml-auto flex shrink-0 items-center md:ml-0" data-ink-wallet><WalletButton /></div>
        </div>
      </header>
      {/* phones: every tab, always on screen, in thumb reach (outside the header: its blur would pin the bar to it) */}
      <nav aria-label="Tabs" className="ink-tabbar fixed z-40 flex items-stretch md:hidden" style={{ "--n": bar.length + (more.length ? 1 : 0), "--at": barAt, ...BAR_ART } as React.CSSProperties} data-mid={lit === "/ink/launch" ? "on" : undefined} data-lit={lit} data-ink-tabbar>
        <span aria-hidden className="ink-bead"><i key={touch.hit.n} data-play={touch.hit.n ? "" : undefined} /></span>
        {bar.map((l) => (
          <Link key={l.href} href={l.href} prefetch={false} aria-current={active === l.href && !moreActive ? "page" : undefined} className={clsx(barCls(lit === l.href), l.href === "/ink/launch" && "ink-tab-go")}
            onPointerDown={() => touch.down(l.href)} onPointerUp={touch.up} onPointerLeave={(e) => { if (e.pointerType === "mouse") touch.off(); }} onPointerCancel={touch.off} onClick={() => touch.go(l.href)}>
            <BarIcon k={l.href} hit={touch.hit.k === l.href ? touch.hit.n : 0} /><span className="ink-tab-name">{l.label}</span>
          </Link>
        ))}
        {more.length > 0 && (
          <div ref={bottom.ref} className="relative flex min-w-0 flex-1" data-ink-more>
            <button type="button" aria-haspopup="menu" aria-expanded={bottom.open} onPointerDown={() => touch.down("more")} onClick={() => bottom.setOpen((v) => !v)} className={barCls(lit === "more")}>
              <BarIcon k="more" hit={touch.hit.k === "more" ? touch.hit.n : 0} /><span className="ink-tab-name">More</span>
            </button>
            {bottom.open && <MoreMenu items={more} active={active} close={() => bottom.setOpen(false)} className="bottom-[calc(100%+14px)] right-0" />}
          </div>
        )}
      </nav>
    </div>
  );
}
