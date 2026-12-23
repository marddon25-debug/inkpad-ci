import type { Metadata } from "next";
import { InkPageHead } from "@/components/inkpad/InkPageHead";
import { InkGate } from "@/components/inkpad/InkGate";
import { InkYours } from "@/components/inkpad/InkDeployer";
import { InkTile, type InkFaceKind } from "@/components/inkpad/InkTile";
import type { SolidName } from "@/lib/inkpad/motion/solid";
import { INKPAD, inkReferralsOn } from "@/lib/inkpad/site";
import { inkBurnerFactory } from "@/lib/inkpad/burn";

export const metadata: Metadata = { title: "Tools" };

type Tool = { href: string; name: string; chips: string[]; group: string; icon: SolidName; face?: InkFaceKind };

/** INK Launcher's tools, each with its own solid icon: every tile opens a page that is live on this
 *  build (a tool whose contract or store is not switched on here is left out, never shown as a dead link). */
export default function InkToolsRoute() {
  const airdropOn = /^0x[0-9a-fA-F]{40}$/.test(String(process.env.NEXT_PUBLIC_INK_AIRDROP ?? "").trim());
  const h = INKPAD.home, make = "Deployer tools", trade = "Trader tools", more = "More";
  const tools: Tool[] = [
    { group: make, icon: "stack", href: `${h}/bundle`, name: "Bundler", chips: ["Up to 300 wallets", "1% on buys and sells"] },
    { group: make, icon: "rocket", face: "lit", href: `${h}/launch`, name: "Launch a token", chips: ["Its own pool", "First buy included", "No launch fee"] },
    ...(airdropOn ? [{ group: make, icon: "plane" as const, face: "pale" as const, href: `${h}/airdrop`, name: "Multisender", chips: ["Up to 500 wallets", "Network fee only"] }] : []),
    ...(inkBurnerFactory() ? [{ group: make, icon: "flame" as const, face: "pale" as const, href: "#yours", name: "Buyback and burn", chips: ["On your token's page", "Network fee only"] }] : []),
    { group: trade, icon: "chart", face: "milk", href: `${h}/terminal`, name: "Terminal", chips: [`Every token on ${INKPAD.chainLabel}`, "Chart", "Trade box"] },
    { group: trade, icon: "bridge", face: "lit", href: `${h}/bridge`, name: "Bridge", chips: [`Into ${INKPAD.chainLabel}`, `Out of ${INKPAD.chainLabel}`] },
    { group: trade, icon: "wallet", href: `${h}/portfolio`, name: "Portfolio", chips: ["Your holdings", "Their value"] },
    { group: trade, icon: "compass", face: "lit", href: h, name: "Discover", chips: ["New", "Top", "Trending"] },
    ...(inkReferralsOn() ? [{ group: more, icon: "links" as const, face: "pale" as const, href: `${h}/referrals`, name: "Referrals", chips: ["Your link", "A share of the fees"] }] : []),
    { group: more, icon: "page", href: `${h}/docs`, name: "Docs and contracts", chips: ["Fees", "Pools", "Addresses"] },
  ];
  const groups = [...new Set(tools.map((t) => t.group))];
  return (
    <InkGate>
      <div className="mx-auto max-w-6xl space-y-9" data-ink-tools>
        <InkPageHead icon="blocks" title="Every tool," accent="one place." />
        {groups.map((g) => (
          <section key={g} className="space-y-4" data-ink-tool-group={g}>
            <h2 className="lq-h3">{g}</h2>
            <div className="lq-desk">
              {tools.filter((t) => t.group === g).map((t) => <InkTile key={t.name} data-ink-tool={t.name} href={t.href} name={t.name} icon={t.icon} face={t.face} chips={t.chips} className="side" />)}
            </div>
            {g === make ? <InkYours /> : null}
          </section>
        ))}
      </div>
    </InkGate>
  );
}
