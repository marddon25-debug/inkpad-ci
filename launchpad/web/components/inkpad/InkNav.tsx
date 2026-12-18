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
    <header className="ink-header sticky top-0 z-40 border-b border-white/[0.07]" data-ink-nav>
      <div className="mx-auto flex h-14 max-w-7xl items-center gap-3 px-3 sm:px-4">
        <Link href={INKPAD.home} prefetch={false} aria-label={`${INKPAD.name} home`} className="flex min-w-0 shrink-0 items-center gap-2.5 rounded-lg">
          <InkMark size={30} />
          <InkName />
        </Link>
        <nav aria-label={INKPAD.name} className="ml-1 flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto text-[13px] font-semibold [scrollbar-width:none] sm:ml-4 [&::-webkit-scrollbar]:hidden">
          {INKPAD_LINKS.map((l) => (
            <Link key={l.href} href={l.href} prefetch={false} aria-current={active === l.href ? "page" : undefined}
              className={clsx("inline-flex min-h-[36px] shrink-0 items-center rounded-lg px-3 transition-colors [@media(pointer:coarse)]:min-h-[44px]",
                active === l.href ? "bg-white/[0.09] text-fg" : "text-mut hover:bg-white/[0.05] hover:text-fg")}>
              {l.label}
            </Link>
          ))}
        </nav>
        <div className="flex shrink-0 items-center"><WalletButton /></div>
      </div>
    </header>
  );
}
