"use client";
import { ChainScope } from "@/components/ChainProvider";
import { INKPAD } from "@/lib/inkpad/site";
import { inkChain } from "./inkChain";

/** Everything on an INK Launcher page that reads or trades runs inside this. Where the build does not serve Ink the
 *  page says so and draws nothing that could act on another chain. (The chain itself is fixed by InkScope, below,
 *  which the layout wraps around the whole shell.) */
export function InkGate({ children }: { children: React.ReactNode }) {
  if (!inkChain()) {
    return (
      <div className="card mx-auto max-w-xl p-6 text-center" role="status" data-ink-off>
        <p className="text-[15px] font-semibold text-fg">{INKPAD.name} is not switched on in this build.</p>
        <p className="mt-2 text-[13px] leading-relaxed text-mut">
          The {INKPAD.chainLabel} launchpad is deployed on chain, but this copy of the site was built without it. Nothing
          can be launched or traded from this page until it is switched on.
        </p>
      </div>
    );
  }
  return <>{children}</>;
}

/** The whole INK Launcher shell (header included) on Ink when this build serves it, so the wallet button and every
 *  shared widget see the page's chain. Where it is not served the shell still renders (the pages show the notice). */
export function InkScope({ children }: { children: React.ReactNode }) {
  return inkChain() ? <ChainScope chain={INKPAD.chainKey}>{children}</ChainScope> : <>{children}</>;
}
