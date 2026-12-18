"use client";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { bpsLabel } from "@/lib/appFee";
import { holderKey } from "@/lib/starknet/holder";

export interface HolderInfo { address: string; holder: boolean; minBps: number; normalBps: number; holderBps: number; bps: number }

/** The connected account's $STARKPAD holder status (/api/starknet/holder, polled every 60 s, the
 *  server's own cache window). Display only: the fee is decided by the server for the signer. */
export function useStarkpadHolder(address: string | null | undefined) {
  const a = holderKey(address ?? "");
  const q = usePoll<HolderInfo>(a ? withBase(`/api/starknet/holder?address=${a}`) : null, { every: 60_000, enabled: !!a });
  return q.data && q.data.address === a ? q.data : null;
}

/** "Holder" pill: shown only for a confirmed holder (unknown or not a holder renders nothing). */
export function HolderBadge({ info }: { info: HolderInfo | null }) {
  if (!info?.holder) return null;
  return (
    <span
      className="rounded-full border border-line px-2 py-1 font-semibold text-fg"
      title={`Holds at least ${bpsLabel(info.minBps)} of $STARKPAD's supply. Holder rate: ${bpsLabel(info.holderBps)} app swap fee (normally ${bpsLabel(info.normalBps)}).`}
      data-starkpad-holder
    >
      Holder
    </span>
  );
}

/** The fee line text for a swap UI: "Holder rate 0.15%" for a holder, the normal rate otherwise,
 *  "-" while unknown. Pass the PLAN's own fee (bps + holder flag) when there is one. */
export function holderRateLabel(fee: { bps?: number; holder?: boolean } | null | undefined): string {
  if (!fee || typeof fee.bps !== "number" || !Number.isFinite(fee.bps)) return "-";
  return fee.holder ? `Holder rate ${bpsLabel(fee.bps)}` : bpsLabel(fee.bps);
}
