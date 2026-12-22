"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import clsx from "clsx";
import { WalletButton } from "@/components/wallet/WalletButton";
import { INKPAD, INKPAD_LINKS, inkActiveTab } from "@/lib/inkpad/site";
import type { SolidName } from "@/lib/inkpad/motion/solid";
import { InkMark, InkName } from "./InkBrand";
import { InkIcon } from "./InkStage";

/** INK Launcher's own header: its mark and name, its tabs, the wallet. Nothing of any other site's navigation: these
 *  pages live outside the shared site layout. Phones: the name and the wallet on one row at the top, and every tab in a
 *  bar at the bottom of the screen, where the thumb is. Wider screens: one row, everything in it. */
const PRIMARY = ["/ink", "/ink/terminal", "/ink/launch", "/ink/bridge", "/ink/portfolio"];

type Item = { href: string; label: string };

/** The bottom bar's own set of marks, two tones each: what the page is about in full, the rest of it lighter. */
const soft = { opacity: 0.42 } as const;
const line = { fill: "none", stroke: "currentColor", strokeLinecap: "round", strokeLinejoin: "round" } as const;
const ICON: Record<string, React.ReactNode> = {
  "/ink": <><circle cx="12" cy="12" r="9.6" style={soft} /><path d="M17 7 13.9 13.9 7 17l3.1-6.9L17 7Z" stroke="currentColor" strokeWidth="1" strokeLinejoin="round" /></>,
  "/ink/terminal": <><g style={soft}><rect x="4.2" y="6.4" width="1.6" height="14" rx=".8" /><rect x="2.6" y="9.4" width="4.8" height="7.6" rx="1.7" /><rect x="18.2" y="5" width="1.6" height="13.4" rx=".8" /><rect x="16.6" y="7.6" width="4.8" height="6.6" rx="1.7" /></g><rect x="11.2" y="2.4" width="1.6" height="18" rx=".8" /><rect x="9.6" y="5.6" width="4.8" height="10.4" rx="1.7" /></>,
  "/ink/launch": <g transform="rotate(40 12 12)"><path style={soft} d="M6.9 11.6 3.9 14.8a1.4 1.4 0 0 0-.4 1v3.4l4.2-2.1ZM17.1 11.6l3 3.2c.3.3.4.6.4 1v3.4l-4.2-2.1ZM9.7 18.8h4.6L12 23.2Z" /><path fillRule="evenodd" d="M12 .9c3.7 2.5 5.4 5.8 5.4 9.9 0 2.3-.5 4.5-1.4 6.6H8c-.9-2.1-1.4-4.3-1.4-6.6C6.6 6.7 8.3 3.4 12 .9Zm0 7a2.2 2.2 0 1 0 0 4.4 2.2 2.2 0 0 0 0-4.4Z" /></g>,
  "/ink/bundle": <><path {...line} style={soft} strokeWidth="2.3" d="m3.4 12.3 8.6 4.4 8.6-4.4M3.4 16.9l8.6 4.4 8.6-4.4" /><path d="M12 2.7 20.6 7.2 12 11.7 3.4 7.2 12 2.7Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" /></>,
  "/ink/bridge": <><path {...line} style={soft} strokeWidth="1.8" d="M2 13.3C4.6 12.4 6.3 9.6 7 5.8c.9 3.9 2.7 5.9 5 5.9s4.1-2 5-5.9c.7 3.8 2.4 6.6 5 7.5M12 12v4M9.6 11.4V16M14.4 11.4V16" /><path {...line} strokeWidth="2.2" d="M2 16.5h20M7 5v15.5M17 5v15.5" /></>,
  "/ink/portfolio": <><rect x="2.6" y="6.8" width="18.8" height="14" rx="3.8" style={soft} /><path d="M5.2 6.8 15.7 3a2 2 0 0 1 2.7 1.9v1.9Z" /><rect x="14" y="11.3" width="8" height="5" rx="2.5" /></>,
  more: <><rect x="3.4" y="3.4" width="7.4" height="7.4" rx="2.5" /><rect x="13.2" y="3.4" width="7.4" height="7.4" rx="2.5" style={soft} /><rect x="3.4" y="13.2" width="7.4" height="7.4" rx="2.5" style={soft} /><rect x="13.2" y="13.2" width="7.4" height="7.4" rx="2.5" /></>,
};
const TabIcon = ({ k, size = 23 }: { k: string; size?: number }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden>{ICON[k]}</svg>;

/** The solid icon beside each entry of the More menu. */
const MORE_ICON: Record<string, SolidName> = { "/ink/tools": "blocks", "/ink/airdrop": "plane", "/ink/referrals": "links", "/ink/docs": "page" };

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
    rest();
    const ro = new ResizeObserver(rest); // (also when the face arrives and the words change width)
    ro.observe(el);
    for (const a of el.querySelectorAll("[data-tab]")) ro.observe(a);
    el.addEventListener("pointerover", over);
    el.addEventListener("pointerleave", rest);
    return () => { cancelAnimationFrame(frame); ro.disconnect(); el.removeEventListener("pointerover", over); el.removeEventListener("pointerleave", rest); };
  }, [active]);
  return bar;
}

function MoreMenu({ items, active, close, className }: { items: Item[]; active: string; close: () => void; className: string }) {
  return (
    <div role="menu" className={clsx("ink-menu absolute z-50 min-w-[226px] rounded-[26px] p-2", className)} data-ink-more-menu>
      {items.map((l) => (
        <Link key={l.href} role="menuitem" href={l.href} prefetch={false} onClick={close}
          className={clsx("flex min-h-[56px] items-center gap-3 rounded-[20px] py-1 pl-2 pr-5 text-[15px] font-bold text-fg transition-colors", active === l.href ? "bg-white/[0.18]" : "hover:bg-white/[0.12]")}>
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
  const barCls = (on: boolean) => clsx("ink-tab relative flex min-w-0 flex-1 flex-col items-center justify-center gap-[3px] text-[10px] font-semibold leading-none", on ? "ink-tab-on" : "text-mut");
  // phones: Launch in the very middle, three pages either side
  const bar = [...main.filter((l) => l.href !== "/ink/launch")];
  const go = main.find((l) => l.href === "/ink/launch");
  if (go) bar.splice(Math.ceil((main.length + (more.length ? 1 : 0)) / 2) - 1, 0, go);
  const barAt = moreActive ? bar.length : Math.max(0, bar.findIndex((l) => l.href === active));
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
      <nav aria-label="Tabs" className="ink-tabbar fixed z-40 flex items-stretch md:hidden" style={{ "--n": bar.length + (more.length ? 1 : 0), "--at": barAt } as React.CSSProperties} data-mid={bar[barAt]?.href === "/ink/launch" ? "on" : undefined} data-ink-tabbar>
        {bar.map((l) => (
          <Link key={l.href} href={l.href} prefetch={false} aria-current={active === l.href && !moreActive ? "page" : undefined} className={clsx(barCls(active === l.href && !moreActive), l.href === "/ink/launch" && "ink-tab-go")}>
            <span className="grid h-7 w-10 place-items-center"><TabIcon k={l.href} size={l.href === "/ink/launch" ? 27 : 23} /></span>{l.label}
          </Link>
        ))}
        {more.length > 0 && (
          <div ref={bottom.ref} className="relative flex min-w-0 flex-1" data-ink-more>
            <button type="button" aria-haspopup="menu" aria-expanded={bottom.open} onClick={() => bottom.setOpen((v) => !v)} className={barCls(moreActive || bottom.open)}>
              <span className="grid h-7 w-10 place-items-center"><TabIcon k="more" /></span>More
            </button>
            {bottom.open && <MoreMenu items={more} active={active} close={() => bottom.setOpen(false)} className="bottom-[calc(100%+12px)] right-0" />}
          </div>
        )}
      </nav>
    </div>
  );
}
