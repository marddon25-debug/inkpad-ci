"use client";
import { useState } from "react";
import clsx from "clsx";
import dynamic from "next/dynamic";
import { Skeleton } from "@/components/ui";

// Code-split each dashboard so only the active tab's JS is fetched. They never render at the
// same time, so shipping both up front just doubled this route's bundle for nothing.
const CurveSim = dynamic(() => import("@/components/CurveSim").then((m) => m.CurveSim), { ssr: false, loading: () => <Skeleton className="h-96 rounded-xl" /> });
const SimDashboard = dynamic(() => import("@/components/SimDashboard").then((m) => m.SimDashboard), { ssr: false, loading: () => <Skeleton className="h-96 rounded-xl" /> });

/**
 * Which mechanic is being simulated.
 *
 * TWO SEPARATE DASHBOARDS RATHER THAN ONE WITH A FLAG, because they are not two views of one
 * thing. A bonding-curve launch and an instant-LP launch share no token contract, no tax
 * function and no venue lifecycle: one is taxed by `Launchpad._effectiveTax` while it bonds
 * and by `LaunchToken.currentTaxBps` after it graduates onto a pair that did not exist yet,
 * the other is taxed by `V2LaunchToken._levy` at a pair it was born in. Merging them would
 * mean a report shape where half the fields are meaningless in each mode, which is the exact
 * shape of a page that quietly shows you the wrong number.
 *
 * The curve is first because it is what most creators pick, and because until now it was the
 * one thing this page could not simulate at all.
 */
export function SimSwitch() {
  const [mode, setMode] = useState<"curve" | "venue">("curve");
  const tabs: { v: "curve" | "venue"; label: string; sub: string }[] = [
    { v: "curve", label: "Bonding curve", sub: "fills to a target, then migrates onto PancakeSwap" },
    { v: "venue", label: "Instant LP", sub: "seeded straight into a pair at launch" },
  ];
  return (
    <div className="space-y-4">
      <div role="tablist" aria-label="Which mechanic to simulate" className="grid gap-1 rounded-xl border border-white/[0.08] bg-black/30 p-1 sm:grid-cols-2">
        {tabs.map((t) => (
          <button
            key={t.v}
            role="tab"
            type="button"
            aria-selected={mode === t.v}
            onClick={() => setMode(t.v)}
            className={clsx(
              "rounded-lg px-3 py-2 text-left transition",
              mode === t.v ? "bg-white/[0.10] shadow-[0_1px_0_0_rgba(255,255,255,0.08)_inset]" : "hover:bg-white/[0.04]",
            )}
          >
            <span className={clsx("block text-xs font-semibold", mode === t.v ? "text-fg" : "text-mut")}>{t.label}</span>
            <span className="hint block">{t.sub}</span>
          </button>
        ))}
      </div>
      {/* Both are mounted lazily by branch rather than hidden with CSS: each one fetches its
          own status on mount and a hidden tab must not spend a run's worth of anything. */}
      {mode === "curve" ? <CurveSim /> : <SimDashboard />}
    </div>
  );
}
