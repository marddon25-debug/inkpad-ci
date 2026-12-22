import Link from "next/link";
import { INKPAD, INKPAD_LINKS } from "@/lib/inkpad/site";
import { InkMark, InkName } from "./InkBrand";

// the same pages as the header, in its order (the Bundler has a tab of its own there)
const LINKS = INKPAD_LINKS.flatMap((l) => (l.href === "/ink/launch" ? [l, { href: "/ink/bundle", label: "Bundler" }] : [l]));

/** INK Launcher's own footer: the name, its pages, and the one honest line about risk. */
export function InkFooter() {
  return (
    <footer className="mt-10 border-t border-white/[0.07]" data-ink-footer>
      <div className="mx-auto flex max-w-7xl flex-col gap-5 px-3 py-8 sm:flex-row sm:items-start sm:justify-between sm:px-4">
        <div className="max-w-md space-y-2.5">
          <div className="flex items-center gap-2.5"><InkMark size={26} /><InkName /></div>
        </div>
        <nav aria-label="Footer" className="flex flex-wrap gap-x-5 gap-y-2 text-[13px] font-semibold">
          {LINKS.map((l) => <Link key={l.href} href={l.href} prefetch={false} className="tap text-mut hover:text-fg">{l.label}</Link>)}
        </nav>
      </div>
      <p className="mx-auto max-w-7xl px-3 pb-8 text-[11.5px] leading-relaxed text-mut/80 sm:px-4">
        Tokens launched here are created by their own creators, not by {INKPAD.name}. Trading them can lose all of what you put in. Nothing on this site is financial advice.
      </p>
    </footer>
  );
}
