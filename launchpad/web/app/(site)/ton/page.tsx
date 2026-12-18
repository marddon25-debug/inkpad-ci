"use client";
// /ton - the UniPad TON pad: newest launches per live TON network and the way in to launch.
// Only networks marked live in lib/ton/config.ts (TON_LIVE) appear.
import { useState } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import clsx from "clsx";
import { TON_LIVE } from "@/lib/ton/config";

const TonFeed = dynamic(() => import("@/components/ton/TonFeed").then((m) => m.TonFeed), {
  ssr: false,
  loading: () => <div className="glass p-4 text-sm text-mut">Loading launches…</div>,
});

// Owner controls render only for the connected factory owner (TonConnect loads on this page only).
const TonProvider = dynamic(() => import("@/components/ton/TonProvider").then((m) => m.TonProvider), { ssr: false });
const TonOwnerPanel = dynamic(() => import("@/components/ton/TonOwnerPanel").then((m) => m.TonOwnerPanel), { ssr: false });

export default function TonPage() {
  const [key, setKey] = useState(TON_LIVE[0]?.key ?? "");
  const cfg = TON_LIVE.find((c) => c.key === key);
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold">UniPad on TON</h1>
          <p className="max-w-2xl text-sm text-mut">
            Bonding-curve launches in TON on Jetton 2.0 with a fixed supply. At 100% the curve moves into STON.fi and the LP is locked.
          </p>
        </div>
        {cfg && <Link href={`/ton/create?chain=${cfg.key}`} className="btn btn-primary">Launch a token</Link>}
      </header>
      {TON_LIVE.length > 1 && (
        <div className="flex gap-2" role="tablist" aria-label="TON network">
          {TON_LIVE.map((c) => (
            <button key={c.key} type="button" role="tab" aria-selected={c.key === key} onClick={() => setKey(c.key)}
              className={clsx("rounded-full border px-3 py-1 text-sm", c.key === key ? "border-acc text-acc" : "border-line text-mut hover:text-fg")}>{c.label}</button>
          ))}
        </div>
      )}
      {cfg ? <TonFeed cfg={cfg} /> : <div className="glass p-4 text-sm text-mut">The UniPad TON pad is not live on any network yet.</div>}
      {cfg && <TonProvider><TonOwnerPanel cfg={cfg} /></TonProvider>}
    </div>
  );
}
