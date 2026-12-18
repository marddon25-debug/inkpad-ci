import Link from "next/link";
import { ZKPAD, ZKPAD_LINKS } from "@/lib/zkpad/site";
import { ZkMark, ZkName } from "./ZkBrand";

/** ZKPad's own footer: the name, where it comes from, its pages, and the one honest line about risk. */
export function ZkFooter() {
  return (
    <footer className="mt-10 border-t border-white/[0.07]" data-zk-footer>
      <div className="mx-auto flex max-w-7xl flex-col gap-5 px-3 py-8 sm:flex-row sm:items-start sm:justify-between sm:px-4">
        <div className="max-w-md space-y-2.5">
          <div className="flex items-center gap-2.5"><ZkMark size={26} /><ZkName lineage={false} /></div>
          <p className="text-[13px] leading-relaxed text-mut">
            The {ZKPAD.chainLabel} launchpad from the team behind{" "}
            <a href={ZKPAD.starkpadUrl} target="_blank" rel="noopener noreferrer" className="font-semibold text-acc hover:underline">STARKPad</a>.
            Every price, fee and balance on these pages is read from the chain.
          </p>
        </div>
        <nav aria-label="Footer" className="flex flex-wrap gap-x-5 gap-y-2 text-[13px] font-semibold">
          {ZKPAD_LINKS.map((l) => <Link key={l.href} href={l.href} prefetch={false} className="tap text-mut hover:text-fg">{l.label}</Link>)}
        </nav>
      </div>
      <p className="mx-auto max-w-7xl px-3 pb-8 text-[11.5px] leading-relaxed text-mut/80 sm:px-4">
        Tokens launched here are created by their own creators, not by {ZKPAD.name}. Trading them can lose all of what you put in. Nothing on this site is financial advice.
      </p>
    </footer>
  );
}
