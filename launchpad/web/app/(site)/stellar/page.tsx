"use client";
// /stellar - the UniPad Stellar (Soroban) pad: latest launches per live Stellar network, and the
// way in to launch. Only networks marked live in lib/chains.ts (STELLAR_LIVE) appear.
import { useState } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import clsx from "clsx";
import { STELLAR_LIVE } from "@/lib/chains";
import { ChainLogo } from "@/components/ChainLogo";
import { LearnMore } from "@/components/LearnMore";

// The Stellar SDK loads only on Stellar pages.
const StellarFeed = dynamic(() => import("@/components/stellar/StellarFeed").then((m) => m.StellarFeed), {
  ssr: false,
  loading: () => <div className="glass p-4 text-sm text-mut">Loading launches…</div>,
});

export default function StellarPage() {
  const [key, setKey] = useState(STELLAR_LIVE[0]?.key ?? "");
  const cfg = STELLAR_LIVE.find((c) => c.key === key);
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold">UniPad on Stellar</h1>
          <p className="max-w-2xl text-sm text-mut">
            Bonding-curve launches in XLM that graduate into Soroswap, LP locked forever. <LearnMore to="stellar" />
          </p>
        </div>
        {cfg && <Link href={`/stellar/create?chain=${cfg.key}`} className="btn btn-primary">Launch a token</Link>}
      </header>
      {STELLAR_LIVE.length > 1 && (
        <div className="flex gap-2" role="tablist" aria-label="Stellar network">
          {STELLAR_LIVE.map((c) => (
            <button key={c.key} type="button" role="tab" aria-selected={c.key === key} onClick={() => setKey(c.key)}
              className={clsx("inline-flex items-center gap-1.5 rounded-full border py-1 pl-1.5 pr-3 text-sm", c.key === key ? "border-acc text-acc" : "border-line text-mut hover:text-fg")}><ChainLogo bare chainKey={c.key} label={c.label} size={16} />{c.label}</button>
          ))}
        </div>
      )}
      {cfg ? <StellarFeed cfg={cfg} /> : <div className="glass p-4 text-sm text-mut">The UniPad Stellar pad is not live on any network yet.</div>}
    </div>
  );
}
