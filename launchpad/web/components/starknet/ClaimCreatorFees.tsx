"use client";
// "Claim creator fees" for a token launched through the Launchy factory or Qubyt's launcher (lib/server/starknet/creatorFees.ts): shown
// only when the connected Starknet wallet is the factory's recorded creator of `token`. It shows what a claim pays
// now (the claim dry-run from that wallet), builds withdraw_creator_fees(token, recipient = the wallet) for the wallet
// to sign, and says "Claimed" only once the receipt has landed. While the dry run is still reading (`pending`, a cold
// token on a busy server) the card is shown with the claim waiting for its amounts, and asks again every 5 s.
// (STARKPad v2 launches have their own fee card on the token page, CreatorFeesStarknet; the creator page lists both.)
import clsx from "clsx";
import { fmtUsd } from "@/lib/format";
import { voyager } from "@/lib/starknet/constants";
import { feeAmounts, useCreatorFees } from "./useCreatorFees";

export function ClaimCreatorFees({ token, className }: { token: string; className?: string }) {
  const { f, address, conn, busy, done, claim } = useCreatorFees(token);
  // a curve launch's LP fees have their card on the token pages already (CreatorFeesStarknet); the creator page lists it
  if (f?.source === "curve") return null;
  if (!address || !f?.eligible || !f.call || f.source === "starkpad") return null;
  const amounts = feeAmounts(f);
  const nothing = f.receive !== null && !f.receive.length;

  return (
    <div className={clsx("rounded-2xl border border-[#E8B93A]/35 bg-[#E8B93A]/[0.06] p-3", className)} data-testid="sn-claim-creator-fees">
      <div className="mb-1 flex items-baseline justify-between gap-2">
        <span className="text-xs uppercase tracking-wide text-mut">Creator fees to claim</span>
        <span className="num font-bold text-[#F2C94C]">{f.pending || f.usd === null ? "-" : fmtUsd(f.usd)}</span>
      </div>
      <p className="num mb-2 text-sm">{amounts}</p>
      <p className="mb-2.5 text-[11px] text-mut">{f.source === "qubyt" ? "Your share of this token\u2019s pool fees collected so far, paid to the connected wallet." : "Your share of this token\u2019s pool fees, paid to the connected wallet. The rest goes to the launch factory\u2019s treasury."}</p>
      {done && (
        <p className="mb-2 text-xs text-[#3ee08f]">
          {done.text}.{" "}
          <a href={voyager("tx", done.hash)} target="_blank" rel="noreferrer" className="underline">View transaction</a>
        </p>
      )}
      <button type="button" disabled={busy || !conn || nothing || !!f.pending} onClick={() => void claim()} className="min-h-[44px] w-full rounded-xl bg-[#F2C94C] py-2 text-sm font-bold text-[#2a1e00] disabled:opacity-50" data-claim-pending={f.pending ? "" : undefined}>
        {busy ? "Confirm in your wallet…" : f.pending ? "Reading…" : nothing ? "Nothing to claim yet" : "Claim creator fees · 1 transaction"}
      </button>
    </div>
  );
}
