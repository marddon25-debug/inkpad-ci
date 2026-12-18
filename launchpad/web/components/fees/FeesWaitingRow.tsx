"use client";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { fmtFeeUsd, fmtRaw, lpStateText, type ChainFees } from "@/lib/fees";
import { CollectButton, DistributeButton } from "@/components/fees/FeeActions";

/**
 * The token page's "Fees waiting" row: this launch's uncollected LP fees, split into the creator's
 * share and the platform's, from /api/fees (the same reads as /dev/fees). Self-contained so the
 * page only places it. Renders nothing for a launch with no LP fees to speak of (on the curve).
 */
export function FeesWaitingRow({ chain, token }: { chain: string; token: string }) {
  const q = usePoll<ChainFees>(withBase(`/api/fees?chain=${encodeURIComponent(chain)}&token=${token.toLowerCase()}`), { every: 60_000, stamp: (d) => d?.at ?? 0 });
  const r = q.data?.rows[0];
  if (!q.data && !q.error) return null; // still loading: no skeleton for a one-line row
  if (!r) {
    if (q.error) return <div className="relative mt-2 text-xs text-warn" title="This could not be read. It is not zero.">Fees waiting: Unread</div>;
    return null;
  }
  const lp = r.lp;
  const vault = r.creator.vault;
  if (lp.state === "on-curve" && !vault) return null;
  const parts = [lp.state === "ok" ? `LP fees: ${lp.amounts.map((a) => `${fmtRaw(a.raw, a.decimals)} ${a.symbol}`).join(" + ")} (${lp.splitNote})` : lpStateText(lp.state) ? `LP: ${lpStateText(lp.state)}` : ""].filter(Boolean);
  if (vault) parts.push(lp.state === "trade-fee" ? `Trade fees in the split vault, not distributed yet: ${fmtFeeUsd(vault.usd)}` : `Creator tax in vault: ${fmtFeeUsd(vault.usd)}`);
  const earned = lp.state === "trade-fee" && r.paid.state === "synced" ? r.paid.creatorUsd : undefined;
  const chainId = q.data?.chainId;
  const cls = (v: number | null) => (v === null ? "text-warn" : "text-fg");
  return (
    <div className="relative mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-white/10 px-3 py-2 text-xs" title={[...parts, lp.note].filter(Boolean).join(". ")}>
      <span className="font-semibold text-fg">Fees waiting</span>
      <span className="text-mut">Creator <b className={cls(r.creatorUsd)}>{fmtFeeUsd(r.creatorUsd)}</b></span>
      {/* Platform share shown only on the owner/admin dashboards (owner request). */}
      {lp.state !== "ok" && !!lpStateText(lp.state) && <span className={lp.state === "unread" ? "text-warn" : "text-mut"}>LP: {lpStateText(lp.state)}</span>}
      {lp.state === "ok" && <span className="text-[11px] text-mut">{lp.amounts.map((a) => `${fmtRaw(a.raw, a.decimals)} ${a.symbol}`).join(" + ")}</span>}
      {earned !== undefined && <span className="text-mut" title={r.paid.note}>Earned to date <b className={cls(earned)}>{fmtFeeUsd(earned)}</b></span>}
      <span className="ml-auto flex items-center gap-2">
        <CollectButton lp={lp} onDone={q.refresh} />
        {lp.state === "trade-fee" && vault?.distribute && chainId !== undefined && <DistributeButton vault={vault.address} chainId={chainId} onDone={q.refresh} />}
      </span>
    </div>
  );
}
