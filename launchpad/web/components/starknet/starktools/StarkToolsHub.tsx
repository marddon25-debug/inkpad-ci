"use client";
// StarkTools hub (/starknet/tools): every STARKPad tool on one page, grouped (lib/starknet/starktools/catalog.ts). The
// tools built for it open in place (?tool=balances|approvals|snapshot, loaded on open); the others are STARKPad pages
// and tabs that already exist and are linked. Simple by default: a grid of cards, one tool at a time.
import { useCallback } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import clsx from "clsx";
import { STARK_TOOL_GROUPS, starkToolById, visibleTools, type StarkTool } from "@/lib/starknet/starktools/catalog";
import { STARKNET_TOOLS } from "@/lib/starknet/toolsFlag";
import { STARKTOOLS_LAUNCH } from "@/lib/starknet/starktools/flag";

const Loading = () => <div aria-busy="true" aria-label="Loading" className="skeleton h-48 w-full rounded-2xl" />;
const BalanceChecker = dynamic(() => import("./BalanceChecker").then((m) => m.BalanceChecker), { ssr: false, loading: Loading });
const ApprovalsTool = dynamic(() => import("./ApprovalsTool").then((m) => m.ApprovalsTool), { ssr: false, loading: Loading });
const PadLaunchTool = dynamic(() => import("./PadLaunchTool").then((m) => m.PadLaunchTool), { ssr: false, loading: Loading });
const ExtLaunchTool = dynamic(() => import("./ExtLaunchTool").then((m) => m.ExtLaunchTool), { ssr: false, loading: Loading });
const VanityTool = dynamic(() => import("./VanityTool").then((m) => m.VanityTool), { ssr: false, loading: Loading });
const HolderSnapshot = dynamic(() => import("./HolderSnapshot").then((m) => m.HolderSnapshot), { ssr: false, loading: Loading });

const card = "group flex h-full flex-col gap-1 rounded-2xl border border-white/[0.07] bg-white/[0.03] p-4 text-left motion-safe:transition-colors motion-safe:duration-150 hover:border-[#EC796B]/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#EC796B]";

function Card({ t, open }: { t: StarkTool; open: (id: string) => void }) {
  const body = (
    <>
      <span className="flex items-center gap-2 text-sm font-semibold">{t.name}{t.isNew && <span className="rounded-full bg-[#EC796B]/15 px-2 py-0.5 text-[10px] font-semibold text-[#EC796B]">New</span>}</span>
      <span className="text-[12px] leading-snug text-mut">{t.desc}</span>
      <span className="mt-auto pt-1 text-[11px] text-mut/80">{t.cost}</span>
    </>
  );
  return t.tool
    ? <button type="button" className={card} onClick={() => open(t.id)} data-starktool-card={t.id}>{body}</button>
    : <Link href={t.href ?? "/starknet"} className={card} data-starktool-card={t.id}>{body}</Link>;
}

export function StarkToolsHub() {
  const router = useRouter();
  const sp = useSearchParams();
  const active = starkToolById(sp.get("tool"));
  const open = useCallback((id: string) => router.push(`/starknet/tools?tool=${id}`, { scroll: true }), [router]);
  const tools = visibleTools({ starknetTools: STARKNET_TOOLS });

  if (active) {
    return (
      <div className="mx-auto max-w-2xl space-y-3">
        <Link href="/starknet/tools" className="inline-flex min-h-10 items-center text-xs text-mut hover:text-fg">← All StarkTools</Link>
        <section className="glass space-y-3 p-4 sm:p-5" aria-labelledby="st-tool-title">
          <div>
            <h2 id="st-tool-title" className="font-display text-lg font-semibold">{active.name}</h2>
            <p className="text-[12px] text-mut">{active.desc} {active.cost}.</p>
          </div>
          {active.tool === "balances" && <BalanceChecker />}
          {active.tool === "approvals" && <ApprovalsTool />}
          {active.tool === "snapshot" && <HolderSnapshot />}
          {STARKTOOLS_LAUNCH && active.tool === "vanity" && <VanityTool />}
          {STARKTOOLS_LAUNCH && active.tool === "launch-pad" && <PadLaunchTool />}
          {STARKTOOLS_LAUNCH && active.tool === "launch-ext" && <ExtLaunchTool />}
        </section>
      </div>
    );
  }
  return (
    <div className="space-y-6">
      {STARK_TOOL_GROUPS.map((g) => {
        const list = tools.filter((t) => t.group === g);
        if (!list.length) return null;
        return (
          <section key={g} aria-labelledby={`st-g-${g}`}>
            <h2 id={`st-g-${g}`} className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-mut">{g}</h2>
            <ul className={clsx("grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3")}>
              {list.map((t) => <li key={t.id}><Card t={t} open={open} /></li>)}
            </ul>
          </section>
        );
      })}
      <p className="text-[11px] text-mut">Every tool runs in your browser and is signed by your own wallet. STARKPad never holds your keys.</p>
    </div>
  );
}
