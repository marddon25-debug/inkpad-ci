"use client";

// INK Launcher's bundler: the shared multi-chain bundle desk (components/bundle/MultiChainBundle.tsx), fixed to Ink.
// The desk makes its wallets in the browser from one signature of the connected wallet; no server holds a key.
import { useCallback, useLayoutEffect, useState } from "react";
import dynamic from "next/dynamic";
import { useSearchParams } from "next/navigation";
import { useAccount } from "wagmi";
import type { TokenSummary } from "@/components/TokenCard";
import { InkPageHead } from "@/components/inkpad/InkPageHead";
import { bundleable, launchedBy } from "@/lib/inkpad/deployer";
import { inkDeskLoaded } from "@/lib/inkpad/ownPage";
import { INKPAD } from "@/lib/inkpad/site";
import { part } from "@/lib/inkpad/parts";
import { Skeleton } from "@/components/ui";
import { InkPick } from "./InkPick";

const Desk = dynamic(() => part(() => import("@/components/bundle/MultiChainBundle")).then((m) => m.MultiChainBundle), { ssr: false, loading: () => <Skeleton className="h-[320px] w-full !rounded-[34px]" /> });

const inDesk = (address: string) => `/ink/bundle?token=${address}`;

export function InkBundle() {
  const asked = useSearchParams().get("token") ?? "";
  const initialToken = /^0x[0-9a-fA-F]{40}$/.test(asked) ? asked : undefined;
  // (never inside the document of another page, whichever way led here: lib/inkpad/ownPage.ts)
  useLayoutEffect(() => { if (!inkDeskLoaded()) window.location.reload(); }, []);
  const { address: me } = useAccount();
  // (a creator comes here for his own token: it stands first)
  const mine = useCallback((t: TokenSummary) => !!me && bundleable(t) && launchedBy([t], me).length > 0, [me]);
  const others = useCallback((t: TokenSummary) => bundleable(t) && !(me && launchedBy([t], me).length > 0), [me]);
  // (with a token open the room is the desk's and its data's: one line for the title, no lists of other tokens)
  const [open, setOpen] = useState(false), at = !!initialToken || open;
  return (
    <div className="space-y-5" data-ink-bundle-desk data-open={at ? "" : undefined}>
      <InkPageHead icon="stack" title="Many wallets," accent="one click." compact={at} chips={["Up to 300 wallets", "1% on buys and sells", "Import your own"]} className="mx-auto w-full max-w-[1100px]" />
      {/* (keyed by the token: the desk reads it once, when it opens) */}
      <Desk key={initialToken ?? ""} chain={INKPAD.chainKey} initialToken={initialToken} only onOpen={setOpen} />
      {at ? null : <>
        <InkPick title="Your launches" href={inDesk} only={mine} every wide className="mx-auto w-full max-w-[1100px]" data-ink-bundle-pick="mine" />
        <InkPick title="Pick a token" href={inDesk} only={others} wide className="mx-auto w-full max-w-[1100px]" data-ink-bundle-pick="" />
      </>}
    </div>
  );
}
