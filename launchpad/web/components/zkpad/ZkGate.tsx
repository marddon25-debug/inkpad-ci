"use client";
import { ChainScope } from "@/components/ChainProvider";
import { ZKPAD } from "@/lib/zkpad/site";
import { zkChain } from "./zkChain";

/** Everything on a ZKPad page that reads or trades runs inside this. Where the build does not serve ZKsync Era the
 *  page says so and draws nothing that could act on another chain. (The chain itself is fixed by ZkScope, below,
 *  which the layout wraps around the whole shell.) */
export function ZkGate({ children }: { children: React.ReactNode }) {
  if (!zkChain()) {
    return (
      <div className="card mx-auto max-w-xl p-6 text-center" role="status" data-zk-off>
        <p className="text-[15px] font-semibold text-fg">{ZKPAD.name} is not switched on in this build.</p>
        <p className="mt-2 text-[13px] leading-relaxed text-mut">
          The {ZKPAD.chainLabel} launchpad is deployed on chain, but this copy of the site was built without it. Nothing
          can be launched or traded from this page until it is switched on.
        </p>
      </div>
    );
  }
  return <>{children}</>;
}

/** The whole ZKPad shell (header included) on ZKsync Era when this build serves it, so the wallet button and every
 *  shared widget see the page's chain. Where it is not served the shell still renders (the pages show the notice). */
export function ZkScope({ children }: { children: React.ReactNode }) {
  return zkChain() ? <ChainScope chain={ZKPAD.chainKey}>{children}</ChainScope> : <>{children}</>;
}
