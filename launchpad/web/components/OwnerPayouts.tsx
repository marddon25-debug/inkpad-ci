"use client";
import { useCallback, useState } from "react";
import { fetchOwnerReferralSummary, markReferralPaid, type OwnerReferralSummary } from "@/lib/client/referral";
import { referralPayable } from "@/lib/bridge/fee";
import { fmtCompact, shortAddr } from "@/lib/format";

/** Owner-only referral payout view: who is owed what (bridge + trade), with a "mark paid" that
 *  records the payout. It never sends funds — the on-chain transfer is the owner's own wallet
 *  action. Gated by the wallet check where it's mounted and by the owner signature the server
 *  requires per request. Extracted so the owner dashboard and /referrals can both show it. */
export function OwnerPayouts() {
  const [summary, setSummary] = useState<OwnerReferralSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState("");

  const load = useCallback(async () => {
    setLoading(true); setNote("");
    const s = await fetchOwnerReferralSummary();
    setSummary(s);
    if (!s) setNote("Signature required (or declined) to read the payout list.");
    setLoading(false);
  }, []);

  const pay = async (referrer: string) => {
    setBusy(referrer); setNote("");
    const r = await markReferralPaid(referrer);
    setBusy("");
    if (r.ok) { setNote(`Marked ${shortAddr(referrer)} paid.`); await load(); }
    else setNote(r.reason ? `Could not mark paid: ${r.reason}` : "Could not mark paid.");
  };

  const fmtMap = (m: Record<string, number>) => Object.keys(m).length ? Object.entries(m).map(([s, n]) => `${fmtCompact(n)} ${s}`).join(" · ") : "-";

  return (
    <div className="glass border-acc/30 p-4">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="label">Referral payouts</div>
        <button onClick={load} disabled={loading} className="btn-ghost px-3 py-1.5 text-xs disabled:opacity-50">{loading ? "Loading..." : summary ? "Refresh" : "Load (sign)"}</button>
      </div>
      {note && <p className="mb-2 text-[11px] text-mut">{note}</p>}

      {summary && (() => {
        const sumMap = (m: Record<string, number>) => Object.values(m || {}).reduce((a, b) => a + (b > 0 ? b : 0), 0);
        const t = summary.referrers.reduce((acc, r) => ({
          referred: acc.referred + (r.referred || 0),
          trades: acc.trades + (r.trades || 0),
          earned: acc.earned + sumMap(r.rewards),   // referrers' 20% share
          paid: acc.paid + sumMap(r.paid),           // what referrers have collected
          owed: acc.owed + sumMap(r.owed),
        }), { referred: 0, trades: 0, earned: 0, paid: 0, owed: 0 });
        const feesGenerated = t.earned * 5; // referrer earns 20% of the fee -> fee base = earned × 5
        const n = (x: number) => fmtCompact(x);
        const M = ({ label, value, sub }: { label: string; value: string; sub?: string }) => (
          <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-2.5">
            <div className="text-[10px] uppercase tracking-wide text-mut">{label}</div>
            <div className="mt-0.5 text-sm font-bold tabular-nums text-fg">{value}</div>
            {sub && <div className="text-[10px] text-mut">{sub}</div>}
          </div>
        );
        return (
          <div className="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
            <M label="Referred" value={String(t.referred)} sub={`${t.trades} attributed trades`} />
            <M label="Fees they generated" value={`$${n(feesGenerated)}`} sub="total fee your referees paid" />
            <M label="Referrers earned (20%)" value={`$${n(t.earned)}`} />
            <M label="Collected by referrers" value={`$${n(t.paid)}`} sub="paid out / withdrawn" />
            <M label="Still owed" value={`$${n(t.owed)}`} />
          </div>
        );
      })()}

      {!summary ? (
        <p className="text-sm text-mut">Sign to load referral totals and who is owed a payout.</p>
      ) : summary.referrers.length === 0 ? (
        <p className="text-sm text-mut">No referrer is owed anything right now.</p>
      ) : (
        <div className="grid gap-1.5">
          {summary.referrers.map((r) => {
            const owes = Object.keys(r.owed).length > 0;
            return (
              <div key={r.address} className="flex flex-wrap items-center gap-2 rounded-xl border border-white/[0.06] bg-black/10 px-3 py-2">
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg">{shortAddr(r.address)}</span>
                <span className="shrink-0 text-[11px] text-mut">{r.referred} ref · {r.trades} trades</span>
                <span className="shrink-0 text-xs tabular-nums text-acc">{fmtMap(r.owed)} owed</span>
                {referralPayable(r.owed) && <span className="shrink-0 rounded-full bg-up/15 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-up">due</span>}
                {Object.keys(r.paid).length > 0 && <span className="shrink-0 text-[11px] text-mut">{fmtMap(r.paid)} paid</span>}
                <button onClick={() => pay(r.address)} disabled={!owes || busy === r.address}
                  className="btn-primary shrink-0 px-2.5 py-1 text-[11px] disabled:opacity-40">{busy === r.address ? "..." : "Mark paid"}</button>
              </div>
            );
          })}
        </div>
      )}
      <p className="mt-2 text-[11px] text-mut">&ldquo;Mark paid&rdquo; records it only, send from the fee wallet, then mark here.</p>
    </div>
  );
}
