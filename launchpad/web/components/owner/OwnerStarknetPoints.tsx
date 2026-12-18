"use client";
// Owner: trading points (lib/server/starknet/points.ts). Read-only: this week's top 100, a CSV of every wallet's points
// (fetched with the platform account's own signature), and a manual "new season" signed by the platform account
// (V2.platformRecipient, SNIP-12) like vetting and Soon. No payouts here: the owner pays by hand, if at all.
import { useState } from "react";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { ensureStarknetMainnet, signCommunity } from "@/lib/client/communityWallets";
import { ensureSnAuth } from "@/lib/client/starknetConditions";
import { postJson } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { useToast } from "@/components/Toast";
import { shortAddr } from "@/lib/format";
import { V2 } from "@/lib/starknet/v2";
import { sameAddress } from "@/lib/starknet/encode";
import { seasonResetTypedData } from "@/lib/starknet/points";

interface Board { season: number; seasonStart: number; board: { rank: number; wallet: string; points: number; trades: number }[]; prev: { season: number; top: { wallet: string; points: number }[] } | null }

export function OwnerStarknetPoints() {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const isOwner = !!address && sameAddress(address, V2.platformRecipient);
  const [bump, setBump] = useState(0);
  const [busy, setBusy] = useState("");
  const q = usePoll<Board>(isOwner ? withBase(`/api/starknet/points?board=1&r=${bump}`) : null, { every: 120_000 });

  async function csv() {
    if (!conn || !address || busy) return;
    setBusy("csv");
    try {
      const header = await ensureSnAuth(conn, address);
      const r = await fetch(withBase("/api/starknet/points?csv=1"), { cache: "no-store", headers: { "x-sn-cond-auth": header } });
      if (!r.ok) throw new Error((await r.json().catch(() => ({})))?.error || `request failed (${r.status})`);
      const url = URL.createObjectURL(await r.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = `starkpad-points-season-${q.data?.season ?? ""}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5_000);
    } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(""); }
  }

  async function reset() {
    if (!conn || busy || !q.data) return;
    if (!window.confirm(`Start season ${q.data.season + 1}? Every wallet's points go back to 0 (export the CSV first).`)) return;
    setBusy("reset");
    try {
      await ensureStarknetMainnet(conn);
      const at = Date.now();
      const signature = await signCommunity(conn, "", { typed: seasonResetTypedData(q.data.season, at), nonce: "" });
      const r = await postJson<{ season: number }>("/api/starknet/points", { action: "reset", season: q.data.season, at, signature });
      toast({ kind: "ok", text: `Season ${r.season} started.` });
      setBump((b) => b + 1);
    } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(""); }
  }

  return (
    <div className="mt-4 border-t border-white/[0.06] pt-3" data-owner-points>
      <h3 className="mb-1 text-sm font-semibold">Trading points</h3>
      <p className="mb-2 text-[11px] text-mut">Counted from landed trades&apos; receipts, by STARKPad fee paid (1 point per $0.01), round trips and flagged sybil clusters excluded, capped per day (STARKPAD_POINTS_DAY_CAP). Read-only: no automated payouts. {isOwner ? "" : "Connect the platform Starknet account to view."}</p>
      {isOwner && (
        <>
          <div className="mb-2 flex flex-wrap gap-2">
            <button type="button" disabled={!!busy} onClick={() => void csv()} className="rounded-lg border border-white/15 px-2.5 py-1 text-[11px] text-fg disabled:opacity-40">{busy === "csv" ? "…" : "Export CSV"}</button>
            <button type="button" disabled={!!busy || !q.data} onClick={() => void reset()} className="rounded-lg border border-white/15 px-2.5 py-1 text-[11px] text-mut hover:text-fg disabled:opacity-40">{busy === "reset" ? "…" : `New season (now ${q.data?.season ?? "-"})`}</button>
          </div>
          {!q.data ? <p className="text-[11px] text-mut">{q.error ? "-" : "Reading…"}</p> : !q.data.board.length ? <p className="text-[11px] text-mut">No points yet this week.</p> : (
            <ol className="max-h-72 divide-y divide-white/[0.05] overflow-y-auto text-[12px]">
              {q.data.board.map((r) => (
                <li key={r.wallet} className="flex justify-between gap-2 py-1">
                  <span><span className="num text-mut">{r.rank}.</span> <span className="font-mono">{shortAddr(r.wallet)}</span></span>
                  <span className="num">{r.points.toLocaleString("en-US")} · {r.trades} trades</span>
                </li>
              ))}
            </ol>
          )}
          {q.data?.prev && <p className="mt-1 text-[11px] text-mut">Season {q.data.prev.season} ended with {q.data.prev.top.length} ranked wallets.</p>}
        </>
      )}
    </div>
  );
}
