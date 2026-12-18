"use client";
import { useState } from "react";
import Link from "next/link";
import { ACCOUNTS_ENABLED } from "@/lib/account/flag";
import { useSession } from "@/lib/client/account";
import { CalloutBoard, CalloutList } from "@/components/account/Callouts";

/** Callouts: the newest public calls (everyone / wallets you follow) and the caller leaderboard. */
export default function CalloutsPage() {
  const { address } = useSession();
  const [tab, setTab] = useState<"all" | "following" | "board">("all");
  if (!ACCOUNTS_ENABLED) return <div className="glass p-6 text-sm text-mut">Callouts aren&apos;t open yet.</div>;
  return (
    <div className="space-y-4">
      <div className="glass p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="font-display text-xl font-extrabold">Callouts</h1>
            <p className="hint mt-1">Token calls, tracked from the moment they are made.</p>
          </div>
          {address && <Link href={`/u/${address}`} className="btn-ghost btn-sm">Your profile</Link>}
        </div>
        <div role="tablist" className="mt-4 flex gap-1.5 text-[13px]">
          {([["all", "Latest"], ["following", "Following"], ["board", "Leaderboard"]] as const).map(([k, l]) => (
            <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)} className="tab">{l}</button>
          ))}
        </div>
      </div>
      <section className="glass p-4">
        {tab === "board" ? (
          <CalloutBoard />
        ) : tab === "following" ? (
          address ? <CalloutList url={`/api/callouts?feed=following&viewer=${address}`} empty="Nothing yet from wallets you follow. Follow callers from their profile." /> : <p className="hint">Connect a wallet to see calls from wallets you follow.</p>
        ) : (
          <CalloutList url="/api/callouts?feed=all" empty="No calls yet. Open any token and post the first call from its page." />
        )}
      </section>
    </div>
  );
}
