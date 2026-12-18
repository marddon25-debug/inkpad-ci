"use client";
import Link from "next/link";
import { BRAND } from "@/lib/format";
import { ArcMark } from "@/components/icons";
import { useStarkpadActive } from "@/components/starknet/StarkpadTheme";
import { useOffStarkpad } from "@/components/starknet/useOffStarkpad";
import { StarkpadMark } from "@/components/starknet/CurveChart";
import { UnipadMark, UnipadName } from "@/components/UnipadSite";
import { ElyspadMark, ElyspadName } from "@/components/ElyspadSite";
import { AddElysiumButton } from "@/components/elysium/AddElysiumButton";

const PAD_LINKS = [
  { href: "/create", label: "Launch" },
  { href: "/scan", label: "Scanner" },
  { href: "/portfolio", label: "Portfolio" },
  { href: "/whitepaper", label: "Whitepaper" },
  { href: "/terms", label: "Terms" },
];
// unipad.family: the central site, so its footer leads with the chains and the shared tools.
const UNIPAD_LINKS = [
  { href: "/", label: "Discover" },
  { href: "/create", label: "Launch" },
  { href: "/bridge", label: "Bridge" },
  { href: "/portfolio", label: "Portfolio" },
  { href: "/products", label: "Products" },
  { href: "/whitepaper", label: "Whitepaper" },
  { href: "/terms", label: "Terms" },
];
const STARKPAD_LINKS = [
  { href: "/starknet#launch", label: "Launch" },
  { href: "/starknet#trade", label: "Trade" },
  { href: "/starknet#bridge", label: "Bridge" },
  { href: "/starknet#portfolio", label: "Portfolio" },
  // STARKPad's own (starkpad.fun sends UniPad's /terms back home).
  { href: "/starknet/docs", label: "Docs" },
  { href: "/starknet/whitepaper", label: "Whitepaper" },
  { href: "/starknet/terms", label: "Terms" },
];

/** On /starknet already: switch the tab through the hash (the router only rewrites the URL for a
 *  same-page #link, so the page never heard it and the footer's tab links did nothing). */
const sameTab = (href: string) => (e: React.MouseEvent) => {
  const [p, frag] = href.split("#");
  if (frag === undefined || e.metaKey || e.ctrlKey || e.shiftKey || window.location.pathname.replace(/\/$/, "").slice(-p.length) !== p) return;
  e.preventDefault();
  if (window.location.hash.slice(1) === frag) window.dispatchEvent(new HashChangeEvent("hashchange"));
  else window.location.hash = frag;
};

/** Site footer: UniPad's (UniPad's on unipad.family), or STARKPad's own mark and links while a
 *  STARKPad page is open. UniPad's and UniPad's are both in the HTML and CSS shows the host's one
 *  (html[data-site]), so there is no flash of the other brand before hydration. */
export function SiteFooter() {
  const stark = useStarkpadActive();
  // (STARKPad links on another host redirect to starkpad.fun: not prefetched, see components/starknet/useOffStarkpad.ts)
  const noPrefetch = useOffStarkpad() && stark ? false : undefined;
  const name = stark ? "STARKPad" : BRAND;
  return (
    <footer className="mx-auto max-w-7xl px-4 pb-8 pt-14 text-xs text-mut">
      <div className="footer-shell flex flex-col gap-6 rounded-[22px] p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
        <div>
          {stark ? (
            <Link href="/starknet" prefetch={noPrefetch} className="inline-flex items-center gap-2.5 text-white">
              <StarkpadMark size={36} />
              <span>
                <span className="block font-display text-base font-semibold">{name}</span>
                <span className="block text-[10px] text-white/35">Launch. Trade. Bridge on Starknet.</span>
              </span>
            </Link>
          ) : (<>
            <Link href="/" className="inline-flex items-center gap-2.5 text-white">
              <span className="only-pad brand-mark grid h-9 w-9 place-items-center"><ArcMark size={19} /></span>
              <span className="only-unipad not-elyspad grid h-9 w-9 place-items-center"><UnipadMark size={34} /></span>
              <span className="only-elyspad grid h-9 w-9 place-items-center"><ElyspadMark size={32} /></span>
              <span>
                <span className="only-pad block font-display text-base font-semibold">{name}</span>
                <UnipadName className="only-unipad not-elyspad block font-display text-base font-semibold" />
                <ElyspadName className="only-elyspad block font-display text-base font-semibold" />
                <span className="only-pad block text-[10px] text-white/35">Launch. Seed. Prove.</span>
                <span className="only-unipad not-elyspad block text-[10px] text-white/60">Launch on Arc. Bridge anywhere.</span>
                <span className="only-elyspad block text-[10px] text-white/60">Launch on Elysium. Trade with HYPE.</span>
              </span>
            </Link>
            {/* ElysPad: set the wallet up for Elysium before the first transaction (outside the brand link) */}
            <div className="only-elyspad mt-3"><AddElysiumButton /></div>
          </>)}
        </div>
        {stark ? (
          <div className="flex flex-wrap gap-x-5 gap-y-3">
            {STARKPAD_LINKS.map((l) => <Link key={l.href} href={l.href} prefetch={noPrefetch} onClick={sameTab(l.href)} className="footer-link">{l.label}</Link>)}
          </div>
        ) : (
          <>
            <div className="only-pad flex flex-wrap gap-x-5 gap-y-3">
              {PAD_LINKS.map((l) => <Link key={l.href} href={l.href} className="footer-link">{l.label}</Link>)}
            </div>
            <div className="only-unipad flex flex-wrap gap-x-5 gap-y-3">
              {UNIPAD_LINKS.map((l) => <Link key={l.href} href={l.href} className="footer-link">{l.label}</Link>)}
            </div>
          </>
        )}
      </div>
      {/* (STARKPad's navy floor needs the brighter shade: /25 read 2.1:1) */}
      <div className={`px-2 py-4 text-[10px] ${stark ? "text-white/55" : "text-white/55"}`}>
        {stark ? <span>© {new Date().getFullYear()} {name}</span> : (
          <>
            <span className="only-pad">© {new Date().getFullYear()} {name}</span>
            <span className="only-unipad">© {new Date().getFullYear()} UniPad</span>
          </>
        )}
      </div>
    </footer>
  );
}
