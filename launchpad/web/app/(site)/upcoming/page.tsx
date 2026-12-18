"use client";
import { useState } from "react";
import Link from "next/link";
import { usePoll } from "@/lib/client/poll";
import { Avatar, SectorBadge, Skeleton } from "@/components/ui";
import { Countdown } from "@/components/Countdown";
import { Rocket, Check, Globe, XLogo, Telegram, Discord, ExternalLink, Bell } from "@/components/icons";
import { useChain } from "@/components/ChainProvider";
import { withBase } from "@/lib/basePath";
import { fmtCompact } from "@/lib/format";
import { PreparePrelaunch } from "@/components/PreparePrelaunch";
import { followPrelaunch, type PrelaunchView } from "@/lib/client/prelaunch";

const SOCIALS = [
  { key: "website", Icon: Globe },
  { key: "twitter", Icon: XLogo },
  { key: "telegram", Icon: Telegram },
  { key: "discord", Icon: Discord },
] as const;

function Card({ p, onFollow }: { p: PrelaunchView; onFollow: (id: string) => void }) {
  const launched = p.status === "launched" && p.tokenAddress;
  const due = !launched && p.launchAt > 0 && Math.floor(Date.now() / 1000) >= p.launchAt; // past-due, awaiting deploy
  const href = launched ? `/token/${p.tokenAddress}` : `/upcoming/${p.id}`;
  return (
    <div className="glass flex flex-col gap-3 p-4 transition hover:border-white/15">
      <div className="flex items-start gap-3">
        <Avatar address={p.creator} symbol={p.symbol} size={44} logo={p.logo} />
        <div className="min-w-0 flex-1">
          <Link href={href} className="flex items-center gap-2">
            <span className="truncate font-display font-bold">{p.name}</span>
            <span className="font-mono text-xs text-mut">${p.symbol}</span>
          </Link>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <SectorBadge sector={p.sector} />
            {p.kyc && <span className="chip border-up/40 bg-up/10 text-up"><Check size={11} /> KYC</span>}
            {p.presaleId && !launched && <span className="chip border-acc2/40 bg-acc2/10 text-acc2">Presale</span>}
            {launched ? (
              <span className="chip border-acc/40 bg-acc/10 text-acc">Live</span>
            ) : (
              <span className="chip border-warn/30 bg-warn/10 text-warn">Upcoming</span>
            )}
          </div>
        </div>
      </div>

      {p.description && <p className="line-clamp-2 text-sm text-mut">{p.description}</p>}

      <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-center">
        <div className="label">{launched ? "Launched" : due ? "Awaiting deploy" : "Launches in"}</div>
        <Countdown to={p.launchAt} className="font-mono text-lg font-bold text-fg" live={launched ? "LIVE" : "Due"} />
      </div>

      <div className="mt-auto flex items-center justify-between">
        <div className="flex items-center gap-1.5">
          {SOCIALS.filter((s) => (p.socials as any)[s.key]).map((s) => (
            <a key={s.key} href={(p.socials as any)[s.key]} target="_blank" rel="noreferrer" className="text-mut transition hover:text-acc" aria-label={s.key}>
              <s.Icon size={14} />
            </a>
          ))}
        </div>
        {launched ? (
          <Link href={href} className="chip border-acc/40 bg-acc/10 text-acc">Trade <ExternalLink size={11} /></Link>
        ) : (
          <button onClick={() => onFollow(p.id)} className="chip border-white/10 bg-white/[0.04] text-mut transition hover:text-acc">
            <Bell size={12} /> Notify me · {fmtCompact(p.followers)}
          </button>
        )}
      </div>
    </div>
  );
}

export default function UpcomingPage() {
  const { chain } = useChain();
  const [showForm, setShowForm] = useState(false);
  // Shared usePoll: instant repaint from the last-good list on return, identical-body render
  // skipping, backoff, and hidden-tab pause - all the manual loader lacked.
  const q = usePoll<{ prelaunches: PrelaunchView[] }>(withBase(`/api/prelaunch?chain=${chain}`), { every: 15000, persist: true });
  const list = q.data?.prelaunches ?? null;

  const onFollow = async (id: string) => {
    try {
      await followPrelaunch(id);
      await q.refresh(); // the next tick already carries the new count; refresh makes it immediate
    } catch {
      /* ignore */
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="page-title">Upcoming launches</h1>
        </div>
        <button className="btn-primary" onClick={() => setShowForm((v) => !v)}>
          <Rocket size={15} /> {showForm ? "Close" : "Prepare a launch"}
        </button>
      </div>

      {showForm && <PreparePrelaunch onDone={() => { setShowForm(false); q.refresh(); }} />}

      {list === null ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {[0, 1, 2].map((i) => <Skeleton key={i} className="h-56 w-full rounded-2xl" />)}
        </div>
      ) : list.length === 0 ? (
        <div className="glass py-16 text-center">
          <p className="font-display text-lg font-bold">No upcoming launches yet</p>
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {list.map((p) => <Card key={p.id} p={p} onFollow={onFollow} />)}
        </div>
      )}
    </div>
  );
}
