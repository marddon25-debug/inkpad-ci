"use client";
// One line on the Elysium bundle page when its trades can't land together (lib/elysium/relayAlarm.ts relayNotice):
// the relayer is out of HyperEVM gas, past a spend cap, or low. Reads ElysPad's /api/config every 15 s; silent otherwise.
import { useEffect, useState } from "react";
import { market } from "@/lib/elysium/market";
import { relayNotice, type RelayCfg } from "@/lib/elysium/relayAlarm";

export function RelayNotice({ className = "" }: { className?: string }) {
  const [c, setC] = useState<RelayCfg | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => market<RelayCfg>("config").then((j) => { if (live) setC(j); }).catch(() => {});
    read();
    const id = setInterval(read, 15_000);
    return () => { live = false; clearInterval(id); };
  }, []);
  const n = relayNotice(c);
  if (!n) return null;
  return <p className={`${className} rounded-lg border px-2.5 py-1.5 text-[12px] ${n.level === "err" ? "border-down/40 bg-down/10 text-down" : "border-warn/40 bg-warn/10 text-warn"}`}>{n.text}</p>;
}
