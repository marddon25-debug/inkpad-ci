"use client";
// /otc - the UniPad OTC desk: market, my deals, vesting and the risk analyzer, on every chain with an
// escrow (lib/otc/config.ts). The tab lives in the URL (?tab=) so a deal or a report can be linked.
import { useEffect, useState } from "react";
import { captureOtcRef } from "@/lib/client/otc/ref";
import { useRouter, useSearchParams } from "next/navigation";
import { OTC_FEE_BPS, OTC_TRADE_CHAINS } from "@/lib/otc/config";
import { BetaNote, BetaTag } from "@/components/ui";
import { OtcMarket } from "./OtcMarket";
import { OtcSell, type SellPreset } from "./OtcSell";
import { OtcVesting } from "./OtcVesting";
import { OtcRiskTool } from "./OtcRiskTool";
import { Sheet } from "./ui";

const TABS = [
  { k: "market", label: "Market" },
  { k: "mine", label: "My deals" },
  { k: "vesting", label: "Vesting" },
  { k: "risk", label: "Risk check" },
] as const;
type Tab = (typeof TABS)[number]["k"];

export function OtcDesk() {
  const q = useSearchParams();
  const router = useRouter();
  const pick = (t: string | null): Tab => (TABS.some((x) => x.k === t) ? (t as Tab) : "market");
  const [tab, setTab] = useState<Tab>(pick(q.get("tab")));
  const [sellOpen, setSellOpen] = useState(q.get("tab") === "sell");
  const [lockOpen, setLockOpen] = useState(false);
  const [preset, setPreset] = useState<SellPreset | null>(null);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => { setTab(pick(q.get("tab"))); }, [q]);
  useEffect(() => { captureOtcRef(); }, []);
  const go = (t: Tab) => {
    setTab(t);
    router.replace(`?tab=${t}`, { scroll: false });
  };
  const testnet = OTC_TRADE_CHAINS.every((c) => c.testnet);

  return (
    <div className="mx-auto w-full max-w-[1100px]">
      <header className="mb-4">
        <div className="flex items-center justify-between gap-3">
          <h1 className="flex items-center gap-2 font-display text-3xl font-semibold tracking-[-0.03em] text-white sm:text-4xl">OTC <BetaTag /></h1>
          <div className="flex shrink-0 gap-2">
            {tab === "vesting" && <button type="button" className="btn btn-ghost" onClick={() => setLockOpen(true)}>Lock tokens</button>}
            <button type="button" className="btn btn-primary" onClick={() => { setPreset(null); setSellOpen(true); }}>New listing</button>
          </div>
        </div>
        <p className="mt-1.5 text-[14px] text-mut">
          Fixed-price escrow deals. {OTC_FEE_BPS / 100}% fee, paid by the buyer.
        </p>
        <BetaNote className="mt-3">
          {testnet ? "Testnets only for now, so nothing here is real money. " : ""}The escrow is reviewed internally, not externally audited. Start small.
        </BetaNote>
      </header>

      <div className="tabs mb-4" role="tablist" aria-label="OTC desk">
        {TABS.map((t) => (
          <button key={t.k} type="button" role="tab" aria-selected={tab === t.k} className="tab" onClick={() => go(t.k)}>{t.label}</button>
        ))}
      </div>

      {tab === "market" && <OtcMarket refreshKey={refresh} focus={q.get("listing") && q.get("chain") ? { chain: q.get("chain")!, id: q.get("listing")! } : null} />}
      {tab === "mine" && <OtcMarket mode="mine" refreshKey={refresh} />}
      {tab === "vesting" && <OtcVesting lockOpen={lockOpen} setLockOpen={setLockOpen} onSell={(p) => { setPreset(p); setSellOpen(true); }} />}
      {tab === "risk" && <OtcRiskTool initial={{ chain: q.get("chain") ?? undefined, address: q.get("address") ?? undefined }} />}

      <Sheet open={sellOpen} onClose={() => setSellOpen(false)} title={preset ? "Sell vesting position" : "New listing"}>
        <OtcSell key={preset?.vestId ?? "new"} preset={preset} onListed={() => setRefresh((n) => n + 1)} />
      </Sheet>
    </div>
  );
}
