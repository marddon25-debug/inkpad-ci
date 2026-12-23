import Link from "next/link";
import { INKPAD, INKPAD_LINKS } from "@/lib/inkpad/site";
import { InkBars, InkMark, InkName } from "./InkBrand";

// the same pages as the header, by what they are for (a page whose feature is off in this build is in neither)
const AIRDROP_ON = /^0x[0-9a-fA-F]{40}$/.test(String(process.env.NEXT_PUBLIC_INK_AIRDROP ?? "").trim());
const ON = [...INKPAD_LINKS, { href: "/ink/bundle", label: "Bundler" }, ...(AIRDROP_ON ? [{ href: "/ink/airdrop", label: "Multisender" }] : [])];
const GROUPS = [
  { name: "Trade", hrefs: ["/ink", "/ink/terminal", "/ink/bridge", "/ink/portfolio"] },
  { name: "Deployer tools", hrefs: ["/ink/bundle", "/ink/launch", "/ink/airdrop"] },
  { name: "More", hrefs: ["/ink/tools", "/ink/docs", "/ink/referrals"] },
].map((g) => ({ name: g.name, links: g.hrefs.flatMap((h) => ON.filter((l) => l.href === h)) }));

/** INK Launcher's own footer: the name, its pages, its X account, and the one honest line about risk. */
export function InkFooter() {
  return (
    <footer className="mx-auto mt-14 max-w-[1312px] px-2 pb-2 sm:mt-20 sm:px-4 sm:pb-4" data-ink-footer>
      <div className="lq-foot">
        <InkBars className="lq-foot-mark" size={300} />
        <div className="lq-foot-in">
          <Link href="/ink" prefetch={false} className="lq-foot-name"><InkMark size={44} /><InkName /></Link>
          <nav aria-label="Footer" className="lq-foot-nav">
            {GROUPS.map((g) => (
              <div key={g.name}>
                <h2>{g.name}</h2>
                {g.links.map((l) => <Link key={l.href} href={l.href} prefetch={false}>{l.label}</Link>)}
                {g.name === "More" ? <a href={INKPAD.x} target="_blank" rel="noopener noreferrer">X</a> : null}
              </div>
            ))}
          </nav>
        </div>
        <p>Tokens launched here are created by their own creators, not by {INKPAD.name}. Trading them can lose all of what you put in. Nothing on this site is financial advice.</p>
      </div>
    </footer>
  );
}
