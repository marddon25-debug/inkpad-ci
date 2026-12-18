"use client";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { fmtUnits } from "@/lib/client/starknetTx";
import { fmtDate, fmtPct } from "@/lib/format";

interface Lock { id: number; kind: "token" | "nft"; amount: string; unlockAt: number }

/** Tokens of this token locked in STARKPad's vault (team locks): how much, until when. */
export function LocksCard({ token, decimals, supply }: { token: string; decimals: number; supply: number }) {
  const q = usePoll<{ locks: Lock[]; lockedRaw: string }>(withBase(`/api/starknet/vault?asset=${token}`), { every: 120_000 });
  const locks = (q.data?.locks ?? []).filter((l) => l.kind === "token");
  if (!locks.length) return null;
  const locked = Number(BigInt(q.data!.lockedRaw)) / 10 ** decimals;
  const next = Math.min(...locks.map((l) => l.unlockAt));
  return (
    <div className="glass p-4 text-xs">
      <div className="flex items-baseline justify-between">
        <span className="text-sm font-semibold">Locked</span>
        <span className="num font-semibold text-acc">{supply > 0 ? `${fmtPct((locked / supply) * 100, { dp: 2 })} of supply` : fmtUnits(q.data!.lockedRaw, decimals, 0)}</span>
      </div>
      <p className="mt-1 text-mut">{locks.length} lock{locks.length > 1 ? "s" : ""} in STARKPad&apos;s vault · first unlock {next - Date.now() / 1000 > 50 * 365 * 86400 ? "never" : fmtDate(next)}</p>
    </div>
  );
}
