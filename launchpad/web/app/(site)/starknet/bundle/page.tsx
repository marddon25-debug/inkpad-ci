"use client";
// STARKPad's bundle desk (components/bundle/StarknetDesk.tsx on lib/client/bundle/starknetAdapter.ts): fund with any
// token at the top, then trade with a slider per wallet. Each wallet
// trades in its own transaction, keys stay in this tab, the bundle fee and funding fee are the same as on Arc.
// Here under /starknet so starkpad.fun serves it in STARKPad's own look (its host rules send other pages home).
import { Suspense, useEffect } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { setStarkpadTitle } from "@/components/starknet/StarkpadTheme";
import { resetLayout } from "@/lib/client/deskLayout";
import { DeskPrefsStatus } from "@/components/bundle/DeskPrefsStatus";

const StarknetDesk = dynamic(() => import("@/components/bundle/StarknetDesk").then((m) => m.StarknetDesk), { ssr: false, loading: () => <p className="py-10 text-center text-sm text-mut">Loading the bundle desk…</p> });

function Inner() {
  const token = useSearchParams().get("token") ?? undefined;
  return <StarknetDesk initialToken={token} />;
}

export default function StarknetBundlePage() {
  useEffect(() => {
    setStarkpadTitle("Bundle · STARKPad");
    return () => setStarkpadTitle("");
  }, []);
  return (
    // Wider than the site column (owner 2026-12-12: use the side space; up to 2400 px since the UX pass, so a 2560 px
    // screen is not two empty bands). Full-bleed by margins, never a transform: a transform would become the
    // containing block for the desk's fixed-position dialogs. 100% of the viewport minus 16 px a side (the page's
    // gutter); overflow-x hidden on nothing: the tables scroll inside their own cards, never the page.
    <div className="space-y-3 px-1 sm:px-3" data-wide-desk style={{ width: "min(calc(100vw - 32px), 2400px)", marginLeft: "calc(50% - min(calc(50vw - 16px), 1200px))" }}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <Link href="/starknet" className="inline-flex min-h-10 items-center text-xs text-mut hover:text-fg">← STARKPad</Link>
          <h1 className="font-display text-xl font-semibold">Bundle</h1>
          <p className="text-[12px] text-mut">Up to 100 wallets of your own, each trading in its own transaction. Fund, buy, sell and sweep any Starknet token.</p>
        </div>
        <div className="flex items-center gap-2 text-[11px] text-mut" data-desk-layout-tools>
          <span className="hidden md:inline">Arrange the desk: collapse, move or resize any section.</span>
          <span className="hidden lg:inline" data-desk-move-hint>Drag a section by its grip, or use its Move menu, to put it in any column or full width.</span>
          {/* layout + alerts + recents kept on the signed-in wallet (lib/client/deskPrefs.ts), else this browser */}
          <DeskPrefsStatus />
          <button type="button" onClick={() => { if (window.confirm("Put every section back in its place, open, at its default height, with every column shown? Wallet names and notes stay.")) resetLayout(); }}
            className="inline-flex min-h-11 items-center rounded-lg border border-white/10 px-3 font-semibold hover:border-white/20 hover:text-fg sm:min-h-9" data-desk-reset-layout>Reset layout</button>
        </div>
      </div>
      <Suspense fallback={null}><Inner /></Suspense>
    </div>
  );
}
