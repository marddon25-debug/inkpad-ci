import type { Metadata } from "next";
import { InkPageHead } from "@/components/inkpad/InkPageHead";
import Link from "next/link";
import { InkGate } from "@/components/inkpad/InkGate";
import { INKPAD, inkReferralsOn } from "@/lib/inkpad/site";
import { inkBurnerFactory } from "@/lib/inkpad/burn";

export const metadata: Metadata = { title: "Tools" };

type Tool = { href: string; name: string; what: string; cost: string; group: string };

/** INK Launcher's tools, grouped like a desk: every row opens a page that is live on this build (a tool whose contract
 *  or store is not switched on here is left out, never shown as a dead link). */
export default function InkToolsRoute() {
  const airdropOn = /^0x[0-9a-fA-F]{40}$/.test(String(process.env.NEXT_PUBLIC_INK_AIRDROP ?? "").trim());
  const h = INKPAD.home;
  const tools: Tool[] = [
    { group: "Trading", href: `${h}/terminal`, name: "Terminal", what: "Every token, its chart, trades and holders, with the trade box beside them", cost: "Fees shown before you sign" },
    { group: "Trading", href: `${h}/bundle`, name: "Bundler", what: "Buy and sell one token from many wallets, each wallet its own trader", cost: "1% on buys and sells" },
    { group: "Trading", href: h, name: "Discover", what: "New, top and trending launches by 24h volume", cost: "Free" },
    { group: "Wallets and sending", href: `${h}/bridge`, name: "Bridge", what: `Move ETH into or out of ${INKPAD.chainLabel}`, cost: "Fees shown before you sign" },
    ...(airdropOn ? [{ group: "Wallets and sending", href: `${h}/airdrop`, name: "Multisender", what: "Send a token to many wallets at once", cost: "Network fee only" }] : []),
    { group: "Wallets and sending", href: `${h}/portfolio`, name: "Portfolio", what: "Your holdings and their value", cost: "Free" },
    { group: "Creators and help", href: `${h}/launch`, name: "Launch a token", what: "Create a token with its pool in one transaction, first buy included", cost: "No launch fee" },
    ...(inkBurnerFactory() ? [{ group: "Creators and help", href: h, name: "Buyback and burn", what: "On your token's page: set the split and run a buyback that burns what it buys", cost: "Network fee only" }] : []),
    ...(inkReferralsOn() ? [{ group: "Creators and help", href: `${h}/referrals`, name: "Referrals", what: "Share your link and earn a share of the fees your traders pay", cost: "Free" }] : []),
    { group: "Creators and help", href: `${h}/docs`, name: "Docs and contracts", what: "How launches, fees and pools work, and every contract address", cost: "Free" },
  ];
  const groups = [...new Set(tools.map((t) => t.group))];
  return (
    <InkGate>
      <div className="mx-auto max-w-5xl space-y-6" data-ink-tools>
        <InkPageHead kicker="Tools" title="Every tool," accent="one place." />
        {groups.map((g) => (
          <section key={g} className="space-y-2.5" data-ink-tool-group={g}>
            <h2 className="ink-kicker">{g}</h2>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {tools.filter((t) => t.group === g).map((t) => (
                <Link key={t.name} href={t.href} prefetch={false} className="ink-card ink-bento group flex min-h-[124px] flex-col rounded-[20px] p-5" data-ink-tool={t.name}>
                  <span className="font-display text-[17px] font-bold tracking-tight text-fg">{t.name}</span>
                  <span className="mt-1 flex-1 text-[12.5px] leading-snug text-mut">{t.what}</span>
                  <span className="mt-3 flex items-center justify-between gap-2"><span className="ink-chip whitespace-nowrap rounded-full px-2.5 py-0.5 text-[11px]">{t.cost}</span><span className="shrink-0 text-[12.5px] font-semibold text-acc group-hover:text-fg">Open</span></span>
                </Link>
              ))}
            </div>
          </section>
        ))}
      </div>
    </InkGate>
  );
}
