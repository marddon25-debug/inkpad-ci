"use client";
// Receivers of a list that are no wallets, or that nobody can use (lib/inkpad/receivers.ts): which lines, why, and one press that leaves
// them out. On the Multisender and on the launch form, at the first press; the next press sends all the same.
// Tested in scripts/inkpad-launchfix.test.mjs.
import type { InkDoubt } from "@/lib/inkpad/receivers";

export function InkDoubts({ place, who, of, onWithout }: {
  /** its place in the page's tests */ place: "airdrop" | "drop"; /** what they are called here */ who: string; of: readonly InkDoubt[];
  /** null: nobody else is on the list */ onWithout: (() => void) | null;
}) {
  return (
    <div className="space-y-1 rounded-xl border border-warn/40 px-3 py-2.5 text-[12.5px] leading-relaxed text-warn" role="alert" {...{ [`data-ink-${place}-doubt`]: "" }}>
      <p className="font-semibold">{of.length === 1 ? `One ${who} is no wallet:` : `${of.length.toLocaleString("en-US")} ${who}s are no wallets:`}</p>
      <ul className="space-y-1">{of.slice(0, 4).map((x) => <li key={x.line}>Line {x.line}: {x.why}</li>)}</ul>
      {of.length > 4 ? <p>And {(of.length - 4).toLocaleString("en-US")} more.</p> : null}
      {onWithout ? <button type="button" className="min-h-[32px] font-semibold underline underline-offset-2 [@media(pointer:coarse)]:min-h-[44px]" onClick={onWithout} {...{ [`data-ink-${place}-without`]: "" }}>Leave {of.length === 1 ? "it" : "them"} out</button> : null}
    </div>
  );
}
