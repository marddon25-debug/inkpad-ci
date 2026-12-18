"use client";
// STARKPad's bottom bar on a phone (owner 2026-12-12, phone-first Discover): fixed under 768 px on /starknet, with
// Launch as the raised centre button. Owner 2026-12-12: the main bar is for everyone, so Discover, Swap, Launch and
// Bridge (tabs of this page) plus Earn (the rewards page: tier, holder rewards, referrals). Bundle lives in Tools only. Clear of the iPhone home indicator (safe-area inset); the page's last line stays above
// it (globals.css: body:has(#sp-phonenav) gets the bar's height as bottom padding).
import Link from "next/link";
import clsx from "clsx";
import { ArrowUpDown, Coins, Globe, Layers, Rocket } from "@/components/icons";

type NavTab = "board" | "trade" | "launch" | "bridge";
const ITEM = "flex h-[60px] min-w-0 flex-1 flex-col items-center justify-center gap-1 text-[11px] font-semibold leading-none";

export function PhoneNav({ tab, go }: { tab: string; go: (t: NavTab) => void }) {
  const on = (t: NavTab) => tab === t;
  const btn = (t: NavTab, label: string, icon: React.ReactNode) => (
    <button type="button" onClick={() => go(t)} aria-current={on(t) ? "page" : undefined} className={clsx(ITEM, on(t) ? "text-[#EC796B]" : "text-fg/70")} data-phone-nav={t}>
      <span aria-hidden>{icon}</span>{label}
    </button>
  );
  return (
    <nav id="sp-phonenav" aria-label="STARKPad sections" className="fixed inset-x-0 bottom-0 z-40 border-t border-white/[0.08] bg-[#070727]/95 pb-[env(safe-area-inset-bottom)] backdrop-blur-md md:hidden" data-phone-nav-bar>
      <div className="mx-auto flex max-w-lg items-stretch px-1">
        {btn("board", "Discover", <Layers size={20} />)}
        {btn("trade", "Swap", <ArrowUpDown size={20} />)}
        <button type="button" onClick={() => go("launch")} aria-current={on("launch") ? "page" : undefined} className={clsx(ITEM, on("launch") ? "text-[#EC796B]" : "text-fg/85")} data-phone-nav="launch">
          <span aria-hidden className="-mt-6 grid h-12 w-12 place-items-center rounded-full bg-[#EC796B] text-[#1a0b08] shadow-[0_8px_22px_-8px_rgba(236,121,107,.9)] ring-4 ring-[#070727]"><Rocket size={22} /></span>
          Launch
        </button>
        {btn("bridge", "Bridge", <Globe size={20} />)}
        <Link href="/starknet/rewards" prefetch={false} className={clsx(ITEM, "text-fg/70")} data-phone-nav="earn"><span aria-hidden><Coins size={20} /></span>Earn</Link>
      </div>
    </nav>
  );
}
