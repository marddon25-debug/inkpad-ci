"use client";
// ElysPad's relay at a glance, for the owner (2026-11-07: after the relayer was drained and a bundle "Sold 0/34"). The
// relayer pays HyperEVM gas to post every Elysium tx into the inbox; this card shows its balance, what it spent in the
// last hour / day, the measured cost per post, how many posts the balance still pays for, and the spend caps that stop
// it from ever being drained (past a cap, sends go free through the public node until the window clears). Read-only:
// the numbers come from ElysPad's /api/config (relayStats), refreshed every 15 s.
import { useEffect, useState } from "react";
import { market } from "@/lib/elysium/market";
import { fmtCompact } from "@/lib/format";
import { relayAlarm, relayHype as hype, type RelayCfg as Cfg } from "@/lib/elysium/relayAlarm";

export function RelayHealthCard() {
  const [c, setC] = useState<Cfg | null>(null);
  const [err, setErr] = useState(false);
  useEffect(() => {
    let live = true;
    const read = () => market<Cfg>("config").then((j) => { if (live) { setC(j); setErr(false); } }).catch(() => live && setErr(true));
    read();
    const id = setInterval(read, 15_000);
    return () => { live = false; clearInterval(id); };
  }, []);
  const s = c?.relayStats;
  const alarm = relayAlarm(c);
  return (
    <section className="glass space-y-2 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">Relay</h2>
        <span className={c?.relay === "relayer" ? "text-xs text-up" : "text-xs text-warn"}>{!c ? (err ? "can't read ElysPad's relay" : "reading…") : c.relay === "relayer" ? "posting (about 12 s per tx)" : "public node (about 50 s per tx)"}</span>
      </div>
      {alarm && <p className={alarm.level === "err" ? "rounded-lg border border-down/40 bg-down/10 px-3 py-2 text-sm text-down" : "rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-sm text-warn"}>{alarm.text}</p>}
      {s && (
        <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-3">
          <div><span className="text-mut">Balance </span><span className="num">{hype(s.balance)}</span></div>
          <div><span className="text-mut">Spent 1h </span><span className="num">{hype(s.spentHour)}</span> <span className="text-mut">({s.postsHour} posts)</span></div>
          <div><span className="text-mut">Spent 24h </span><span className="num">{hype(s.spentDay)}</span> <span className="text-mut">({s.postsDay} posts)</span></div>
          <div><span className="text-mut">Per post </span><span className="num">{hype(s.costPerPost)}</span></div>
          <div><span className="text-mut">Posts left </span><span className="num">{s.postsLeft == null ? "-" : s.postsLeft.toLocaleString("en-US")}</span></div>
          <div><span className="text-mut">Caps </span><span className="num">{fmtCompact(s.capHourly)} / h, {fmtCompact(s.capDaily)} / day</span></div>
        </div>
      )}
      {c?.relayer && <p className="break-all text-xs text-mut">Relayer on HyperEVM: <span className="font-mono">{c.relayer}</span></p>}
    </section>
  );
}
