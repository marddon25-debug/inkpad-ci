"use client";
/**
 * /dev/admin: the platform owner's console, one tab per chain family. The gates are computed on
 * the server (lib/admin/padAdmin.ts adminFamilies) from what this build has deployed; a family
 * that is gated off says why and names the ops tool that drives it today. The EVM tab acts
 * (pad v3.2 only, read on chain per token); Starknet mounts STARKPad's own Takeover tool.
 */
import { useState } from "react";
import dynamic from "next/dynamic";
import clsx from "clsx";
import type { FamilyGate, FamilyKey } from "@/lib/admin/padAdmin";
import { EvmAdmin } from "./EvmAdmin";
import { LearnMore } from "@/components/LearnMore";

// Starknet code (starknet.js, the wallet registry, STARKPad's Takeover tool) loads only on that tab.
const StarknetAdmin = dynamic(() => import("./StarknetAdmin").then((m) => m.StarknetAdmin), {
  ssr: false,
  loading: () => <div className="glass p-4 text-sm text-mut">Loading the Starknet tools…</div>,
});

export function AdminConsole({ families, evmChains }: { families: FamilyGate[]; evmChains: { key: string; label: string }[] }) {
  const [tab, setTab] = useState<FamilyKey>(families.find((f) => f.status === "live")?.key ?? families[0]?.key ?? "evm");
  const active = families.find((f) => f.key === tab) ?? families[0];

  return (
    <div className="space-y-4">
      <header className="space-y-1">
        <h1 className="font-display text-2xl font-semibold tracking-[-0.02em] sm:text-3xl">Platform admin</h1>
        <p className="max-w-2xl text-sm text-mut">
          Owner only: reassign a launch&apos;s fee rights or lower its platform fee. Liquidity never moves. <LearnMore to="takeover" />
        </p>
      </header>

      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Chain family">
        {families.map((f) => (
          <button key={f.key} type="button" role="tab" aria-selected={tab === f.key} onClick={() => setTab(f.key)}
            className={clsx("rounded-full border px-3.5 py-1.5 text-sm font-medium transition", tab === f.key ? "border-acc bg-acc/10 text-acc" : "border-line text-mut hover:border-white/25 hover:text-fg")}>
            {f.label}{f.status !== "live" && <span className="ml-1 text-xs">· off</span>}
          </button>
        ))}
      </div>

      {active && active.status === "live" && active.key === "evm" ? (
        <EvmAdmin chains={evmChains} />
      ) : active && active.status === "live" && active.key === "starknet" ? (
        <StarknetAdmin />
      ) : active ? (
        <GateCard gate={active} />
      ) : null}
    </div>
  );
}

function GateCard({ gate }: { gate: FamilyGate }) {
  return (
    <div className="glass space-y-2 p-4 text-sm">
      <p className="text-fg">{gate.reason}</p>
      {gate.networks.length > 0 && (
        <ul className="space-y-1 text-xs text-mut">
          {gate.networks.map((n) => (
            <li key={n.key}><span className="text-fg">{n.label}</span>: {n.reason}</li>
          ))}
        </ul>
      )}
      {gate.ops && <p className="text-xs text-mut">Ops tool: <span className="font-mono">{gate.ops}</span></p>}
    </div>
  );
}
