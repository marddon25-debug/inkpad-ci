"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import clsx from "clsx";
import { WalletButton } from "@/components/wallet/WalletButton";
import { INKPAD, INKPAD_LINKS, inkActiveTab } from "@/lib/inkpad/site";
import { InkMark, InkName } from "./InkBrand";

/** INK Launcher's own header: its mark and name, its tabs, the wallet. Nothing of any other
 *  site's navigation: these pages live outside the shared site layout. */
export function InkNav() {
  const active = inkActiveTab(usePathname());
  return (
    <header className="ink-header" data-ink-nav>
      {/* Phones: the tabs get their own row under the name and the wallet, and wrap, so every tab is on screen without
          scrolling. Wider screens: one row. */}
      <div className="flex min-h-14 flex-wrap items-center gap-x-2 px-2.5 sm:h-14 sm:flex-nowrap sm:gap-3 sm:px-3.5">
        <Link href={INKPAD.home} prefetch={false} aria-label={`${INKPAD.name} home`} className="flex min-w-0 shrink-0 items-center gap-2.5 rounded-lg">
          <InkMark size={30} />
          <InkName />
        </Link>
        <nav aria-label={INKPAD.name} className="order-3 flex w-full min-w-0 flex-wrap items-center gap-x-0.5 gap-y-1 pb-2 text-[13px] font-semibold [scrollbar-width:none] sm:order-none sm:ml-4 sm:w-auto sm:flex-1 sm:flex-nowrap sm:overflow-x-auto sm:pb-0 [&::-webkit-scrollbar]:hidden">
          {INKPAD_LINKS.map((l) => (
            <Link key={l.href} href={l.href} prefetch={false} aria-current={active === l.href ? "page" : undefined}
              className={clsx("inline-flex min-h-[36px] shrink-0 items-center rounded-lg px-2.5 transition-colors sm:px-3 [@media(pointer:coarse)]:min-h-[40px] sm:[@media(pointer:coarse)]:min-h-[44px]",
                active === l.href ? "bg-white/[0.09] text-fg" : "text-mut hover:bg-white/[0.05] hover:text-fg")}>
              {l.label}
            </Link>
          ))}
        </nav>
        <div className="ml-auto flex h-14 shrink-0 items-center sm:ml-0 sm:h-auto"><WalletButton /></div>
      </div>
    </header>
  );
}
