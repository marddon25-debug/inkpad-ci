"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import clsx from "clsx";
import { WalletButton } from "@/components/wallet/WalletButton";
import { INKPAD, INKPAD_LINKS, inkActiveTab } from "@/lib/inkpad/site";
import { InkMark, InkName } from "./InkBrand";

/** INK Launcher's own header: its mark and name, its tabs, the wallet. Nothing of any other site's navigation: these
 *  pages live outside the shared site layout. Phones: the name and the wallet on one row at the top, and every tab in a
 *  bar at the bottom of the screen, where the thumb is. Wider screens: one row, everything in it. */
const PRIMARY = ["/ink", "/ink/terminal", "/ink/launch", "/ink/bridge", "/ink/portfolio"];

type Item = { href: string; label: string };

/** The bottom bar's marks: one 22 px line drawing per tab, all from the same pen. */
const ICON: Record<string, React.ReactNode> = {
  "/ink": <><rect x="3.5" y="3.5" width="7" height="7" rx="2" /><rect x="13.5" y="3.5" width="7" height="7" rx="2" /><rect x="3.5" y="13.5" width="7" height="7" rx="2" /><rect x="13.5" y="13.5" width="7" height="7" rx="2" /></>,
  "/ink/terminal": <><path d="M7 4v3M7 15v5M17 4v5M17 17v3" /><rect x="4.75" y="7" width="4.5" height="8" rx="1.4" /><rect x="14.75" y="9" width="4.5" height="8" rx="1.4" /></>,
  "/ink/launch": <><path d="M12 5v14M5 12h14" /></>,
  "/ink/bundle": <><path d="m12 3.5 8.5 4.5L12 12.5 3.5 8 12 3.5Z" /><path d="m3.5 12.2 8.5 4.5 8.5-4.5M3.5 16.2l8.5 4.3 8.5-4.3" /></>,
  "/ink/bridge": <><path d="M4 8.5h15M15.5 5l3.5 3.5-3.5 3.5M20 15.5H5M8.5 12 5 15.5 8.5 19" /></>,
  "/ink/portfolio": <><path d="M4 8a2.5 2.5 0 0 1 2.5-2.5H18V9" /><rect x="4" y="8.5" width="16.5" height="11" rx="2.5" /><path d="M16.4 14h.2" strokeWidth="2.6" /></>,
  more: <><path d="M5.5 12h.01M12 12h.01M18.5 12h.01" strokeWidth="2.8" /></>,
};
const TabIcon = ({ k }: { k: string }) => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{ICON[k]}</svg>
);

/** "More" and its menu: closes on a tap outside, on Escape and when the page changes. */
function useMenu(path: string | null) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { setOpen(false); }, [path]);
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

/** The bead of ink behind the tabs: it rests under the open page's tab and runs to the one the pointer is on. Where it
 *  has not been measured yet the open tab keeps its own background (inkpad.css). */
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
    const rest = () => { to(el.querySelector('[data-tab="on"]')); el.dataset.bead = "on"; };
    const over = (e: Event) => { const a = (e.target as Element).closest("[data-tab]"); if (a) to(a); };
    rest();
    const ro = new ResizeObserver(rest); // (also when the face arrives and the words change width)
    ro.observe(el);
    for (const a of el.querySelectorAll("[data-tab]")) ro.observe(a);
    el.addEventListener("pointerover", over);
    el.addEventListener("pointerleave", rest);
    return () => { ro.disconnect(); el.removeEventListener("pointerover", over); el.removeEventListener("pointerleave", rest); };
  }, [active]);
  return bar;
}

function MoreMenu({ items, active, close, className }: { items: Item[]; active: string; close: () => void; className: string }) {
  return (
    <div role="menu" className={clsx("ink-menu absolute z-50 min-w-[190px] rounded-[22px] p-2", className)} data-ink-more-menu>
      {items.map((l) => (
        <Link key={l.href} role="menuitem" href={l.href} prefetch={false} onClick={close}
          className={clsx("flex min-h-[44px] items-center rounded-full px-4 text-[14px] font-semibold", active === l.href ? "bg-white/[0.09] text-fg" : "text-mut hover:bg-acc2/40 hover:text-fg")}>
          {l.label}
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
  const tabCls = (on: boolean) => clsx("ink-toptab relative inline-flex min-h-[40px] shrink-0 items-center rounded-full px-3 transition-colors lg:px-[15px] [@media(pointer:coarse)]:min-h-[44px]", on ? "text-fg" : "text-mut hover:text-fg");
  const barCls = (on: boolean) => clsx("ink-tab relative flex min-w-0 flex-1 flex-col items-center justify-center gap-[3px] text-[10px] font-semibold leading-none", on ? "ink-tab-on" : "text-mut");
  const barAt = moreActive ? main.length : Math.max(0, main.findIndex((l) => l.href === active));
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
                  More <span aria-hidden className={clsx("text-[10px] transition-transform", top.open && "rotate-180")}>&#9662;</span>
                </button>
                {top.open && <MoreMenu items={more} active={active} close={() => top.setOpen(false)} className="left-0 top-[calc(100%+12px)]" />}
              </div>
            )}
          </nav>
          <div className="ml-auto flex shrink-0 items-center md:ml-0" data-ink-wallet><WalletButton /></div>
        </div>
      </header>
      {/* phones: every tab, always on screen, in thumb reach (outside the header: its blur would pin the bar to it) */}
      <nav aria-label="Tabs" className="ink-tabbar fixed inset-x-0 bottom-0 z-40 flex items-stretch md:hidden" style={{ "--n": main.length + (more.length ? 1 : 0), "--at": barAt } as React.CSSProperties} data-ink-tabbar>
        {main.map((l) => (
          <Link key={l.href} href={l.href} prefetch={false} aria-current={active === l.href && !moreActive ? "page" : undefined} className={barCls(active === l.href && !moreActive)}>
            <span className="grid h-7 w-10 place-items-center"><TabIcon k={l.href} /></span>{l.label}
          </Link>
        ))}
        {more.length > 0 && (
          <div ref={bottom.ref} className="relative flex min-w-0 flex-1" data-ink-more>
            <button type="button" aria-haspopup="menu" aria-expanded={bottom.open} onClick={() => bottom.setOpen((v) => !v)} className={barCls(moreActive || bottom.open)}>
              <span className="grid h-7 w-10 place-items-center"><TabIcon k="more" /></span>More
            </button>
            {bottom.open && <MoreMenu items={more} active={active} close={() => bottom.setOpen(false)} className="bottom-[calc(100%+8px)] right-1" />}
          </div>
        )}
      </nav>
    </div>
  );
}
