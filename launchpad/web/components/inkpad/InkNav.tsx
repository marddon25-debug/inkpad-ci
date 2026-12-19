"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import clsx from "clsx";
import { WalletButton } from "@/components/wallet/WalletButton";
import { INKPAD, INKPAD_LINKS, inkActiveTab } from "@/lib/inkpad/site";
import { InkMark, InkName } from "./InkBrand";

/** INK Launcher's own header: its mark and name, its tabs, the wallet. Nothing of any other
 *  site's navigation: these pages live outside the shared site layout. */
const PRIMARY = ["/ink", "/ink/terminal", "/ink/launch", "/ink/bridge", "/ink/portfolio"];

export function InkNav() {
  const path = usePathname();
  const tab = inkActiveTab(path);
  const onBundle = /^\/ink\/bundle(\/|$)/.test(String(path ?? "").split(/[?#]/)[0]);
  const active = onBundle ? "/ink/bundle" : tab;
  // STARKPad's layout: the trading tabs in the bar, the Bundler beside them, the rest under More
  const byHref = new Map(INKPAD_LINKS.map((l) => [l.href, l]));
  const main = [...PRIMARY.slice(0, 3).map((h) => byHref.get(h)), { href: "/ink/bundle", label: "Bundler" }, ...PRIMARY.slice(3).map((h) => byHref.get(h))]
    .filter((l): l is { href: string; label: string } => !!l);
  const airdropOn = /^0x[0-9a-fA-F]{40}$/.test(String(process.env.NEXT_PUBLIC_INK_AIRDROP ?? "").trim());
  const more = [
    ...INKPAD_LINKS.filter((l) => !PRIMARY.includes(l.href) && l.href !== "/ink/docs"),
    ...(airdropOn ? [{ href: "/ink/airdrop", label: "Multisender" }] : []),
    ...INKPAD_LINKS.filter((l) => l.href === "/ink/docs"),
  ];
  const moreActive = !onBundle && !main.some((l) => l.href === active) || /^\/ink\/airdrop(\/|$)/.test(String(path ?? ""));
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => { setOpen(false); }, [path]);
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => { if (!boxRef.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("pointerdown", away); document.removeEventListener("keydown", esc); };
  }, [open]);
  const tabCls = (on: boolean) => clsx("inline-flex min-h-[36px] shrink-0 items-center rounded-lg px-2.5 transition-colors sm:px-3 [@media(pointer:coarse)]:min-h-[40px] sm:[@media(pointer:coarse)]:min-h-[44px]",
    on ? "bg-white/[0.09] text-fg" : "text-mut hover:bg-white/[0.05] hover:text-fg");
  return (
    <header className="ink-header" data-ink-nav>
      {/* Phones: the tabs get their own row under the name and the wallet, and wrap, so every tab is on screen without
          scrolling. Wider screens: one row. */}
      <div className="flex min-h-14 flex-wrap items-center gap-x-2 px-2.5 sm:h-14 sm:flex-nowrap sm:gap-3 sm:px-3.5">
        <Link href={INKPAD.home} prefetch={false} aria-label={`${INKPAD.name} home`} className="flex min-w-0 shrink-0 items-center gap-2.5 rounded-lg">
          <InkMark size={30} />
          <InkName />
        </Link>
        <nav aria-label={INKPAD.name} className="order-3 flex w-full min-w-0 flex-wrap items-center gap-x-0.5 gap-y-1 pb-2 text-[13px] font-semibold [scrollbar-width:none] sm:order-none sm:ml-4 sm:w-auto sm:flex-1 sm:pb-0 lg:flex-nowrap [&::-webkit-scrollbar]:hidden">
          {main.map((l) => (
            <Link key={l.href} href={l.href} prefetch={false} aria-current={active === l.href ? "page" : undefined} className={tabCls(active === l.href)}>
              {l.label}
            </Link>
          ))}
          {more.length > 0 && (
            <div ref={boxRef} className="relative shrink-0" data-ink-more>
              <button type="button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)} className={clsx(tabCls(moreActive || open), "gap-1")}>
                More <span aria-hidden className={clsx("text-[10px] transition-transform", open && "rotate-180")}>&#9662;</span>
              </button>
              {open && (
                <div role="menu" style={{ background: "#16121f" }} className="absolute right-0 top-[calc(100%+6px)] z-50 min-w-[180px] rounded-xl border border-white/10 p-1.5 shadow-2xl shadow-black/60 sm:left-0 sm:right-auto" data-ink-more-menu>
                  {more.map((l) => (
                    <Link key={l.href} role="menuitem" href={l.href} prefetch={false} onClick={() => setOpen(false)}
                      className={clsx("flex min-h-[40px] items-center rounded-lg px-3 text-[13px]", active === l.href ? "bg-white/[0.09] text-fg" : "text-mut hover:bg-white/[0.06] hover:text-fg")}>
                      {l.label}
                    </Link>
                  ))}
                </div>
              )}
            </div>
          )}
        </nav>
        <div className="ml-auto flex h-14 shrink-0 items-center sm:ml-0 sm:h-auto"><WalletButton /></div>
      </div>
    </header>
  );
}
