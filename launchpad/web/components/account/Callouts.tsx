"use client";
// Callouts UI: post a call on a token, list calls (token page, profile, feed) and the caller board.
// Entry price / market cap come from the server's own read at post time; ROI here is that entry vs
// the live read, peak ROI the best print since. A call by the token's creator carries a DEV CALL label.
import { useState } from "react";
import Link from "next/link";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { useToast } from "@/components/Toast";
import { ConnectWallet } from "@/components/ConnectWallet";
import { fmtCompact, timeAgo } from "@/lib/format";
import { closeCallout, hideCallout, postCallout, useIsOwner, useSession, type BoardRow, type CalloutOut } from "@/lib/client/account";
import { NOTE_MAX } from "@/lib/account/core";
import { CALLS_PER_DAY } from "@/lib/account/callouts";
import { UserChip } from "./UserBits";

export const fmtRoi = (pct: number): string => {
  if (!Number.isFinite(pct)) return "-";
  if (pct >= 900) return `${(pct / 100 + 1).toFixed(pct >= 9900 ? 0 : 1)}x`;
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(Math.abs(pct) < 10 ? 1 : 0)}%`;
};
const roiTone = (pct: number) => (pct > 0 ? "text-up" : pct < 0 ? "text-down" : "text-mut");
const usdCap = (n: number) => (n > 0 ? "$" + fmtCompact(n) : "-");

export function CalloutComposer({ chain, token, symbol, onPosted }: { chain: string; token: string; symbol: string; onPosted: () => void }) {
  const { address } = useSession();
  const toast = useToast();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  if (!address) return <div className="rounded-xl border border-white/[0.06] bg-black/20 p-3"><p className="mb-2 text-[12px] text-mut">Connect a wallet to call ${symbol}.</p><ConnectWallet fullWidth /></div>;
  async function post() {
    setBusy(true);
    try {
      await postCallout(address!, chain, token, note);
      setNote("");
      toast({ kind: "ok", text: `Called $${symbol}. Your entry is timestamped at the current price.` });
      onPosted();
    } catch (e) {
      toast({ kind: "err", text: String((e as Error).message || e).slice(0, 200) });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="rounded-xl border border-white/[0.06] bg-black/20 p-3">
      <textarea className="input min-h-[64px] w-full resize-y text-sm" maxLength={NOTE_MAX} placeholder={`Why $${symbol}? (optional)`} value={note} onChange={(e) => setNote(e.target.value)} />
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <span className="hint">Public, under your profile. Entry = price when you post. One active call per token, {CALLS_PER_DAY} a day. Not financial advice.</span>
        <button type="button" className="btn-primary btn-sm" disabled={busy} onClick={() => void post()}>{busy ? "Calling…" : `Call $${symbol}`}</button>
      </div>
    </div>
  );
}

export function CalloutRow({ c, showToken = true, onChange }: { c: CalloutOut; showToken?: boolean; onChange?: () => void }) {
  const { address } = useSession();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const mine = !!address && address === c.caller && !c.closedAt;
  const owner = useIsOwner(address);
  async function hide() {
    if (!window.confirm(`Hide this call by ${c.username ? "@" + c.username : c.caller.slice(0, 10)} from every list?`)) return;
    setBusy(true);
    try { await hideCallout(address!, c.id); onChange?.(); toast({ kind: "info", text: "Call hidden." }); }
    catch (e) { toast({ kind: "err", text: String((e as Error).message || e).slice(0, 200) }); }
    finally { setBusy(false); }
  }
  async function close() {
    setBusy(true);
    try { await closeCallout(address!, c.id); onChange?.(); }
    catch (e) { toast({ kind: "err", text: String((e as Error).message || e).slice(0, 200) }); }
    finally { setBusy(false); }
  }
  const avatar = c.avatarV ? withBase(`/api/account/avatar/${c.caller}?v=${c.avatarV}`) : "";
  return (
    <li className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
        <UserChip address={c.caller} username={c.username} avatar={avatar} />
        <span className="text-mut">called</span>
        {showToken ? <Link href={`/token/${c.token}?chain=${c.chain}`} className="tap font-semibold hover:text-acc">${c.symbol}</Link> : <b>${c.symbol}</b>}
        {c.dev && <span className="rounded bg-warn/15 px-1 text-[10px] font-bold text-warn" title="The caller created this token">DEV CALL</span>}
        {c.closedAt && <span className="chip-mut text-[10px]">closed</span>}
        <span className="ml-auto text-[11px] text-mut">{timeAgo(Math.floor(c.at / 1000))}</span>
      </div>
      {c.note && <p className="mt-1 break-words text-[13px] leading-snug text-fg/90">{c.note}</p>}
      <div className="num mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px]">
        <span className="text-mut">Entry mcap <b className="text-fg">{usdCap(c.entryMcapUsd)}</b></span>
        <span className="text-mut">{c.closedAt ? "Exit" : "Now"} <b className="text-fg">{c.unread ? "-" : usdCap(c.mcapUsd)}</b></span>
        <span className="text-mut">ROI <b className={c.unread ? "text-mut" : roiTone(c.roiPct)} title={c.unread ? "Live price unavailable right now" : undefined}>{c.unread ? "-" : fmtRoi(c.roiPct)}</b></span>
        <span className="text-mut">Peak <b className={roiTone(c.peakRoiPct)}>{fmtRoi(c.peakRoiPct)}</b></span>
        {owner && <button type="button" className="btn-ghost btn-sm text-[11px] text-danger" disabled={busy} onClick={() => void hide()} title="Moderation: hide this call from every list">Hide</button>}
        {mine && <button type="button" className="btn-ghost btn-sm ml-auto text-[11px]" disabled={busy} onClick={() => void close()} title="Freeze this call's ROI at the current price">{busy ? "…" : "Close call"}</button>}
      </div>
    </li>
  );
}

export function CalloutList({ url, showToken = true, empty }: { url: string | null; showToken?: boolean; empty: string }) {
  const q = usePoll<{ calls: CalloutOut[] }>(url ? withBase(url) : null, { every: 30_000 });
  const calls = q.data?.calls ?? [];
  if (q.loading) return <p className="hint">Loading calls…</p>;
  if (q.error && !calls.length) return <p className="text-[12px] text-danger">{q.error}</p>;
  if (!calls.length) return <p className="hint">{empty}</p>;
  return <ul className="space-y-2">{calls.map((c) => <CalloutRow key={c.id} c={c} showToken={showToken} onChange={() => void q.refresh()} />)}</ul>;
}

/** Token page tab: compose + this token's calls. */
export function TokenCallouts({ chain, token, symbol }: { chain: string; token: string; symbol: string }) {
  const [k, setK] = useState(0);
  return (
    <div className="space-y-3">
      <CalloutComposer chain={chain} token={token} symbol={symbol} onPosted={() => setK((x) => x + 1)} />
      <CalloutList key={k} url={`/api/callouts?token=${token}&chain=${chain}`} showToken={false} empty={`No calls on $${symbol} yet. Be first.`} />
    </div>
  );
}

const WINDOWS = ["7d", "30d", "all"] as const;
const SORTS = [["peak", "Avg peak"], ["roi", "Avg ROI"], ["winrate", "Win rate"]] as const;

export function CalloutBoard() {
  const [win, setWin] = useState<(typeof WINDOWS)[number]>("30d");
  const [sort, setSort] = useState<string>("peak");
  const q = usePoll<{ board: BoardRow[] }>(withBase(`/api/callouts?board=${win}&sort=${sort}`), { every: 60_000 });
  const rows = q.data?.board ?? [];
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-1.5 text-[12px]">
        {WINDOWS.map((w) => <button key={w} type="button" aria-pressed={win === w} onClick={() => setWin(w)} className={`rounded-md px-2 py-0.5 font-semibold ${win === w ? "bg-white/[0.08] text-white" : "text-mut"}`}>{w}</button>)}
        <span className="mx-1 text-mut">·</span>
        {SORTS.map(([s, l]) => <button key={s} type="button" aria-pressed={sort === s} onClick={() => setSort(s)} className={`rounded-md px-2 py-0.5 font-semibold ${sort === s ? "bg-white/[0.08] text-white" : "text-mut"}`}>{l}</button>)}
      </div>
      {q.loading ? <p className="hint">Loading…</p> : !rows.length ? <p className="hint">No caller has 3+ calls in this window yet.</p> : (
        <div className="overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead className="text-mut"><tr className="border-b border-white/[0.06]"><th className="px-2 py-2 text-left">#</th><th className="px-2 py-2 text-left">Caller</th><th className="px-2 py-2 text-right">Calls</th><th className="px-2 py-2 text-right">Avg ROI</th><th className="px-2 py-2 text-right">Avg peak</th><th className="hidden px-2 py-2 text-right sm:table-cell">Win rate</th><th className="hidden px-2 py-2 text-right sm:table-cell">Best</th></tr></thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={r.caller} className="border-b border-white/[0.03]">
                  <td className="px-2 py-2 text-mut">{i + 1}</td>
                  <td className="px-2 py-2"><UserChip address={r.caller} username={r.username} avatar={r.avatarV ? withBase(`/api/account/avatar/${r.caller}?v=${r.avatarV}`) : ""} /></td>
                  <td className="num px-2 py-2 text-right">{r.calls}</td>
                  <td className={`num px-2 py-2 text-right ${roiTone(r.avgRoiPct)}`}>{fmtRoi(r.avgRoiPct)}</td>
                  <td className={`num px-2 py-2 text-right ${roiTone(r.avgPeakRoiPct)}`}>{fmtRoi(r.avgPeakRoiPct)}</td>
                  <td className="num hidden px-2 py-2 text-right sm:table-cell">{r.winRatePct.toFixed(0)}%</td>
                  <td className="num hidden px-2 py-2 text-right sm:table-cell"><Link href={`/token/${r.bestToken}`} className="hover:text-acc">${r.bestSymbol}</Link> <span className={roiTone(r.bestPeakRoiPct)}>{fmtRoi(r.bestPeakRoiPct)}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="hint mt-2">Callers with 3+ calls in the window. ROI is from each call&apos;s entry price (read by UniPad when posted) to now; peak is the best trade price since. One call is capped at 1,000x in the averages. Not financial advice.</p>
    </div>
  );
}
